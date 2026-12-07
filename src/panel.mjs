import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import QRCode from 'qrcode';
import { selectFolder } from './archive.mjs';
import { createSendServer } from './send.mjs';
import {
  createDropzoneServer, prepareUploadDirectory, sanitizeRelPath, sendJson, UploadError,
} from './server.mjs';

const hour = 60 * 60_000;

export async function startSendPanel({ lanHost, sharePort = 0 }) {
  const html = await readFile(new URL('../public/send-panel.html', import.meta.url), 'utf8');
  const storage = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dropzone-panel-')));
  const inbox = path.join(storage, 'files');
  const token = randomBytes(24).toString('base64url');
  let active;
  let pending;
  let closing = false;

  async function reset() {
    if (active) {
      clearTimeout(active.timer);
      const stopped = new Promise((resolve) => active.server.close(resolve));
      active.server.closeAllConnections();
      await stopped;
      active = undefined;
    }
    await rm(inbox, { recursive: true, force: true });
    await mkdir(inbox, { mode: 0o700 });
    return null;
  }

  async function startShare() {
    const files = await selectFolder(inbox);
    if (!files.length) throw new UploadError(400, 'EMPTY', 'Choose at least one file or folder.');
    const shareToken = randomBytes(12).toString('base64url');
    const expiresAt = Date.now() + hour;
    const server = createSendServer({ files, token: shareToken, expiresAt });
    try {
      server.listen(sharePort, '0.0.0.0');
      await once(server, 'listening');
      const url = `http://${lanHost}:${server.address().port}/?t=${shareToken}`;
      const data = { url, qr: await QRCode.toDataURL(url, { width: 300 }), expiresAt };
      const timer = setTimeout(() => server.close(), expiresAt - Date.now());
      active = { server, timer, data };
      return data;
    } catch (error) {
      server.close();
      if (error.code === 'EADDRINUSE') throw new UploadError(409, 'PORT_BUSY', 'The share port is already in use.');
      throw error;
    }
  }

  async function route(req, res, url, upload) {
    const name = url.pathname;
    if (req.method === 'GET' && name === '/state') {
      sendJson(res, 200, { data: active?.data ?? null });
      return true;
    }
    if (req.method !== 'POST' || !['/upload', '/folder', '/share', '/reset'].includes(name)) return false;
    if (pending || closing || (active && name !== '/reset')) {
      throw new UploadError(409, 'BUSY', 'Finish or stop the current share first.');
    }

    pending = (async () => {
      if (name === '/upload') {
        await upload(req, res);
        return;
      }
      let data;
      if (name === '/folder') {
        const segments = sanitizeRelPath(url.searchParams.get('path'));
        if (!segments) throw new UploadError(400, 'BAD_PATH', 'Invalid folder name.');
        await prepareUploadDirectory(inbox, segments);
      } else if (name === '/share') {
        data = await startShare();
      } else {
        data = await reset();
      }
      sendJson(res, 200, { data });
    })();
    try {
      await pending;
    } finally {
      pending = undefined;
    }
    return true;
  }

  const panel = createDropzoneServer({ inbox, token, html, route });
  async function close() {
    closing = true;
    const stopped = new Promise((resolve) => panel.close(resolve));
    panel.closeAllConnections();
    await stopped;
    await pending?.catch(() => {});
    if (active) await reset();
    await rm(storage, { recursive: true, force: true });
  }

  try {
    await mkdir(inbox, { mode: 0o700 });
    panel.listen(0, '127.0.0.1');
    await once(panel, 'listening');
    return { url: `http://127.0.0.1:${panel.address().port}/?t=${token}`, close };
  } catch (error) {
    await close();
    throw error;
  }
}
