import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { authorizeLink } from './server.mjs';
import { selectFolder, streamZip } from './archive.mjs';

export async function selectFiles(paths) {
  return Promise.all(paths.map(async (input) => {
    const filePath = await realpath(input);
    const info = await stat(filePath);
    const name = path.basename(path.resolve(input));
    if (!name || (!info.isFile() && !info.isDirectory())) {
      throw new Error(`Choose a regular file or folder: ${input}`);
    }
    return { filePath, name, info, children: info.isDirectory() ? await selectFolder(filePath) : null };
  }));
}

function attachment(name) {
  const filename = encodeURIComponent(name).replace(/['()*]/g, (char) =>
    '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename*=UTF-8''${filename}`;
}

async function openSelectedFile(file) {
  const handle = await open(file.filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    const { info } = file;
    if (current.isFile() && current.dev === info.dev && current.ino === info.ino &&
        current.size === info.size && current.mtimeMs === info.mtimeMs && current.ctimeMs === info.ctimeMs) {
      return handle;
    }
    throw new Error('Shared file changed');
  } catch (error) {
    await handle.close();
    throw error;
  }
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header ?? '');
  if (!match || (!match[1] && !match[2])) return null;

  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start > end || (!match[1] && Number(match[2]) === 0) ? false : { start, end };
}

async function sendFile(req, res, file) {
  const handle = await openSelectedFile(file);
  try {
    const { dev, ino, size, mtimeMs, ctimeMs } = file.info;
    const etag = '"' + createHash('sha256').update(JSON.stringify([dev, ino, size, mtimeMs, ctimeMs]))
      .digest('base64url') + '"';
    const headers = { 'accept-ranges': 'bytes', etag };
    const range = req.method === 'GET' && (!req.headers['if-range'] || req.headers['if-range'] === etag)
      ? parseRange(req.headers.range, size) : null;
    if (range === false) {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` }).end();
      return;
    }

    const { start, end } = range ?? { start: 0, end: size - 1 };
    res.writeHead(range ? 206 : 200, {
      ...headers,
      'content-type': 'application/octet-stream',
      'content-length': end - start + 1,
      'content-disposition': attachment(file.name),
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === 'HEAD' || size === 0) res.end();
    else await pipeline(handle.createReadStream({ start, end, autoClose: false }), res);
  } finally {
    await handle.close();
  }
}

async function sendArchive(res, entries, name) {
  res.setHeader('content-type', 'application/zip');
  res.setHeader('content-disposition', attachment(name));
  await streamZip(entries, res, openSelectedFile);
}

function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]);
}

export function createSendServer({ files, token, expiresAt }) {
  const tokenBuffer = Buffer.from(token);
  const query = new URLSearchParams({ t: token });
  const sizes = new Intl.NumberFormat('en', { style: 'unit', unit: 'byte' });
  const list = files.map(({ name, info, children }, index) => `
    <li><div><strong>${escapeHtml(name)}</strong><small>${children ? 'Folder' : sizes.format(info.size)}</small></div>
    <a href="/download/${index}?${query}" aria-label="Download ${escapeHtml(name)}">${children ? 'Download ZIP' : 'Download'}</a></li>`).join('');
  const downloadAll = files.length > 1 ? `<p><a href="/download/all?${query}">Download all as ZIP</a></p>` : '';
  const page = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Download files · Dropzone</title>
<style>
  :root { color-scheme: light dark; font: 16px/1.5 system-ui, sans-serif }
  main { max-width: 42rem; margin: 3rem auto; padding: 0 1rem }
  ul { list-style: none; padding: 0 }
  li { display: flex; justify-content: space-between; align-items: center; gap: 1rem;
       border: 1px solid #8886; border-radius: .75rem; margin: .75rem 0; padding: 1rem }
  li div { min-width: 0; overflow-wrap: anywhere }
  small { display: block }
  a { padding: .5rem .8rem; border-radius: .5rem; background: #284abf; color: white }
</style>
<main><h1>Download files</h1>${downloadAll}<ul>${list}</ul></main></html>`;

  return http.createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (Date.now() < expiresAt && authorizeLink(url, tokenBuffer)) {
        if (req.method === 'GET' && url.pathname === '/') {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
          }).end(page);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/download/all') {
          await sendArchive(res, files, 'dropzone.zip');
          return;
        }

        const match = /^\/download\/(0|[1-9]\d*)$/.exec(url.pathname);
        const file = match && files[Number(match[1])];
        if (file?.children && req.method === 'GET') {
          await sendArchive(res, [file], file.name + '.zip');
          return;
        }
        if (file && !file.children && (req.method === 'GET' || req.method === 'HEAD')) {
          await sendFile(req, res, file);
          return;
        }
      }
      res.writeHead(404).end('Not found');
    } catch {
      if (res.headersSent || res.destroyed) res.destroy();
      else {
        res.removeHeader('content-disposition');
        res.removeHeader('content-type');
        res.writeHead(404).end('Not found');
      }
    }
  });
}
