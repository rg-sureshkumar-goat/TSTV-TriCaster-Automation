// Sending files to UT's Box (RG, Dec 1, 2026), against a pretend Box that checks every SHA-1 as Box does.
import { describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { BOX_SESSION_MIN, otherName, Sha1, uploadToBox } from '../src/box-upload.ts';

const sha1 = (b: Uint8Array) => createHash('sha1').update(b).digest();

describe('the SHA-1 Box checks files with', () => {
  it('matches Node’s, whole or a piece at a time', () => {
    for (const size of [0, 1, 55, 56, 63, 64, 65, 1000, 100_003]) {
      const bytes = randomBytes(size);
      expect(Buffer.from(new Sha1().update(bytes).digest())).toEqual(sha1(bytes));
      const pieces = new Sha1();
      for (let i = 0; i < size; i += 777) pieces.update(bytes.subarray(i, i + 777));
      expect(Buffer.from(pieces.digest())).toEqual(sha1(bytes));
    }
  });
});

/** A pretend Box upload service, with a part size small enough to test with. */
function pretendBox(taken: string[] = []) {
  const stored = new Map<string, Buffer>();
  const names = new Set(taken);
  const sessions = new Map<string, { name: string; size: number; parts: Buffer[] }>();
  const asked: string[] = [];
  let next = 1;
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    asked.push(`${init.method} ${new URL(url).pathname}`);
    if (headers.get('Authorization') !== 'Bearer up-key') return Response.json({}, { status: 401 });
    if (url.includes('/files/content')) {
      const form = init.body as FormData;
      const attrs = JSON.parse(String(form.get('attributes')));
      if (names.has(attrs.name)) return Response.json({ code: 'item_name_in_use' }, { status: 409 });
      names.add(attrs.name);
      const id = String(next++);
      stored.set(id, Buffer.from(await (form.get('file') as Blob).arrayBuffer()));
      return Response.json({ entries: [{ id }] }, { status: 201 });
    }
    if (url.endsWith('/files/upload_sessions')) {
      const body = JSON.parse(String(init.body));
      if (names.has(body.file_name)) return Response.json({ code: 'item_name_in_use' }, { status: 409 });
      const id = `s${next++}`;
      sessions.set(id, { name: body.file_name, size: body.file_size, parts: [] });
      return Response.json({ id, part_size: 8_000_000, session_endpoints: { upload_part: `https://upload.example/s/${id}`, commit: `https://upload.example/s/${id}/commit`, abort: `https://upload.example/s/${id}` } }, { status: 201 });
    }
    const part = /\/s\/(s\d+)(\/commit)?$/.exec(url);
    if (part && init.method === 'PUT') {
      const bytes = Buffer.from(init.body as Uint8Array);
      if (headers.get('Digest') !== `sha=${sha1(bytes).toString('base64')}`) return Response.json({ code: 'bad_digest' }, { status: 412 });
      sessions.get(part[1])!.parts.push(bytes);
      return Response.json({ part: { part_id: String(sessions.get(part[1])!.parts.length), size: bytes.length } });
    }
    if (part && part[2]) {
      const s = sessions.get(part[1])!;
      const whole = Buffer.concat(s.parts);
      if (headers.get('Digest') !== `sha=${sha1(whole).toString('base64')}`) return Response.json({ code: 'bad_digest' }, { status: 412 });
      const id = String(next++);
      names.add(s.name);
      stored.set(id, whole);
      return Response.json({ entries: [{ id }] }, { status: 201 });
    }
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchFn, stored, asked };
}

const target = { token: 'up-key', folderId: 'f1', uploadUrl: 'https://upload.example/api/2.0' };
const source = (bytes: Buffer, name = 'A1_L3_Score.mov') => ({ name, size: bytes.length, read: async (s: number, e: number) => new Uint8Array(bytes.subarray(s, e)) });

describe('sending a file to Box', () => {
  it('sends a small file in one request', async () => {
    const box = pretendBox();
    const bytes = randomBytes(5000);
    const id = await uploadToBox(target, source(bytes), undefined, box.fetchFn);
    expect(box.stored.get(id)).toEqual(bytes);
  });

  it('sends a big one in parts, each checked, and reports how far it’s got', async () => {
    const box = pretendBox();
    const bytes = randomBytes(BOX_SESSION_MIN + 3_000_000);
    const seen: number[] = [];
    const id = await uploadToBox(target, source(bytes), (done) => seen.push(done), box.fetchFn);
    // Compared directly: a 23 MB difference is too big to print.
    const got = box.stored.get(id)!;
    expect([got.length, got.equals(bytes)]).toEqual([bytes.length, true]);
    expect(box.asked.filter((a) => a.startsWith('PUT'))).toHaveLength(3);
    expect(seen.at(-1)).toBe(bytes.length);
  });

  it('gives a file " (2)" in its name when Box already has one called that', async () => {
    const box = pretendBox(['A1_L3_Score.mov']);
    const id = await uploadToBox(target, source(randomBytes(10)), undefined, box.fetchFn);
    expect(box.stored.has(id)).toBe(true);
    expect(otherName('A1_L3_Score.mov', 2)).toBe('A1_L3_Score (2).mov');
    expect(otherName('Logo', 3)).toBe('Logo (3)');
  });
});
