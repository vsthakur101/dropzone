import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDropzoneServer, sanitizeRelPath } from '../src/server.mjs';

const TOKEN = 'test-token-123';

test('expired receive links reject both page requests and uploads', async (t) => {
  const inbox = await fs.mkdtemp(path.join(os.tmpdir(), 'dropzone-expired-'));
  const server = createDropzoneServer({ inbox, token: TOKEN, html: '', expiresAt: Date.now() - 1 });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(inbox, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/?t=${TOKEN}`)).status, 404);
  assert.equal((await fetch(`${base}/upload?t=${TOKEN}`, {
    method: 'POST', headers: { 'x-file-path': 'ignored.txt' }, body: 'expired',
  })).status, 404);
  assert.deepEqual(await fs.readdir(inbox), []);
});

describe('sanitizeRelPath', () => {
  test('keeps normal nested paths', () => {
    assert.deepEqual(sanitizeRelPath('photos/2024/a.jpg'), ['photos', '2024', 'a.jpg']);
  });
  test('drops traversal and empty segments', () => {
    assert.deepEqual(sanitizeRelPath('../../etc//./passwd'), ['etc', 'passwd']);
    assert.deepEqual(sanitizeRelPath('..\\..\\win.ini'), ['win.ini']);
  });
  test('returns null when nothing usable remains', () => {
    for (const bad of ['', '..', '/', './..', '/../']) assert.equal(sanitizeRelPath(bad), null, bad);
  });
  test('replaces control and reserved characters', () => {
    assert.deepEqual(sanitizeRelPath('a\u0000b:c?.txt'), ['a_b_c_.txt']);
  });
  test('truncates long names by bytes and keeps the extension', () => {
    const [seg] = sanitizeRelPath(`${'é'.repeat(300)}.pdf`);
    assert.ok(Buffer.byteLength(seg) <= 200);
    assert.ok(seg.endsWith('.pdf'));
  });
  test('keeps dotfiles', () => {
    assert.deepEqual(sanitizeRelPath('.env'), ['.env']);
  });
});

describe('server', () => {
  let server, base, inbox;

  before(async () => {
    inbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'dropzone-test-')));
    server = createDropzoneServer({ inbox, token: TOKEN, html: '<p>drop</p>', maxBytes: 1024 });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await fs.rm(inbox, { recursive: true, force: true });
  });

  const upload = (name, body, token = TOKEN) =>
    fetch(`${base}/upload?t=${token}`, {
      method: 'POST',
      headers: { 'x-file-path': encodeURIComponent(name) },
      body,
    });

  const listInbox = async (dir = inbox) =>
    (await fs.readdir(dir, { recursive: true })).sort();

  test('rejects missing or wrong token with 404', async () => {
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal((await fetch(`${base}/?t=nope`)).status, 404);
    assert.equal((await upload('x.txt', 'hi', 'wrong-token-12')).status, 404);
  });

  test('serves the page with a valid token', async () => {
    const res = await fetch(`${base}/?t=${TOKEN}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(await res.text(), '<p>drop</p>');
  });

  test('saves an uploaded file', async () => {
    const res = await upload('hello.txt', 'hello world');
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { data: { path: 'hello.txt', bytes: 11 } });
    assert.equal(await fs.readFile(path.join(inbox, 'hello.txt'), 'utf8'), 'hello world');
  });

  test('recreates folder structure and handles unicode names', async () => {
    const res = await upload('Trip ✈️/day 1/नमस्ते.txt', 'ok');
    assert.equal(res.status, 201);
    assert.equal(await fs.readFile(path.join(inbox, 'Trip ✈️', 'day 1', 'नमस्ते.txt'), 'utf8'), 'ok');
  });

  test('never overwrites: second upload gets " (1)"', async () => {
    await upload('dup.txt', 'first');
    const res = await upload('dup.txt', 'second');
    assert.equal((await res.json()).data.path, 'dup (1).txt');
    assert.equal(await fs.readFile(path.join(inbox, 'dup.txt'), 'utf8'), 'first');
    assert.equal(await fs.readFile(path.join(inbox, 'dup (1).txt'), 'utf8'), 'second');
  });

  test('concurrent same-name uploads all land under distinct names', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => upload('race.txt', `n${i}`)));
    const names = await Promise.all(results.map(async (r) => (await r.json()).data.path));
    assert.equal(new Set(names).size, 8);
  });

  test('path traversal is contained in the inbox', async () => {
    const res = await upload('../../../escape.txt', 'nope');
    assert.equal(res.status, 201);
    assert.equal((await res.json()).data.path, 'escape.txt');
    await assert.rejects(fs.access(path.join(inbox, '..', 'escape.txt')));
  });

  test('rejects an empty or malformed name', async () => {
    assert.equal((await upload('..', 'x')).status, 400);
    const res = await fetch(`${base}/upload?t=${TOKEN}`, { method: 'POST', headers: { 'x-file-path': '%E0%A4%A' }, body: 'x' });
    assert.equal(res.status, 400);
  });

  test('accepts empty files', async () => {
    const res = await upload('empty.bin', new Uint8Array(0));
    assert.equal(res.status, 201);
    assert.equal((await fs.stat(path.join(inbox, 'empty.bin'))).size, 0);
  });

  test('enforces the size cap and leaves no partial file', async () => {
    const res = await upload('big.bin', new Uint8Array(2048)).catch((e) => e);
    if (res instanceof Response) assert.equal(res.status, 413);
    const files = await listInbox();
    assert.ok(!files.some((f) => f.includes('big.bin')), files.join(', '));
  });

  test('client disconnect mid-upload leaves no partial file', async () => {
    await new Promise((resolve) => {
      const req = http.request(`${base}/upload?t=${TOKEN}`, {
        method: 'POST',
        headers: { 'x-file-path': 'aborted.bin', 'content-length': 1000 },
      });
      req.on('error', () => {});
      req.write(Buffer.alloc(100));
      setTimeout(() => { req.destroy(); resolve(); }, 50);
    });
    for (let i = 0; i < 20; i++) {
      const files = await listInbox();
      if (!files.some((f) => f.includes('aborted.bin'))) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.fail(`partial file left behind: ${(await listInbox()).join(', ')}`);
  });

  test('returns 409 when a file sits where a folder is needed', async () => {
    await upload('clash', 'i am a file');
    const res = await upload('clash/inner.txt', 'x');
    assert.equal(res.status, 409);
  });

  test('rejects an upload through an existing directory symlink', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'dropzone-outside-'));
    try {
      await fs.symlink(outside, path.join(inbox, 'linked'));
      assert.equal((await upload('linked/sub/file.txt', 'blocked')).status, 409);
      assert.deepEqual(await fs.readdir(outside), []);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });
});
