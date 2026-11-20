# Dropzone

Receive files from any device on the same Wi-Fi. You run one command on your Mac and send the printed link to the other device. Anything dropped on that page (files or whole folders) is saved on your Mac. The sender needs only a browser: no app, no account, and no "accept" prompt on either side.

```
 Other device (browser)                     Your Mac
 ┌──────────────────────┐   same Wi-Fi    ┌──────────────────────────────┐
 │ http://192.168.1.5:  │                 │ node bin/dropzone.mjs        │
 │   8787/?t=TOKEN      │  POST /upload   │  token check (constant-time) │
 │ ┌──────────────────┐ │ ──────────────► │  stream → .name.xxxx.part    │
 │ │ Drop files here  │ │  raw file body  │  link() → final name         │
 │ └──────────────────┘ │  X-File-Path    │  ~/Dropzone-Inbox/...        │
 └──────────────────────┘                 └──────────────────────────────┘
```

## Run

Requires Node 20+. There are no dependencies to install.

```bash
node bin/dropzone.mjs
```

The command prints the link and copies it to your clipboard:

```
  Dropzone is running. Saving to /Users/you/Dropzone-Inbox

  Open this on the other machine (copied to clipboard):

    http://192.168.1.5:8787/?t=Xk3...

  Alternatives:
    http://MacBook-Pro-2.local:8787/?t=Xk3...
```

Each received file is logged as it lands. Press Ctrl+C to stop.

| Option | Default | |
|---|---|---|
| `-d, --dir` | `~/Dropzone-Inbox` | where received files are saved |
| `-p, --port` | `8787` | |
| `-t, --token` | random per run | fixed token so the link survives restarts (also `DROPZONE_TOKEN`) |
| `-m, --max` | unlimited | per-file cap, e.g. `500M`, `20G` |

## Behaviour

- **Folders keep their structure.** Dropping `Trip/` creates `~/Dropzone-Inbox/Trip/...`. `.DS_Store`, `Thumbs.db` and `desktop.ini` are skipped. Empty folders are not recreated.
- **Existing files are never overwritten.** A second `report.pdf` is saved as `report (1).pdf`. The rename uses `link(2)`, which fails instead of replacing, so even simultaneous uploads with the same name can't overwrite each other.
- **No half-written files.** Data is written to a hidden `.name.xxxx.part` file and appears under its real name only when every byte has arrived. If the sender cancels or loses Wi-Fi, the partial file is deleted.
- **Large files are fine.** The body is streamed straight to disk, so memory use doesn't grow with file size. Node's default 5-minute request timeout is turned off, and the server rejects an upload up front if the disk lacks room for it plus 256 MB.
- **Three files upload at a time**, each with its own progress bar. Failed files can be retried with one click.

## Security model

The link is the only key, so treat it like a password for writing into one folder.

- Requests without the token, or with a wrong one, get a plain 404. The token is compared in constant time.
- Paths sent by the browser are cleaned: `..`, absolute paths, control characters and reserved characters are removed, and each name is limited to 200 bytes. The resolved path must stay inside the inbox.
- The server only accepts uploads. It can't list, read or delete anything.
- The connection is plain HTTP, so anyone on the same Wi-Fi who can sniff traffic could see the token and the files. That's fine on your home network. On café or office Wi-Fi, use a fixed `--token`, stop the server when you're done, or put it behind HTTPS.

## Troubleshooting

- **The link doesn't open on the other device.** Check that both devices are on the same network: guest Wi-Fi and "client isolation" block device-to-device traffic. On the first run, macOS may ask whether `node` may accept incoming connections; allow it. You can check under System Settings → Network → Firewall.
- **The IP changed.** Use the `.local` link instead; it follows your Mac's Bonjour name.
- **Your Mac sleeps during big transfers.** Run `caffeinate -i node bin/dropzone.mjs`.

## Test

```bash
npm test
```
