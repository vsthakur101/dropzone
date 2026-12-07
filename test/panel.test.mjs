import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startSendPanel } from '../src/panel.mjs';

test('local panel creates, revokes, and replaces a share', async (t) => {
  const panel = await startSendPanel({ lanHost: '127.0.0.1' });
  t.after(() => panel.close());
  const local = new URL(panel.url);
  assert.equal(local.hostname, '127.0.0.1');

  function request(route, options = {}, params = {}) {
    const url = new URL(route, local);
    url.search = new URLSearchParams({ t: local.searchParams.get('t'), ...params });
    return fetch(url, options);
  }

  async function post(route, options, params) {
    const response = await request(route, { method: 'POST', ...options }, params);
    const result = await response.json();
    assert.ok(response.ok, JSON.stringify(result));
    return result.data;
  }

  assert.match(await (await request('/')).text(), /Drop files or folders here/);
  assert.equal((await request('/reset', { method: 'POST' }, { t: 'wrong' })).status, 404);
  await post('/upload', {
    headers: { 'X-File-Path': 'hello.txt' },
    body: 'from the panel',
  });
  await post('/folder', undefined, { path: 'Empty' });
  const first = await post('/share');
  assert.match(first.qr, /^data:image\/png;base64,/);
  const listing = await (await fetch(first.url)).text();
  assert.match(listing, /hello\.txt/);
  assert.match(listing, /Empty/);
  const download = new URL(first.url);
  download.pathname = '/download/1';
  assert.equal(await (await fetch(download)).text(), 'from the panel');
  const remoteControl = new URL(first.url);
  remoteControl.pathname = '/reset';
  assert.equal((await fetch(remoteControl, { method: 'POST' })).status, 404);
  assert.equal((await request('/share', { method: 'POST' })).status, 409);

  await post('/reset');
  assert.equal((await (await request('/state')).json()).data, null);
  await post('/upload', {
    headers: { 'X-File-Path': 'second.txt' },
    body: 'second file',
  });
  const second = await post('/share');
  const oldToken = new URL(second.url);
  oldToken.search = new URL(first.url).search;
  assert.equal((await fetch(oldToken)).status, 404);
  const laterListing = await (await fetch(second.url)).text();
  assert.match(laterListing, /second\.txt/);
  assert.doesNotMatch(laterListing, /hello\.txt/);
});
