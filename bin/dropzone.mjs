#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseArgs } from 'node:util';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import qr from 'qrcode-terminal';
import { createDropzoneServer } from '../src/server.mjs';
import { createSendServer, selectFiles } from '../src/send.mjs';
import { selectFolder } from '../src/archive.mjs';
import { startSendPanel } from '../src/panel.mjs';

const HELP = `dropzone — transfer files between devices on your Wi-Fi

Usage: dropzone [options]
       dropzone send [--port <n>] [--expires <minutes>] [--no-qr] [file-or-folder...]
       dropzone send --cwd [--port <n>] [--expires <minutes>] [--no-qr]
       dropzone panel [--port <n>]  (default: choose a free download port)

  -d, --dir <path>     where received files are saved   (default: ~/Dropzone-Inbox)
  -p, --port <n>       port to listen on                  (default: 8787)
  -t, --token <str>    fixed link token, so the link survives restarts
                       (default: random each run; env DROPZONE_TOKEN)
  -m, --max <size>     per-file size cap, e.g. 500M, 20G  (default: unlimited)
      --expires <n>   link lifetime in whole minutes (default: 60 for random tokens, max: 1440)
      --no-qr         hide the terminal QR code
      --cwd           share the contents of the current directory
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

function printQr(url) {
  qr.generate(url, { small: true }, (output) => {
    const rows = output.trimEnd().split('\n');
    const margin = '███';
    const border = '█'.repeat(rows[0].length + margin.length * 2);
    const paddedRows = [border, border, ...rows.map((row) => margin + row + margin), border, border];
    // Use explicit colors so the QR stays readable on light and dark terminal themes.
    process.stdout.write(paddedRows.map((row) => `\x1b[97;40m${row}\x1b[0m\n`).join(''));
  });
}

async function main() {
  const args = process.argv.slice(2);
  const sending = args[0] === 'send';
  const panelMode = args[0] === 'panel';
  const { values, positionals } = parseArgs({
    args: sending || panelMode ? args.slice(1) : args,
    allowPositionals: sending,
    options: {
      port: { type: 'string', short: 'p' },
      help: { type: 'boolean', short: 'h' },
      ...(panelMode ? {} : {
        'no-qr': { type: 'boolean' },
        expires: { type: 'string' },
      }),
      ...(sending ? { cwd: { type: 'boolean' } } : {}),
      ...(!sending && !panelMode ? {
        dir: { type: 'string', short: 'd' },
        token: { type: 'string', short: 't' },
        max: { type: 'string', short: 'm' },
      } : {}),
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
    return;
  }

  const port = Number(values.port ?? (panelMode ? 0 : process.env.DROPZONE_PORT ?? 8787));
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${values.port}`);
  if (panelMode) {
    const lanHost = lanAddresses()[0]?.address ?? bonjourHost();
    const panel = await startSendPanel({ lanHost, sharePort: port });
    const shutdown = () => {
      panel.close().catch((error) => {
        process.stderr.write(`${error.message}\n`);
        process.exitCode = 1;
      });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
    process.stdout.write(`\n  Open the Send panel on this Mac:\n\n    ${panel.url}\n\n  Ctrl+C to close the panel.\n\n`);
    if (process.platform === 'darwin') {
      const browser = spawn('open', [panel.url], { stdio: 'ignore' });
      browser.on('error', () => {}); // The printed URL is available if automatic opening fails.
    }
    return;
  }
  const fixedToken = sending ? undefined : values.token ?? process.env.DROPZONE_TOKEN;
  const token = fixedToken ?? crypto.randomBytes(12).toString('base64url');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(token)) throw new Error('Token must be 8–128 chars of [A-Za-z0-9_-]');

  const expiryOption = values.expires ?? (fixedToken === undefined ? '60' : undefined);
  if (expiryOption !== undefined && (!/^\d{1,4}$/.test(expiryOption) || Number(expiryOption) < 1 ||
      Number(expiryOption) > 1440)) {
    throw new Error('--expires must be a whole number of minutes from 1 to 1440');
  }
  const lifetime = expiryOption === undefined ? Infinity : Number(expiryOption) * 60_000;

  if (sending) {
    if (values.cwd && positionals.length > 0) throw new Error('--cwd cannot be combined with file or folder paths.');
    if (!values.cwd && positionals.length === 0) {
      if (!process.stdin.isTTY) throw new Error('Pass a file or folder path to send.');
      const prompt = createInterface({ input: process.stdin, output: process.stdout });
      try {
        const input = (await prompt.question('Enter the file or folder path (Enter to cancel): ')).trim();
        if (!input) return;
        positionals.push(input);
      } finally {
        prompt.close();
      }
    }
    const directory = values.cwd && path.resolve(process.env.INIT_CWD || process.cwd());
    const files = directory
      ? await selectFolder(directory, { includeHidden: false })
      : await selectFiles(positionals.map(expandHome));
    if (files.length === 0) throw new Error(`No shareable files or folders in ${directory}`);
    const expiresAt = Date.now() + lifetime;
    const server = createSendServer({ files, token, expiresAt });
    listen(server, {
      port, token, expiresAt, showQr: !values['no-qr'],
      title: `Sharing ${files.length} ${files.length === 1 ? 'item' : 'items'}${directory ? ` from ${directory}` : ''}`,
    });
    return;
  }

  const maxBytes = values.max ? parseSize(values.max) : 0;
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
  const expiresAt = Date.now() + lifetime;
  const server = createDropzoneServer({
    inbox,
    token,
    html,
    maxBytes,
    expiresAt,
    onEvent: (e) => {
      if (e.type === 'saved') log(`✓ ${e.path}  (${formatBytes(e.bytes)})  from ${e.from}`);
      else if (e.type === 'aborted') log(`✗ ${e.path}  cancelled after ${formatBytes(e.bytes)}  from ${e.from}`);
      else if (e.type === 'error') log(`! ${e.error?.stack ?? e.error}`);
    },
  });
  listen(server, {
    port, token, host, expiresAt, showQr: !values['no-qr'],
    title: `Dropzone is running. Saving to ${inbox}`,
    detail: maxBytes ? `Per-file limit: ${formatBytes(maxBytes)}` : '',
  });
}

function listen(server, { port, token, host = bonjourHost(), expiresAt, showQr, title, detail }) {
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

    process.stdout.write(`\n  ${title}\n\n`);
    process.stdout.write(`  Open this on the other machine${copied ? ' (copied to clipboard)' : ''}:\n\n    ${primary}\n\n`);
    if (showQr && process.stdout.isTTY) printQr(primary);
    const alternates = [...ips.slice(1).map((a) => `http://${a.address}:${actualPort}${qs}`), `http://${host}:${actualPort}${qs}`];
    process.stdout.write(`  Alternatives:\n${alternates.map((u) => `    ${u}`).join('\n')}\n\n`);
    if (detail) process.stdout.write(`  ${detail}\n`);
    if (Number.isFinite(expiresAt)) {
      process.stdout.write(`  Link expires at ${new Date(expiresAt).toLocaleString()}.\n`);
      const expiry = setTimeout(() => {
        process.stdout.write('Link expired. Finishing active transfers…\n');
        server.close();
      }, expiresAt - Date.now());
      server.once('close', () => clearTimeout(expiry));
    }
    process.stdout.write('  Ctrl+C to stop sharing immediately.\n\n');
  });

  const shutdown = () => {
    process.stdout.write('Stopping…\n');
    server.close();
    server.closeAllConnections();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
});
