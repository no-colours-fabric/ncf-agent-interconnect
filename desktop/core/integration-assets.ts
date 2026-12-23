import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

// Only files under the application's own runtime directory belong here.
// Profile entries, credentials and mutable client state have separate owners.
export async function requireAssetDirectory(directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw new Error('INVALID_INTEGRATION_DIRECTORY');
}

export async function publishManagedFile(
  root: string,
  relative: string,
  content: string | Buffer,
  mode = 0o600,
) {
  const parts = relative.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:]/.test(part)))
    throw new Error('INVALID_INTEGRATION_PATH');
  let directory = root;
  await requireAssetDirectory(directory);
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    await requireAssetDirectory(directory);
  }
  const file = path.join(directory, parts.at(-1)!);
  const bytes = Buffer.from(content);
  const info = await lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
  });
  if (info) {
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1)
      throw new Error('INVALID_INTEGRATION_FILE');
    if (
      info.size === bytes.length &&
      (process.platform === 'win32' || (info.mode & 0o777) === mode) &&
      (await readFile(file)).equals(bytes)
    )
      return;
  }
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, bytes, { mode, flag: 'wx' });
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}
