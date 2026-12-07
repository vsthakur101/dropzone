import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSendServer, selectFiles } from '../src/send.mjs';

const token = 'send-test-token';

async function start(t, files, expiresAt = Date.now() + 60_000) {
  const server = createSendServer({ files, token, expiresAt });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return (route, query = `?t=${token}`, options) => fetch(base + route + query, options);
}

test('send lists and serves only selected files with the send token', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dropzone-send-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const selected = path.join(dir, 'नमस्ते <file>.txt');
  const empty = path.join(dir, 'empty.txt');
  const other = path.join(dir, 'private.txt');
  await Promise.all([writeFile(selected, 'hello'), writeFile(empty, ''), writeFile(other, 'private')]);
  const request = await start(t, await selectFiles([selected, empty]));

  const page = await request('/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /नमस्ते &lt;file&gt;\.txt/);
  assert.doesNotMatch(html, /private\.txt/);
  assert.equal((await request('/download/0', '?t=receive-test-token')).status, 404);
  assert.equal((await request('/download/2')).status, 404);
  assert.equal((await request('/upload', undefined, { method: 'POST' })).status, 404);

  const download = await request('/download/0');
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-length'), '5');
  assert.equal(download.headers.get('content-disposition'),
    `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(selected))}`);
  assert.equal(await download.text(), 'hello');
  assert.equal(await (await request('/download/1')).text(), '');

  await rename(other, selected);
  assert.equal((await request('/download/0')).status, 404);
});

test('expired send links cannot open the page or download a file', async (t) => {
  const files = await selectFiles([fileURLToPath(import.meta.url)]);
  const request = await start(t, files, Date.now() - 1);
  assert.equal((await request('/')).status, 404);
  assert.equal((await request('/download/0')).status, 404);
  assert.equal((await request('/download/all')).status, 404);
});

test('individual downloads support open-ended, bounded, and suffix ranges', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dropzone-range-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'payload.txt');
  const empty = path.join(dir, 'empty.txt');
  await Promise.all([writeFile(file, '0123456789'), writeFile(empty, '')]);
  const request = await start(t, await selectFiles([file, empty]));
  const head = await request('/download/0', undefined, { method: 'HEAD' });
  const etag = head.headers.get('etag');
  assert.ok(etag);
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
  assert.equal(head.headers.get('content-length'), '10');

  for (const [range, expectedRange, body] of [
    ['bytes=3-', 'bytes 3-9/10', '3456789'],
    ['bytes=2-4', 'bytes 2-4/10', '234'],
    ['bytes=-2', 'bytes 8-9/10', '89'],
  ]) {
    const response = await request('/download/0', undefined, { headers: { range, 'if-range': etag } });
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('content-range'), expectedRange);
    assert.equal(await response.text(), body);
  }
  for (const [route, size] of [['/download/0', 10], ['/download/1', 0]]) {
    const response = await request(route, undefined, { headers: { range: 'bytes=10-' } });
    assert.equal(response.status, 416);
    assert.equal(response.headers.get('content-range'), `bytes */${size}`);
  }
  const stale = await request('/download/0', undefined, { headers: {
    range: 'bytes=3-', 'if-range': '"stale"',
  } });
  assert.equal(stale.status, 200);
  assert.equal(await stale.text(), '0123456789');
});

test('folder and batch ZIPs list selected entries and skip nested symlinks', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dropzone-zip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const folder = path.join(dir, 'Trip');
  const receipt = path.join(dir, 'receipt.txt');
  await mkdir(path.join(folder, 'empty'), { recursive: true });
  await Promise.all([
    writeFile(receipt, 'receipt'),
    writeFile(path.join(folder, 'notes.txt'), 'notes'),
    symlink(receipt, path.join(folder, 'skip.txt')),
  ]);
  const request = await start(t, await selectFiles([folder, receipt]));
  assert.match(await (await request('/')).text(), /Download all as ZIP/);
  assert.equal((await request('/download/all', '')).status, 404);
  for (const route of ['/download/0', '/download/all']) {
    const response = await request(route);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/zip');
    const archive = Buffer.from(await response.arrayBuffer());
    assert.equal(archive.readUInt32LE(), 0x04034b50);
    assert.equal(archive.readUInt32LE(archive.length - 22), 0x06054b50);
    assert.ok(archive.includes('Trip/empty/'));
    assert.ok(archive.includes('Trip/notes.txt'));
    assert.ok(!archive.includes('skip.txt'));
    assert.equal(archive.includes('receipt.txt'), route === '/download/all');
  }
});
