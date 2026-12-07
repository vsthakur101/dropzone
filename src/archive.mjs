import path from 'node:path';
import { lstat, readdir } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import yazl from 'yazl';

export async function selectFolder(directory, { includeHidden = true } = {}) {
  const children = [];
  for (const name of (await readdir(directory)).sort()) {
    if (!includeHidden && name.startsWith('.')) continue;
    const filePath = path.join(directory, name);
    const info = await lstat(filePath);
    if (info.isDirectory() || info.isFile()) {
      children.push({
        name, filePath, info,
        children: info.isDirectory() ? await selectFolder(filePath, { includeHidden }) : null,
      });
    }
  }
  return children;
}

function archiveNames(entries) {
  const used = new Set();
  return entries.map((entry) => {
    // Keep each name a single, portable path component when the archive is extracted.
    const original = entry.name.replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').replace(/[. ]+$/, '') || '_';
    const ext = entry.children ? '' : path.extname(original);
    const stem = original.slice(0, original.length - ext.length);
    let name = original;
    for (let i = 2; used.has(name.normalize('NFC').toLowerCase()); i++) {
      name = `${stem} (${i})${ext}`;
    }
    used.add(name.normalize('NFC').toLowerCase());
    return { entry, name };
  });
}

export async function streamZip(entries, res, openSelectedFile) {
  const zip = new yazl.ZipFile();
  let activeStream;
  zip.on('error', (error) => zip.outputStream.destroy(error));

  function addEntries(items, prefix = '') {
    for (const { entry, name } of archiveNames(items)) {
      const archivePath = prefix + name;
      if (entry.children) {
        zip.addEmptyDirectory(archivePath);
        addEntries(entry.children, archivePath + '/');
        continue;
      }
      zip.addReadStreamLazy(archivePath, { size: entry.info.size }, (callback) => {
        if (zip.outputStream.destroyed) return;
        openSelectedFile(entry).then((handle) => {
          if (zip.outputStream.destroyed) {
            void handle.close().catch(() => {});
            return;
          }
          activeStream = handle.createReadStream(entry.info.size ? { end: entry.info.size - 1 } : {});
          activeStream.on('error', (error) => zip.outputStream.destroy(error));
          callback(null, activeStream);
        }, callback);
      });
    }
  }

  try {
    addEntries(entries);
    const completed = pipeline(zip.outputStream, res);
    zip.end();
    await completed;
  } finally {
    zip.outputStream.destroy();
    activeStream?.destroy();
  }
}
