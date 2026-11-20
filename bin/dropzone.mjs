#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createDropzoneServer } from '../src/server.mjs';

const HELP = `dropzone — receive files from any device on your Wi-Fi

Usage: dropzone [options]

  -d, --dir <path>     where received files are saved   (default: ~/Dropzone-Inbox)
  -p, --port <n>       port to listen on                  (default: 8787)
  -t, --token <str>    fixed link token, so the link survives restarts
                       (default: random each run; env DROPZONE_TOKEN)
  -m, --max <size>     per-file size cap, e.g. 500M, 20G  (default: unlimited)
  -h, --help
`;

function parseSize(input) {
  const m = /^(\d+(?:\.\d+)?)\s*([kmgt]?)b?$/i.exec(String(input).trim());
  if (!m) throw new Error(`Invalid size: ${input}`);
  const pow = { '': 0, k: 1, m: 2, g: 3, t: 4 }[m[2].toLowerCase()];
  return Math.floor(Number(m[1]) * 1024 ** pow);
}

function expandHome(p) {
  return p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** Non-internal IPv4 addresses, Wi-Fi/Ethernet (en*) first. */
function lanAddresses() {
  const out = [];
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family === 'IPv4' && !a.internal) out.push({ name, address: a.address });
    }
  }
  return out.sort((a, b) => Number(b.name.startsWith('en')) - Number(a.name.startsWith('en')));
}

/** Bonjour name — stays valid when DHCP hands out a new IP. */
function bonjourHost() {
  try {
    return `${execFileSync('scutil', ['--get', 'LocalHostName'], { encoding: 'utf8' }).trim()}.local`;
  } catch {
    const h = os.hostname();
    return h.endsWith('.local') ? h : `${h}.local`;
  }
}

function copyToClipboard(text) {
  if (process.platform !== 'darwin') return false;
  try {
    const p = spawn('pbcopy', { stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('error', () => {});
    p.stdin.end(text);
    return true;
  } catch {
    return false;
  }
}

function formatBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function main() {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string', short: 'd' },
      port: { type: 'string', short: 'p' },
      token: { type: 'string', short: 't' },
      max: { type: 'string', short: 'm' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }

  const port = Number(values.port ?? process.env.DROPZONE_PORT ?? 8787);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${values.port}`);
  const maxBytes = values.max ? parseSize(values.max) : 0;
  const token = values.token ?? process.env.DROPZONE_TOKEN ?? crypto.randomBytes(12).toString('base64url');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(token)) throw new Error('Token must be 8–128 chars of [A-Za-z0-9_-]');

  const inboxRaw = path.resolve(expandHome(values.dir ?? process.env.DROPZONE_DIR ?? '~/Dropzone-Inbox'));
  fs.mkdirSync(inboxRaw, { recursive: true });
  const inbox = fs.realpathSync(inboxRaw);

  const host = bonjourHost();
  const pageTemplate = fs.readFileSync(fileURLToPath(new URL('../public/index.html', import.meta.url)), 'utf8');
  const html = pageTemplate.replace(
    '__DROPZONE_CONFIG__',
    // Escape '<' so a weird hostname can't close the <script> tag.
    JSON.stringify({ maxBytes, receiver: host.replace(/\.local$/, '') }).replace(/</g, '\\u003c'),
  );

  const log = (msg) => process.stdout.write(`${new Date().toLocaleTimeString()}  ${msg}\n`);
  const server = createDropzoneServer({
    inbox,
    token,
    html,
    maxBytes,
    onEvent: (e) => {
      if (e.type === 'saved') log(`✓ ${e.path}  (${formatBytes(e.bytes)})  from ${e.from}`);
      else if (e.type === 'aborted') log(`✗ ${e.path}  cancelled after ${formatBytes(e.bytes)}  from ${e.from}`);
      else if (e.type === 'error') log(`! ${e.error?.stack ?? e.error}`);
    },
  });

  server.on('error', (err) => {
    process.stderr.write(err.code === 'EADDRINUSE'
      ? `Port ${port} is already in use. Try --port ${port + 1}\n`
      : `${err.stack}\n`);
    process.exit(1);
  });

  server.listen(port, '0.0.0.0', () => {
    const actualPort = server.address().port;
    const qs = `/?t=${token}`;
    const ips = lanAddresses();
    const primary = ips.length > 0 ? `http://${ips[0].address}:${actualPort}${qs}` : `http://${host}:${actualPort}${qs}`;
    const copied = copyToClipboard(primary);

    process.stdout.write(`\n  Dropzone is running. Saving to ${inbox}\n\n`);
    process.stdout.write(`  Open this on the other machine${copied ? ' (copied to clipboard)' : ''}:\n\n    ${primary}\n\n`);
    const alternates = [...ips.slice(1).map((a) => `http://${a.address}:${actualPort}${qs}`), `http://${host}:${actualPort}${qs}`];
    process.stdout.write(`  Alternatives:\n${alternates.map((u) => `    ${u}`).join('\n')}\n\n`);
    if (maxBytes) process.stdout.write(`  Per-file limit: ${formatBytes(maxBytes)}\n`);
    process.stdout.write('  Ctrl+C to stop.\n\n');
  });

  const shutdown = () => {
    log('Stopping…');
    server.close(() => process.exit(0));
    server.closeAllConnections();
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

try {
  main();
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
}
