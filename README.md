# Dropzone

Send and receive files between your Mac and devices on the same Wi-Fi. Run one command on your Mac, then open the printed link or scan its QR code on the other device. That device only needs a browser.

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

Requires Node 20+. Install the dependencies before running Dropzone.

```bash
npm install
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
| `--no-qr` | show QR in an interactive terminal | hide the terminal QR code |
| `--expires <minutes>` | 60 minutes for random tokens | expire the link after 1–1440 minutes |

Links with a fixed receive token stay available for the session unless you set `--expires`. An expired link blocks new transfers. Transfers already in progress can finish. Press Ctrl+C to stop sharing immediately, including active transfers.

## Send files

### Use the Send panel

```bash
npm run send:panel
```

The panel opens in your Mac's browser. Drag in files or folders, review the list, and click **Share**. On the receiving device, scan the QR code or open the displayed link. Click **Stop sharing** to revoke the link and start a new share from the same panel. Links expire after an hour, and Ctrl+C closes the panel and stops sharing.

The panel is available only on the Mac. It temporarily copies selected files to local disk to make them downloadable. Stopping a share or closing the panel removes those copies. The download server picks an available port by default, so it can run alongside receive mode.

### Send from the terminal

```bash
npm run send
```

Enter the file or folder path when prompted. You can paste a path with spaces directly, without adding quotes. To provide paths on the command line, use:

```bash
node bin/dropzone.mjs send ~/Desktop/report.pdf ~/Pictures/Trip
```

Open the printed link or scan the QR code on the receiving device. Download individual files, download a folder as a ZIP, or choose **Download all as ZIP** for the whole batch. ZIPs are streamed directly and retain nested and empty folders. Symbolic links inside shared folders are skipped.

Individual file downloads support HTTP byte ranges, so a compatible browser or download manager can resume an interrupted transfer while the link is still valid. Generated ZIP downloads start over if interrupted.

Keep selected files unchanged until the recipient finishes downloading. Use `--port 8788` to run a send session alongside a receive session on the default port.

### Share the current directory

Run `npm run send:here` from the Dropzone project or one of its subdirectories. To share a directory outside the project, open Terminal in that directory and run `node /path/to/dropzone/bin/dropzone.mjs send --cwd`.

The QR code opens a read-only page listing the directory's files and folders. Files download individually and folders download as ZIPs. Hidden entries and symbolic links are skipped, including inside folders. The list is captured when you start sharing. Start a new session to include newly added files. Anyone with the link can download the listed items, so run it in a directory you intend to share.

## Behaviour

- **Folders keep their structure.** Dropping `Trip/` creates `~/Dropzone-Inbox/Trip/...`. `.DS_Store`, `Thumbs.db` and `desktop.ini` are skipped. Empty folders are not recreated.
- **Existing files are never overwritten.** A second `report.pdf` is saved as `report (1).pdf`. The rename uses `link(2)`, which fails instead of replacing, so even simultaneous uploads with the same name can't overwrite each other.
- **No half-written files.** Data is written to a hidden `.name.xxxx.part` file and appears under its real name only when every byte has arrived. If the sender cancels or loses Wi-Fi, the partial file is deleted.
- **Large files are fine.** The body is streamed straight to disk, so memory use doesn't grow with file size. Node's default 5-minute request timeout is turned off, and the server rejects an upload up front if the disk lacks room for it plus 256 MB.
- **Three files upload at a time**, each with its own progress bar. Failed files can be retried with one click.

## Security model

Treat each link like a password. Receive and send sessions grant different permissions.

- Requests without the token, or with a wrong one, get a plain 404. The token is compared in constant time.
- Paths sent by the browser are cleaned: `..`, absolute paths, control characters and reserved characters are removed, and each name is limited to 200 bytes. The resolved path must stay inside the inbox.
- Receive mode allows uploads into the inbox. Existing symbolic links in an upload's destination folders are rejected.
- Send mode uses a fresh random token and grants download access to the selected files only.
- Use plain HTTP on a trusted network. Anyone who can observe HTTP traffic can read the token and files. Use an HTTPS reverse proxy on an untrusted network.

## Troubleshooting

- **The link doesn't open on the other device.** Check that both devices are on the same network: guest Wi-Fi and "client isolation" block device-to-device traffic. On the first run, macOS may ask whether `node` may accept incoming connections; allow it. You can check under System Settings → Network → Firewall.
- **The IP changed.** Use the `.local` link instead; it follows your Mac's Bonjour name.
- **Your Mac sleeps during big transfers.** Run `caffeinate -i node bin/dropzone.mjs`.

## Test

```bash
npm test
```
