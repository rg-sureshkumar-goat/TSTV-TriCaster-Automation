// Show profiles (RG, Nov 2, 2026): two laptops share a show's permanent graphics, green screen and music
// through UT's Box (Dec 1, 2026; Google Drive before). A pretend website, Box and Google Drive stand in for
// the real ones.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { DEFAULT_SHOW_SETTINGS } from '@tstv/shared';
import { Runtime } from '../src/main/runtime.ts';
import { Store } from '../src/main/store.ts';

const KEY = 'tstv-abcdefghijklmnopqrstuvwxyz';
let folder: string;
let server: Server;
let site: string;
/** What the pretend Box holds, and the old Google Drive, by file id; and each show's profile, by slot. */
const box = new Map<string, { name: string; folder: string; bytes: Buffer }>();
const drive = new Map<string, { name: string; bytes: Buffer }>();
type Listed = { driveFileId: string; fileName: string; size: number; md5: null; current: boolean; storage: 'box' | 'drive' };
const profiles: Record<string, Record<string, Listed>> = { show1: {}, show2: {} };
/** Which show the RiGster key's episode belongs to. */
let keyShow = 'show1';
/** The files attached to the key's episode's rundown on the website (RG, Nov 17, 2026). */
let episodeGraphics: { elementId: string; driveFileId: string; fileName: string; size: number; md5: null; uploadedBy: null; uploadedAt: number; storage: 'box' | 'drive' }[] = [];
/** How many times RiGster asked for the shows without a key. */
let asksWithoutKey = 0;

const show = (id: string, name: string) => ({ id, name, settings: { ...DEFAULT_SHOW_SETTINGS } });

beforeAll(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'tstv-profiles-'));
  let next = 1;
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      // As on the real website, the list of shows needs no key.
      const open = req.method === 'GET' && url.pathname === '/api/app/profiles';
      if (req.headers.authorization !== `Bearer ${KEY}` && url.pathname.startsWith('/api/') && !open) return json(401, { error: 'Bad key' });
      if (url.pathname === '/api/app/profiles' && !req.headers.authorization) asksWithoutKey++;
      if (url.pathname === '/api/app/episode') {
        return json(200, { episode: { id: 'ep1', title: 'Episode', airDate: '', airTime: '' }, show: show(keyShow, keyShow === 'show1' ? 'PrimeTime' : 'Sports') });
      }
      if (url.pathname === '/api/app/profiles') {
        return json(200, { storage: { kind: 'box', ready: true }, drive: { connected: true, email: 'rg@example.com' }, profiles: [{ ...show('show1', 'PrimeTime'), files: profiles.show1 }, { ...show('show2', 'Sports'), files: profiles.show2 }] });
      }
      if (url.pathname === '/api/app/graphics') return json(200, { graphics: episodeGraphics, deletedAt: null });
      if (url.pathname === '/api/app/storage-token') return json(200, { kind: 'box', token: 'box-token', expiresAt: Date.now() + 3_600_000 });
      if (url.pathname === '/api/app/drive-token') return json(200, { token: 'drive-token', expiresAt: Date.now() + 3_600_000 });
      const m = /^\/api\/app\/profiles\/([^/]+)\/(uploads|files)(?:\/(.+))?$/.exec(url.pathname);
      // A key that can only upload into the show's Permanent folder.
      if (m && m[2] === 'uploads') return json(200, { upload: { token: 'up-key', folderId: `permanent-${m[1]}`, uploadUrl: `${site}/box-upload` } });
      if (m && m[2] === 'files' && req.method === 'POST') {
        const { slot, driveFileId } = JSON.parse(body.toString());
        const file = box.get(driveFileId);
        if (!file || file.folder !== `permanent-${m[1]}`) return json(400, { error: 'Not in the Permanent folder' });
        profiles[m[1]][slot] = { driveFileId, fileName: file.name, size: file.bytes.length, md5: null, current: true, storage: 'box' };
        return json(200, { file: profiles[m[1]][slot] });
      }
      if (m && m[2] === 'files' && req.method === 'DELETE') {
        delete profiles[m[1]][decodeURIComponent(m[3])];
        return json(200, { ok: true });
      }
      // Box's upload: the file's name and folder, and the file, in one form.
      if (url.pathname === '/box-upload/files/content' && req.method === 'POST') {
        if (req.headers.authorization !== 'Bearer up-key') return json(401, {});
        const form = await new Response(body, { headers: { 'Content-Type': String(req.headers['content-type']) } }).formData();
        const attributes = JSON.parse(String(form.get('attributes'))) as { name: string; parent: { id: string } };
        const id = `box-${next++}`;
        box.set(id, { name: attributes.name, folder: attributes.parent.id, bytes: Buffer.from(await (form.get('file') as Blob).arrayBuffer()) });
        return json(201, { entries: [{ id }] });
      }
      // Box's download: a short-lived address elsewhere, which needs no sign-in.
      const content = /^\/box\/files\/(.+)\/content$/.exec(url.pathname);
      if (content) {
        if (req.headers.authorization !== 'Bearer box-token') return json(401, {});
        if (!box.has(decodeURIComponent(content[1]))) return json(404, {});
        res.writeHead(302, { Location: `${site}/boxcloud/${content[1]}` });
        return res.end();
      }
      const cloud = /^\/boxcloud\/(.+)$/.exec(url.pathname);
      if (cloud) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(box.get(decodeURIComponent(cloud[1]))!.bytes);
      }
      const file = /^\/drive\/v3\/files\/(.+)$/.exec(url.pathname);
      if (file && req.headers.authorization === 'Bearer drive-token') {
        const found = drive.get(decodeURIComponent(file[1]));
        if (!found) return json(404, {});
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(found.bytes);
      }
      json(404, {});
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  site = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 30_000);

afterAll(async () => {
  server?.close();
  await rm(folder, { recursive: true, force: true, maxRetries: 5 });
});

const waitFor = async (check: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** A laptop with RiGster, its own memory, and the RiGster key pasted (or none). */
async function laptop(name: string, key = KEY): Promise<Runtime> {
  const store = new Store(path.join(folder, name));
  await store.saveSettings({ ...(await store.settings()), siteUrl: site, key, simulatorAddress: '127.0.0.1:1' });
  const runtime = new Runtime({ store, pickFiles: async () => [], pickFile: async () => null, driveApi: `${site}/drive/v3`, boxApi: `${site}/box` });
  await runtime.start();
  return runtime;
}

const idle = (r: Runtime) => r.state().profileSync.checked && !r.state().profileSync.working;

describe('a newly installed RiGster, with no RiGster key yet (RG, Nov 9, 2026)', () => {
  it('lists every show, and gets a show’s files only once a key is pasted', async () => {
    profiles.show1['greenScreen'] = { driveFileId: 'box-early', fileName: 'Early.png', size: 5, md5: null, current: true, storage: 'box' };
    box.set('box-early', { name: 'Early.png', folder: 'permanent-show1', bytes: Buffer.from('early') });
    const fresh = await laptop('laptop-fresh', '');
    await waitFor(() => fresh.state().profiles.length === 2);
    expect(asksWithoutKey).toBeGreaterThan(0);
    expect(fresh.state().profiles.map((p) => p.name)).toEqual(['PrimeTime', 'Sports']);
    // Picking a show: its files wait for a key.
    await fresh.act({ kind: 'setProfile', showId: 'show1' });
    await waitFor(() => fresh.state().profileSync.error !== null);
    expect(fresh.state().profileSync.error).toContain('Paste a RiGster key');
    expect(fresh.state().greenScreen).toBeNull();
    // With the key, they come down.
    await fresh.act({ kind: 'connect', siteUrl: site, key: KEY });
    await waitFor(() => fresh.state().greenScreen !== null);
    expect(fresh.state().greenScreen?.file).toMatch(/Early\.png$/);
    fresh.close();
    delete profiles.show1['greenScreen'];
    box.delete('box-early');
  });
});

describe('show profiles shared through UT’s Box', () => {
  let a: Runtime;
  let b: Runtime;

  it('picks the RiGster key’s show’s profile on a new laptop, and lists every show', async () => {
    a = await laptop('laptop-a');
    await waitFor(() => idle(a));
    expect(a.state().profile).toEqual({ id: 'show1', name: 'PrimeTime' });
    expect(a.state().profiles.map((p) => p.name)).toEqual(['PrimeTime', 'Sports']);
    expect(a.state().profileMismatch).toBe(false);
    // RiGster opens on the Select A Show Profile page every time, until a show is picked there.
    expect(a.state().profilePicked).toBe(false);
    await a.act({ kind: 'setProfile', showId: 'show1' });
    expect(a.state().profilePicked).toBe(true);
    expect(a.state().profile?.id).toBe('show1');
  });

  it('sends a green screen dropped on one laptop to Box, and the other laptop gets it', async () => {
    const background = path.join(folder, 'Studio background.png');
    await writeFile(background, 'pretend picture');
    await a.act({ kind: 'setGreenScreen', path: background });
    await waitFor(() => profiles.show1.greenScreen !== undefined && idle(a));
    expect(profiles.show1.greenScreen.fileName).toBe('Studio background.png');
    expect(box.get(profiles.show1.greenScreen.driveFileId)?.bytes.toString()).toBe('pretend picture');

    b = await laptop('laptop-b');
    await waitFor(() => b.state().greenScreen !== null && idle(b));
    expect(b.state().greenScreen?.file).toMatch(/Studio background\.png$/);
    const copy = (await import('node:fs')).readdirSync(path.join(folder, 'laptop-b', 'profiles', 'show1'));
    expect(await readFile(path.join(folder, 'laptop-b', 'profiles', 'show1', copy[0]), 'utf8')).toBe('pretend picture');
  });

  it('takes a file removed on one laptop off the other too', async () => {
    await a.act({ kind: 'clearGreenScreen' });
    await waitFor(() => profiles.show1.greenScreen === undefined);
    await (b as unknown as { refreshProfiles(): Promise<void> }).refreshProfiles();
    expect(b.state().greenScreen).toBeNull();
  });

  it('gets a file still in the old Google Drive, and moves it to Box (Dec 1, 2026)', async () => {
    drive.set('drive-old', { name: 'Old Music.mp3', bytes: Buffer.from('old music') });
    profiles.show1.music = { driveFileId: 'drive-old', fileName: 'Old Music.mp3', size: 9, md5: null, current: false, storage: 'drive' };
    await (b as unknown as { refreshProfiles(): Promise<void> }).refreshProfiles();
    await waitFor(() => idle(b));
    await (b as unknown as { syncProfile(): Promise<void> }).syncProfile();
    expect(profiles.show1.music.storage).toBe('box');
    expect(box.get(profiles.show1.music.driveFileId)?.bytes.toString()).toBe('old music');
    expect(b.state().profileSync.error).toBeNull();
    delete profiles.show1.music;
    await (b as unknown as { refreshProfiles(): Promise<void> }).refreshProfiles();
  });

  it('says when a file can’t go up because its drive isn’t plugged in, and sends it once it is', async () => {
    // Sports' music is on a USB drive that isn't plugged in.
    const unplugged = path.join(folder, 'USB DRIVE', 'Sports Music.mp3');
    await new Store(path.join(folder, 'laptop-b')).saveMusicTrack('show2', { path: unplugged, seconds: 30, thumbnail: null });
    await b.act({ kind: 'setProfile', showId: 'show2' });
    await waitFor(() => b.state().profileSync.waiting === 1 && idle(b));
    // On Windows a missing file is named by its drive letter; on a Mac, outside /Volumes, by its folder.
    const place = process.platform === 'win32' ? `drive ${folder[0].toUpperCase()}:` : path.join(folder, 'USB DRIVE');
    expect(b.state().profileSync.waitingOn).toEqual([place]);
    expect(profiles.show2.music).toBeUndefined();
    // Plugged in: it goes up.
    await (await import('node:fs/promises')).mkdir(path.dirname(unplugged), { recursive: true });
    await writeFile(unplugged, 'pretend music');
    await (b as unknown as { syncProfile(): Promise<void> }).syncProfile();
    expect(profiles.show2.music?.fileName).toBe('Sports Music.mp3');
    expect(b.state().profileSync.waiting).toBe(0);
    await b.act({ kind: 'setProfile', showId: 'show1' });
  });

  it('won’t follow a RiGster key for another show’s episode, and says so', async () => {
    keyShow = 'show2';
    await a.act({ kind: 'connect', siteUrl: site, key: KEY });
    expect(a.state().profileMismatch).toBe(true);
    expect(a.state().episode).toBeNull();
    // Picking that show's profile follows it again.
    await a.act({ kind: 'setProfile', showId: 'show2' });
    expect(a.state().profileMismatch).toBe(false);
    expect(a.state().profile?.name).toBe('Sports');
    expect(a.state().episode?.title).toBe('Episode');
    a.close();
    b.close();
  });
});

describe('graphics attached to the rundown on the website (RG, Nov 17, 2026)', () => {
  it('come down onto their cues, by graphic, and come off when taken off on the website', async () => {
    // The key's episode is PrimeTime's, the show this laptop opens on.
    keyShow = 'show1';
    const r = await laptop('laptop-graphics');
    // Whatever the first sync after connecting is doing finishes first.
    await waitFor(() => !(r as unknown as { syncingGraphics: boolean }).syncingGraphics);
    const files = () => (r as unknown as { files: Record<string, { path: string; driveFileId?: string }> }).files;
    const sync = () => (r as unknown as { syncEpisodeGraphics: () => Promise<void> }).syncEpisodeGraphics();
    // A file from a USB drive is already on another cue.
    files()['usb-cue'] = { path: path.join(folder, 'A2_VO_Usb.mov') };
    box.set('box-l3', { name: 'A1_L3_Score.mov', folder: 'episode', bytes: Buffer.from('lower third') });
    episodeGraphics = [{ elementId: 'el-l3', driveFileId: 'box-l3', fileName: 'A1_L3_Score.mov', size: 11, md5: null, uploadedBy: null, uploadedAt: 1, storage: 'box' }];
    await sync();
    expect(files()['el-l3']?.driveFileId).toBe('box-l3');
    expect(await readFile(files()['el-l3'].path, 'utf8')).toBe('lower third');
    // Replaced on the website: the new file takes its place. One still in the old Google Drive comes from there.
    drive.set('drive-l3b', { name: 'A1_L3_Score v2.mov', bytes: Buffer.from('lower third 2') });
    episodeGraphics = [{ elementId: 'el-l3', driveFileId: 'drive-l3b', fileName: 'A1_L3_Score v2.mov', size: 13, md5: null, uploadedBy: null, uploadedAt: 2, storage: 'drive' }];
    await sync();
    expect(path.basename(files()['el-l3'].path)).toBe('drive-l3b-A1_L3_Score v2.mov');
    expect(await readFile(files()['el-l3'].path, 'utf8')).toBe('lower third 2');
    // Taken off on the website: off its cue. The USB file stays.
    episodeGraphics = [];
    await sync();
    expect(files()['el-l3']).toBeUndefined();
    expect(files()['usb-cue']).toBeDefined();
    expect(r.state().log.some((l) => l.text === 'A1_L3_Score.mov came from the rundown')).toBe(true);
    await r.close();
  });
});
