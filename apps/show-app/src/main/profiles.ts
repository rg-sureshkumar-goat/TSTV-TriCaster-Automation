// Show profiles (Nov 2, 2026): each show's permanent graphics, green screen and tease music, kept online
// so every laptop with RiGster has them (RG: profiles are picked by hand, and shared online). Since Dec 1,
// 2026 they're in UT's Box (Google Drive before; files not moved yet still download from there). This talks
// to the website (with the RiGster key) and to Box: it lists the profiles, sends a file into a show's
// folder, and downloads a profile's files onto the laptop, where RiGster keeps a copy so shows run even if
// the internet drops.
import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { uploadToBox, type AttachedGraphic, type BoxUploadTarget, type ShowSettings } from '@tstv/shared';

/** Where a file is kept: UT's Box, or the Google Drive from before (Dec 1, 2026). */
export type Storage = 'box' | 'drive';

/**
 * A file in a show's profile, as the website lists it. current: in UT's Box (one still in the Google Drive
 * is sent to Box by a laptop that has it). The id is still called driveFileId, as on the website.
 */
export interface ProfileFile {
  driveFileId: string;
  fileName: string;
  size: number;
  md5: string | null;
  current: boolean;
  /** Missing from a website before the move to Box: then it's in the Google Drive. */
  storage?: Storage;
}

export interface Profile {
  id: string;
  name: string;
  /** The show's logo from the website, as a data: URL, or null. */
  logo?: string | null;
  settings: ShowSettings;
  /** By slot: "greenScreen", "music" or "permanent:<name>". */
  files: Record<string, ProfileFile>;
}

export interface ProfileList {
  /** Where profile files go now: UT's Box, once it's set up on the website (Dec 1, 2026). */
  storage?: { kind: 'box'; ready: boolean };
  drive: { connected: boolean; email: string | null };
  profiles: Profile[];
}

export class ProfileError extends Error {}

type Progress = (done: number, total: number) => void;

export class ProfileSync {
  private tokens: Partial<Record<Storage, { token: string; expiresAt: number }>> = {};
  private driveApi: string;
  private boxApi: string;

  constructor(
    private site: () => { siteUrl: string; key: string },
    /** Where downloaded files are kept on this laptop, a folder per show. */
    private folder: string,
    /** Box's and Google Drive's addresses (tests use pretend ones). */
    apis: { drive?: string; box?: string } = {},
  ) {
    this.driveApi = apis.drive ?? 'https://www.googleapis.com/drive/v3';
    this.boxApi = apis.box ?? 'https://api.box.com/2.0';
  }

  private async website<T>(route: string, init: RequestInit = {}, needsKey = true): Promise<T> {
    const { siteUrl, key } = this.site();
    if (!key && needsKey) throw new ProfileError('Paste a RiGster key to get this show’s files.');
    let response: Response;
    try {
      response = await fetch(`${siteUrl.replace(/\/+$/, '')}/api${route}`, {
        ...init,
        headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new ProfileError('Can’t reach the website. Check the internet connection.');
    }
    const data = (await response.json().catch(() => ({}))) as T & { error?: string };
    if (!response.ok) throw new ProfileError(data.error ?? `The website answered ${response.status}.`);
    return data;
  }

  /** The shows, which the website gives without a RiGster key (RG, Nov 9, 2026). */
  list(): Promise<ProfileList> {
    return this.website<ProfileList>('/app/profiles', {}, false);
  }

  /**
   * The files attached to the episode's rundown on the website (RG, Nov 17, 2026), by graphic, for the
   * episode of the RiGster key. deletedAt: when its folder was deleted, two weeks after it aired.
   */
  episodeGraphics(): Promise<{ graphics: AttachedGraphic[]; deletedAt: number | null }> {
    return this.website('/app/graphics');
  }

  /** An hour's access to the files in Box (or the old Google Drive), from the website. */
  private async access(storage: Storage): Promise<string> {
    const held = this.tokens[storage];
    if (held && held.expiresAt > Date.now() + 5 * 60_000) return held.token;
    const fresh = await this.website<{ token: string; expiresAt: number }>(storage === 'box' ? '/app/storage-token' : '/app/drive-token');
    this.tokens[storage] = fresh;
    return fresh.token;
  }

  /** Where a profile file (or, under "episodes/<id>", an episode's graphic) is kept on this laptop. */
  localPath(showId: string, file: Pick<ProfileFile, 'driveFileId' | 'fileName'>): string {
    return path.join(this.folder, showId, `${file.driveFileId}-${file.fileName.replace(/[\\/:*?"<>|]/g, '_')}`);
  }

  /** Downloads a profile file onto this laptop, unless it's already here. Returns where it is. */
  async download(showId: string, file: Pick<ProfileFile, 'driveFileId' | 'fileName' | 'size' | 'storage'>, progress: Progress = () => undefined): Promise<string> {
    const target = this.localPath(showId, file);
    const there = await stat(target).catch(() => null);
    if (there && there.size === file.size) return target;
    await mkdir(path.dirname(target), { recursive: true });
    const storage: Storage = file.storage ?? 'drive';
    const where = storage === 'box' ? 'UT’s Box' : 'Google Drive';
    const id = encodeURIComponent(file.driveFileId);
    // Box answers with a short-lived download address, which fetch follows.
    const response = await fetch(storage === 'box' ? `${this.boxApi}/files/${id}/content` : `${this.driveApi}/files/${id}?alt=media`, {
      headers: { Authorization: `Bearer ${await this.access(storage)}` },
    }).catch(() => null);
    if (!response?.ok || !response.body) throw new ProfileError(`Couldn’t download ${file.fileName} from ${where}${response ? ` (${response.status})` : ''}.`);
    // Written under another name first, so a half-downloaded file is never used.
    const partial = `${target}.part`;
    let done = 0;
    const count = new Transform({
      transform(chunk: Buffer, _encoding, next) {
        done += chunk.length;
        progress(done, file.size);
        next(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(response.body as never), count, createWriteStream(partial));
      if ((await stat(partial)).size !== file.size) throw new ProfileError(`${file.fileName} didn’t download completely.`);
      await rename(partial, target);
    } catch (e) {
      await rm(partial, { force: true });
      throw e instanceof ProfileError ? e : new ProfileError(`Couldn’t download ${file.fileName} from ${where}.`);
    }
    return target;
  }

  /**
   * Sends a file from this laptop into a show's profile, in place of the one before. Returns the profile
   * file, which this laptop already has (its copy is kept under the profile file's name).
   */
  async upload(showId: string, slot: string, file: string, progress: Progress = () => undefined): Promise<ProfileFile> {
    const size = (await stat(file)).size;
    const fileName = path.basename(file);
    const { upload } = await this.website<{ upload?: BoxUploadTarget }>(`/app/profiles/${encodeURIComponent(showId)}/uploads`, {
      method: 'POST',
      body: JSON.stringify({ slot, fileName, size, type: 'application/octet-stream' }),
    });
    if (!upload) throw new ProfileError('The website isn’t ready for UT’s Box yet.');
    const handle = await open(file).catch(() => null);
    if (!handle) throw new ProfileError(`Couldn’t read ${fileName} on this laptop.`);
    let id: string;
    try {
      const read = async (start: number, end: number) => {
        const bytes = new Uint8Array(end - start);
        await handle.read(bytes, 0, end - start, start);
        return bytes;
      };
      id = await uploadToBox(upload, { name: fileName, size, read }, progress);
    } catch (e) {
      throw new ProfileError(`Couldn’t send ${fileName} to UT’s Box: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      await handle.close();
    }
    const { file: saved } = await this.website<{ file: ProfileFile }>(`/app/profiles/${encodeURIComponent(showId)}/files`, {
      method: 'POST',
      body: JSON.stringify({ slot, driveFileId: id }),
    });
    return saved;
  }

  /** Takes a file out of a show's profile. */
  async remove(showId: string, slot: string): Promise<void> {
    await this.website(`/app/profiles/${encodeURIComponent(showId)}/files/${encodeURIComponent(slot)}`, { method: 'DELETE' });
  }
}
