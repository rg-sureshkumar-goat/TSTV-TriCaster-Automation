// Moves the show graphics from the Google Drive to UT's Box, on a GitHub machine (RG, Dec 2, 2026). The
// website starts this (see .github/workflows/move-to-box.yml); it asks the website for one file at a time,
// downloads it from the Drive, sends it to its folder in Box, and tells the website, which switches the
// show profile or rundown graphic to the Box copy. A file that can't be moved is skipped (and named in
// the log), and the rest carry on; running it again tries what's left.
//
//   SITE_URL=https://… CONVERTER_SECRET=… node tools/converter/src/move.ts
//
// The log is public (the repository is), so it prints only file names and sizes, never a key.
import { createWriteStream } from 'node:fs';
import { mkdtemp, open, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { uploadToBox } from '../../../packages/shared/src/box-upload.ts';
import type { Site } from './main.ts';

export interface NextFile {
  done: boolean;
  left: number;
  key: string;
  driveFileId: string;
  fileName: string;
  size: number;
  folderId: string;
  driveToken: string;
  boxToken: string;
}

export interface Places {
  drive?: string;
  upload?: string;
}

const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://upload.box.com/api/2.0';

async function website<T>(site: Site, route: string, body: unknown): Promise<T> {
  const response = await fetch(`${site.url.replace(/\/+$/, '')}/api/converter/move/${route}`, {
    method: 'POST',
    headers: { 'X-Converter-Secret': site.secret, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) throw new Error(data.error ?? `The website answered ${response.status}.`);
  return data;
}

const megabytes = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;

/** Copies one file from the Drive to its folder in Box, and returns its id there. */
async function copy(file: NextFile, folder: string, places: Places): Promise<string> {
  const local = path.join(folder, 'file');
  const response = await fetch(`${places.drive ?? DRIVE}/files/${encodeURIComponent(file.driveFileId)}?alt=media`, { headers: { Authorization: `Bearer ${file.driveToken}` } });
  if (!response.ok || !response.body) throw new Error(`Google Drive answered ${response.status} to the download.`);
  await pipeline(Readable.fromWeb(response.body as never), createWriteStream(local));
  const handle = await open(local);
  try {
    const { size } = await handle.stat();
    if (size !== file.size) throw new Error(`It downloaded as ${megabytes(size)}, not ${megabytes(file.size)}.`);
    const read = async (start: number, end: number) => {
      const bytes = new Uint8Array(end - start);
      await handle.read(bytes, 0, end - start, start);
      return bytes;
    };
    return await uploadToBox({ token: file.boxToken, folderId: file.folderId, uploadUrl: places.upload ?? UPLOAD }, { name: file.fileName, size, read });
  } finally {
    await handle.close();
    await rm(local, { force: true });
  }
}

/** Moves everything that's left. Returns how many files moved, and the names of any that couldn't. */
export async function moveAll(site: Site, places: Places = {}): Promise<{ moved: number; failed: string[] }> {
  const skip: string[] = [];
  const failed: string[] = [];
  let moved = 0;
  const folder = await mkdtemp(path.join(os.tmpdir(), 'tstv-move-'));
  try {
    for (;;) {
      const file = await website<NextFile>(site, 'next', { skip });
      if (file.done) break;
      if (process.env.GITHUB_ACTIONS) {
        console.log(`::add-mask::${file.driveToken}`);
        console.log(`::add-mask::${file.boxToken}`);
      }
      console.log(`${file.left} left. Moving ${file.fileName} (${megabytes(file.size)})…`);
      try {
        const fileId = await copy(file, folder, places);
        const { wanted } = await website<{ wanted: boolean }>(site, 'done', { key: file.key, driveFileId: file.driveFileId, fileId });
        if (wanted) moved++;
        else console.log('  It was changed on the website meanwhile, so the copy was dropped.');
      } catch (e) {
        console.log(`  Couldn’t move it: ${e instanceof Error ? e.message : String(e)}`);
        failed.push(file.fileName);
        skip.push(file.key);
      }
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  console.log(`Moved ${moved} ${moved === 1 ? 'file' : 'files'} to UT’s Box.${failed.length ? ` Couldn’t move: ${failed.join(', ')}.` : ''}`);
  return { moved, failed };
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  const site = { url: process.env.SITE_URL ?? '', secret: process.env.CONVERTER_SECRET ?? '' };
  if (!site.url || !site.secret) {
    console.error('Needs SITE_URL and CONVERTER_SECRET.');
    process.exit(2);
  }
  moveAll(site).then(
    ({ failed }) => process.exit(failed.length ? 1 : 0),
    (e) => {
      console.log(`The move stopped: ${e instanceof Error ? e.message : String(e)}`);
      process.exit(1);
    },
  );
}
