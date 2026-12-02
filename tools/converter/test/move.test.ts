// Moving the show graphics from the Google Drive to UT's Box on GitHub's machines (RG, Dec 2, 2026),
// against a pretend website, Drive and Box.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { moveAll } from '../src/move.ts';

const SECRET = 'converter-secret';
let server: Server;
let site: string;

/** The pretend Drive's files, and Box's. */
const drive = new Map<string, Buffer>();
const box = new Map<string, { name: string; folder: string; bytes: Buffer }>();
/** What the website holds: each file's key, where it is, and its id there. */
const rows = [
  { key: 'profile:show1:greenScreen', fileName: 'Green.png', driveFileId: 'd1', folderId: 'perm-show1', where: 'drive' as 'drive' | 'box' },
  { key: 'profile:show1:permanent:Intro', fileName: 'Intro.mov', driveFileId: 'd2', folderId: 'perm-show1', where: 'drive' as 'drive' | 'box' },
  { key: 'graphic:ep1:el1', fileName: 'A1_L3.mov', driveFileId: 'd3', folderId: 'ep1-folder', where: 'drive' as 'drive' | 'box' },
  // Gone from the Drive: it can't be moved, and the rest carry on.
  { key: 'graphic:ep1:el2', fileName: 'Missing.mov', driveFileId: 'd-missing', folderId: 'ep1-folder', where: 'drive' as 'drive' | 'box' },
];
/** Changed on the website while it was being copied. */
let changeWhileCopying = '';
let next = 1;

beforeAll(async () => {
  drive.set('d1', Buffer.from('green screen'));
  drive.set('d2', Buffer.alloc(21_000_000, 7)); // big enough for Box's upload in parts
  drive.set('d3', Buffer.from('lower third'));
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      const json = (status: number, data: unknown) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };
      if (url.pathname.startsWith('/api/')) {
        if (req.headers['x-converter-secret'] !== SECRET) return json(401, { error: 'Wrong converter secret.' });
        const sent = JSON.parse(body.toString() || '{}');
        if (url.pathname === '/api/converter/move/next') {
          const left = rows.filter((r) => r.where === 'drive' && !sent.skip.includes(r.key));
          if (!left.length) return json(200, { done: true, left: 0 });
          const r = left[0];
          if (r.key === changeWhileCopying) r.driveFileId = 'changed';
          return json(200, { done: false, left: left.length, key: r.key, driveFileId: r.key === changeWhileCopying ? 'd3' : r.driveFileId, fileName: r.fileName, size: drive.get(r.key === changeWhileCopying ? 'd3' : r.driveFileId)?.length ?? 5, folderId: r.folderId, driveToken: 'drive-key', boxToken: 'box-key' });
        }
        if (url.pathname === '/api/converter/move/done') {
          const r = rows.find((x) => x.key === sent.key)!;
          const file = box.get(sent.fileId);
          if (!file || file.folder !== r.folderId) return json(400, { error: 'Not in the right folder.' });
          if (r.driveFileId !== sent.driveFileId) {
            r.where = 'box'; // as if it had been replaced on the website, straight into Box
            box.delete(sent.fileId);
            return json(200, { ok: true, wanted: false });
          }
          r.where = 'box';
          r.driveFileId = sent.fileId;
          return json(200, { ok: true, wanted: true });
        }
      }
      // The Drive's download.
      const d = /^\/drive\/files\/([^/]+)$/.exec(url.pathname);
      if (d) {
        if (req.headers.authorization !== 'Bearer drive-key' || url.searchParams.get('alt') !== 'media') return json(401, {});
        const bytes = drive.get(d[1]);
        if (!bytes) return json(404, {});
        res.writeHead(200);
        return res.end(bytes);
      }
      if (req.headers.authorization !== 'Bearer box-key') return json(401, {});
      // Box's upload of a small file, in one go.
      if (url.pathname === '/upload/files/content') {
        const form = await new Response(body, { headers: { 'Content-Type': String(req.headers['content-type']) } }).formData();
        const attributes = JSON.parse(String(form.get('attributes'))) as { name: string; parent: { id: string } };
        const id = String(next++);
        box.set(id, { name: attributes.name, folder: attributes.parent.id, bytes: Buffer.from(await (form.get('file') as Blob).arrayBuffer()) });
        return json(201, { entries: [{ id }] });
      }
      // Box's upload of a big file, in parts.
      if (url.pathname === '/upload/files/upload_sessions' && req.method === 'POST') {
        const { folder_id, file_size, file_name } = JSON.parse(body.toString());
        const id = `s${next++}`;
        sessions.set(id, { folder: folder_id, name: file_name, bytes: Buffer.alloc(file_size) });
        return json(201, { id, part_size: 8_000_000, total_parts: Math.ceil(file_size / 8_000_000), session_endpoints: { upload_part: `${site}/upload/files/upload_sessions/${id}`, commit: `${site}/upload/files/upload_sessions/${id}/commit` } });
      }
      const part = /^\/upload\/files\/upload_sessions\/([^/]+)$/.exec(url.pathname);
      if (part && req.method === 'PUT') {
        const [, start] = /bytes (\d+)-/.exec(String(req.headers['content-range']))!;
        body.copy(sessions.get(part[1])!.bytes, Number(start));
        return json(200, { part: { part_id: `p${start}`, offset: Number(start), size: body.length } });
      }
      const commit = /^\/upload\/files\/upload_sessions\/([^/]+)\/commit$/.exec(url.pathname);
      if (commit) {
        const s = sessions.get(commit[1])!;
        const id = String(next++);
        box.set(id, { name: s.name, folder: s.folder, bytes: s.bytes });
        return json(201, { entries: [{ id }] });
      }
      json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
const sessions = new Map<string, { folder: string; name: string; bytes: Buffer }>();

afterAll(() => {
  server?.close();
});

describe('moving the show graphics from Google Drive to Box (RG, Dec 2, 2026)', () => {
  it('copies every file into its folder in Box, skips one it can’t get, and the website switches to the copies', async () => {
    const result = await moveAll({ url: site, secret: SECRET }, { drive: `${site}/drive`, upload: `${site}/upload` });
    expect(result).toEqual({ moved: 3, failed: ['Missing.mov'] });
    for (const r of rows.slice(0, 3)) {
      expect(r.where).toBe('box');
      expect(box.get(r.driveFileId)?.folder).toBe(r.folderId);
      expect(box.get(r.driveFileId)?.name).toBe(r.fileName);
    }
    expect(box.get(rows[1].driveFileId)!.bytes.equals(drive.get('d2')!)).toBe(true);
    expect(box.get(rows[2].driveFileId)!.bytes.toString()).toBe('lower third');
    // The Drive's originals stay, as a backup.
    expect(drive.size).toBe(3);
  }, 60_000);

  it('drops the copy of a file that was changed on the website while it was moving', async () => {
    rows.push({ key: 'graphic:ep1:el3', fileName: 'B1_OTSL.mov', driveFileId: 'd3', folderId: 'ep1-folder', where: 'drive' });
    changeWhileCopying = 'graphic:ep1:el3';
    const before = box.size;
    // The missing file from before is tried again too.
    const result = await moveAll({ url: site, secret: SECRET }, { drive: `${site}/drive`, upload: `${site}/upload` });
    expect(result).toEqual({ moved: 0, failed: ['Missing.mov'] });
    expect(box.size).toBe(before);
  }, 30_000);
});
