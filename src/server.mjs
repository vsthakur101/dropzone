import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAX_SEGMENT_BYTES = 200; // APFS/HFS+ cap is 255 UTF-8 bytes; leave room for " (n)" and the .part suffix
const MAX_DEPTH = 32;
const MAX_COLLISIONS = 10_000;
const DISK_HEADROOM_BYTES = 256 * 1024 * 1024;
// Control chars plus the set Windows/SMB clients reject; ':' renders as '/' in Finder.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f<>:"|?*]/g;

export class UploadError extends Error {
  /** @param {number} status @param {string} code @param {string} message */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Trim a path segment to MAX_SEGMENT_BYTES without splitting code points, keeping the extension. */
function truncateSegment(segment) {
  if (Buffer.byteLength(segment) <= MAX_SEGMENT_BYTES) return segment;
  const ext = path.extname(segment);
  const keepExt = Buffer.byteLength(ext) <= 32 ? ext : '';
  const base = [...segment.slice(0, segment.length - keepExt.length)];
  while (base.length > 0 && Buffer.byteLength(base.join('') + keepExt) > MAX_SEGMENT_BYTES) base.pop();
  return base.join('') + keepExt;
}

/**
 * Turn a client-supplied relative path ("photos/2024/a.jpg") into safe path segments.
 * Traversal components are dropped rather than rejected, so "../../x" lands at "<inbox>/x".
 * @param {string} raw
 * @returns {string[] | null} null when nothing usable remains
 */
export function sanitizeRelPath(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const segments = raw
    .split(/[\\/]+/)
    .map((s) => s.normalize('NFC').replace(UNSAFE_CHARS, '_').trim())
    .filter((s) => s !== '' && s !== '.' && s !== '..')
    .map(truncateSegment)
    .filter((s) => s !== '');
  if (segments.length === 0 || segments.length > MAX_DEPTH) return null;
  return segments;
}

/**
 * Atomically publish `tmp` at `finalPath`, or "name (n).ext" if taken. link(2) fails with
 * EEXIST instead of overwriting, so two concurrent uploads of the same name can't clobber.
 */
async function publishNoClobber(tmp, finalPath) {
  const { dir, name, ext } = path.parse(finalPath);
  for (let i = 0; i < MAX_COLLISIONS; i++) {
    const candidate = i === 0 ? finalPath : path.join(dir, `${name} (${i})${ext}`);
    try {
      await fsp.link(tmp, candidate);
      await fsp.unlink(tmp);
      return candidate;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  throw new UploadError(409, 'NAME_COLLISION', 'Too many files with this name');
}

export function sendJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function sendError(res, status, code, message, extraHeaders) {
  sendJson(res, status, { error: { code, message } }, extraHeaders);
}

export function authorizeLink(url, token) {
  const given = Buffer.from(url.searchParams.get('t') ?? '');
  return given.length === token.length && crypto.timingSafeEqual(given, token);
}

export async function prepareUploadDirectory(inbox, segments) {
  let dir = inbox;
  for (const segment of segments) {
    dir = path.join(dir, segment);
    await fsp.mkdir(dir).catch((err) => {
      if (err.code !== 'EEXIST') throw err;
    });
    if (!(await fsp.lstat(dir)).isDirectory()) {
      throw new UploadError(409, 'PATH_CONFLICT', 'A file or symbolic link already exists where a folder is needed');
    }
  }
  return dir;
}

/**
 * @param {object} opts
 * @param {string} opts.inbox      absolute, already-existing, realpath'd directory
 * @param {string} opts.token      shared secret embedded in the link
 * @param {string} opts.html       drop page (config already injected)
 * @param {number} [opts.maxBytes] per-file cap; 0 = unlimited
 * @param {number} [opts.expiresAt] timestamp after which new requests are rejected
 * @param {(event: object) => void} [opts.onEvent]
 */
export function createDropzoneServer({
  inbox, token, html, maxBytes = 0, expiresAt = Infinity, onEvent = () => {}, route,
}) {
  const tokenBuf = Buffer.from(token);
  const inboxPrefix = inbox.endsWith(path.sep) ? inbox : inbox + path.sep;

  async function handleUpload(req, res) {
    let segments = null;
    try {
      segments = sanitizeRelPath(decodeURIComponent(String(req.headers['x-file-path'] ?? '')));
    } catch {
      segments = null; // malformed percent-encoding
    }
    if (!segments) throw new UploadError(400, 'BAD_PATH', 'Missing or invalid file name');

    const finalPath = path.resolve(inbox, ...segments);
    if (!finalPath.startsWith(inboxPrefix)) throw new UploadError(400, 'BAD_PATH', 'Path escapes inbox');

    const lengthHeader = req.headers['content-length'];
    const declared = lengthHeader === undefined ? null : Number(lengthHeader);
    if (declared !== null && (!Number.isSafeInteger(declared) || declared < 0)) {
      throw new UploadError(400, 'BAD_LENGTH', 'Invalid Content-Length');
    }
    if (maxBytes > 0 && declared !== null && declared > maxBytes) {
      throw new UploadError(413, 'TOO_LARGE', `File exceeds the ${maxBytes}-byte limit`);
    }
    if (declared !== null) {
      const { bavail, bsize } = await fsp.statfs(inbox);
      if (declared + DISK_HEADROOM_BYTES > bavail * bsize) {
        throw new UploadError(507, 'DISK_FULL', 'Not enough free space on the receiving machine');
      }
    }

    const dir = await prepareUploadDirectory(inbox, segments.slice(0, -1));

    // Hidden temp name in the destination dir so the final link() is same-filesystem and atomic.
    const tmp = path.join(dir, `.${path.basename(finalPath)}.${crypto.randomBytes(4).toString('hex')}.part`);
    let received = 0;
    const meter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        if (maxBytes > 0 && received > maxBytes) {
          cb(new UploadError(413, 'TOO_LARGE', `File exceeds the ${maxBytes}-byte limit`));
          return;
        }
        cb(null, chunk);
      },
    });

    try {
      await pipeline(req, meter, fs.createWriteStream(tmp, { flags: 'wx' }));
      if (declared !== null && received !== declared) {
        throw new UploadError(400, 'INCOMPLETE', `Expected ${declared} bytes, got ${received}`);
      }
      const saved = await publishNoClobber(tmp, finalPath);
      const relative = path.relative(inbox, saved);
      onEvent({ type: 'saved', path: relative, bytes: received, from: req.socket.remoteAddress });
      sendJson(res, 201, { data: { path: relative, bytes: received } });
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (req.destroyed && !(err instanceof UploadError)) {
        onEvent({ type: 'aborted', path: segments.join('/'), bytes: received, from: req.socket.remoteAddress });
        return; // client went away; nobody to answer
      }
      throw err;
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      // Same 404 for bad token and unknown route: don't confirm the service exists.
      if (Date.now() >= expiresAt || !authorizeLink(url, tokenBuf)) {
        return sendError(res, 404, 'NOT_FOUND', 'Not found');
      }

      if (route && await route(req, res, url, handleUpload)) return;

      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer', // token lives in the URL
          'x-content-type-options': 'nosniff',
          'content-security-policy':
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'",
        });
        res.end(html);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/upload') {
        await handleUpload(req, res);
        return;
      }
      sendError(res, 404, 'NOT_FOUND', 'Not found');
    } catch (err) {
      const known = err instanceof UploadError;
      if (!known) onEvent({ type: 'error', error: err });
      // If the body wasn't consumed, close the socket rather than draining gigabytes we'll discard.
      const headers = req.readableEnded ? undefined : { connection: 'close' };
      sendError(res, known ? err.status : 500, known ? err.code : 'INTERNAL', known ? err.message : 'Upload failed', headers);
    }
  });

  server.requestTimeout = 0; // Node's 300s default would kill multi-GB uploads on slow Wi-Fi
  server.headersTimeout = 60_000;
  return server;
}
