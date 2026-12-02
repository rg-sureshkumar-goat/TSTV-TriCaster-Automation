// Sending a file to UT's Box (RG, Dec 1, 2026), from a browser (Choose graphic on the website), RiGster
// (show profile files) or the converter on GitHub's machines. The website hands out a key that can only
// upload into one folder; this sends the file there. Under 20 MB it goes in one request; bigger files go in
// parts (Box's "upload sessions"), each checked with its SHA-1, then the whole file's SHA-1. Plain
// TypeScript with no packages, so all three can use it.

/** Where to send the file, from the website. */
export interface BoxUploadTarget {
  token: string;
  folderId: string;
  /** https://upload.box.com/api/2.0 */
  uploadUrl: string;
}

/** The file being sent: its name, size, and a way to read any part of it. */
export interface UploadSource {
  name: string;
  size: number;
  read(start: number, end: number): Promise<Uint8Array>;
}

export class BoxUploadError extends Error {}

/** Box's smallest file for an upload in parts; smaller ones go in one request. */
export const BOX_SESSION_MIN = 20_000_000;

/** A SHA-1, worked out a piece at a time (Box checks each part, and the whole file). */
export class Sha1 {
  private h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  private block = new Uint8Array(64);
  private filled = 0;
  private length = 0;
  private w = new Uint32Array(80);

  update(bytes: Uint8Array): this {
    this.length += bytes.length;
    let at = 0;
    while (at < bytes.length) {
      const n = Math.min(64 - this.filled, bytes.length - at);
      this.block.set(bytes.subarray(at, at + n), this.filled);
      this.filled += n;
      at += n;
      if (this.filled === 64) {
        this.compress(this.block);
        this.filled = 0;
      }
    }
    return this;
  }

  private compress(b: Uint8Array): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) w[i] = (b[i * 4] << 24) | (b[i * 4 + 1] << 16) | (b[i * 4 + 2] << 8) | b[i * 4 + 3];
    for (let i = 16; i < 80; i++) {
      const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }
    let [a, bb, c, d, e] = this.h;
    for (let i = 0; i < 80; i++) {
      const f = i < 20 ? (bb & c) | (~bb & d) : i < 40 ? bb ^ c ^ d : i < 60 ? (bb & c) | (bb & d) | (c & d) : bb ^ c ^ d;
      const k = i < 20 ? 0x5a827999 : i < 40 ? 0x6ed9eba1 : i < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
      e = d;
      d = c;
      c = (bb << 30) | (bb >>> 2);
      bb = a;
      a = t;
    }
    this.h[0] += a;
    this.h[1] += bb;
    this.h[2] += c;
    this.h[3] += d;
    this.h[4] += e;
  }

  /** The SHA-1's 20 bytes. */
  digest(): Uint8Array {
    const bits = this.length * 8;
    const tail = new Uint8Array(((this.filled + 9 + 63) >> 6) * 64 - this.filled);
    tail[0] = 0x80;
    const view = new DataView(tail.buffer);
    view.setUint32(tail.length - 8, Math.floor(bits / 2 ** 32));
    view.setUint32(tail.length - 4, bits >>> 0);
    this.update(tail);
    const out = new Uint8Array(20);
    const v = new DataView(out.buffer);
    this.h.forEach((x, i) => v.setUint32(i * 4, x));
    return out;
  }
}

const base64 = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};

/** The file's name with " (2)" (then " (3)"…) before its extension, when Box already has one called that. */
export function otherName(name: string, n: number): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
}

async function errorOf(response: Response): Promise<{ code?: string; message?: string }> {
  return (await response.json().catch(() => ({}))) as { code?: string; message?: string };
}

/**
 * Sends the file to Box and returns its id there. progress is told how many bytes have gone. A file of the
 * same name already in the folder is left alone: this one gets " (2)" in its name.
 */
export async function uploadToBox(
  target: BoxUploadTarget,
  source: UploadSource,
  progress: (done: number, total: number) => void = () => undefined,
  fetchFn: typeof fetch = fetch,
): Promise<string> {
  for (let attempt = 1; attempt <= 20; attempt++) {
    const name = attempt === 1 ? source.name : otherName(source.name, attempt);
    const id = source.size < BOX_SESSION_MIN ? await uploadWhole(target, source, name, fetchFn) : await uploadInParts(target, source, name, progress, fetchFn);
    if (id) {
      progress(source.size, source.size);
      return id;
    }
  }
  throw new BoxUploadError('Box already has files with that name.');
}

/** Under 20 MB: one request. Null when the name is taken. */
async function uploadWhole(target: BoxUploadTarget, source: UploadSource, name: string, fetchFn: typeof fetch): Promise<string | null> {
  const form = new FormData();
  form.append('attributes', JSON.stringify({ name, parent: { id: target.folderId } }));
  // (Cast: browsers and Node describe what a Blob takes differently.)
  form.append('file', new Blob([(await source.read(0, source.size)) as never]), name);
  const response = await fetchFn(`${target.uploadUrl}/files/content?fields=id`, { method: 'POST', headers: { Authorization: `Bearer ${target.token}` }, body: form });
  if (response.status === 409) return null;
  if (!response.ok) {
    const e = await errorOf(response);
    throw new BoxUploadError(`Box answered ${response.status}${e.code ? ` (${e.code})` : ''}.`);
  }
  const data = (await response.json()) as { entries: { id: string }[] };
  return data.entries[0].id;
}

/** 20 MB or more: in parts. Null when the name is taken. */
async function uploadInParts(target: BoxUploadTarget, source: UploadSource, name: string, progress: (done: number, total: number) => void, fetchFn: typeof fetch): Promise<string | null> {
  const auth = { Authorization: `Bearer ${target.token}` };
  const started = await fetchFn(`${target.uploadUrl}/files/upload_sessions`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder_id: target.folderId, file_size: source.size, file_name: name }),
  });
  if (started.status === 409) return null;
  if (!started.ok) {
    const e = await errorOf(started);
    throw new BoxUploadError(`Box didn’t start the upload: ${started.status}${e.code ? ` (${e.code})` : ''}.`);
  }
  const session = (await started.json()) as { part_size: number; session_endpoints: { upload_part: string; commit: string; abort?: string } };
  const whole = new Sha1();
  const parts: unknown[] = [];
  try {
    for (let start = 0; start < source.size; start += session.part_size) {
      const end = Math.min(start + session.part_size, source.size);
      const bytes = await source.read(start, end);
      whole.update(bytes);
      const sent = await fetchFn(session.session_endpoints.upload_part, {
        method: 'PUT',
        headers: { ...auth, 'Content-Type': 'application/octet-stream', Digest: `sha=${base64(new Sha1().update(bytes).digest())}`, 'Content-Range': `bytes ${start}-${end - 1}/${source.size}` },
        body: bytes as never,
      });
      if (!sent.ok) throw new BoxUploadError(`Box didn’t take part of the file: ${sent.status}.`);
      parts.push(((await sent.json()) as { part: unknown }).part);
      progress(end, source.size);
    }
    // Box may still be putting the parts together: it says when to ask again.
    const sha = `sha=${base64(whole.digest())}`;
    for (let tries = 0; tries < 30; tries++) {
      const done = await fetchFn(session.session_endpoints.commit, { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json', Digest: sha }, body: JSON.stringify({ parts }) });
      if (done.status === 202) {
        await new Promise((r) => setTimeout(r, Number(done.headers.get('Retry-After') ?? 1) * 1000));
        continue;
      }
      if (done.status === 409) return null;
      if (!done.ok) throw new BoxUploadError(`Box didn’t finish the upload: ${done.status}.`);
      return ((await done.json()) as { entries: { id: string }[] }).entries[0].id;
    }
    throw new BoxUploadError('Box took too long to finish the upload.');
  } catch (e) {
    if (session.session_endpoints.abort) await fetchFn(session.session_endpoints.abort, { method: 'DELETE', headers: auth }).catch(() => undefined);
    throw e;
  }
}
