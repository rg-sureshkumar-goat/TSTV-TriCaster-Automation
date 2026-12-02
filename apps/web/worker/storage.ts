// Where the show graphics are kept: UT Austin's Box (RG, Dec 1, 2026; Google Drive until then). The website
// signs in as the Box app's service account (see box.ts), which reaches only the TSTV Rundowns folder RG
// shared with it. Inside it, the website keeps the same tidy layout the Drive had:
//
//   TSTV Rundowns
//   └── <show>
//       ├── Permanent        the show profile: permanent graphics, green screen, transitions, tease music
//       └── <air date> <episode title>   the graphics attached to that episode's rundown
//
// The database's tables were made for the Drive (their "email" says which storage a row is in, and
// "drive_file_id" is the file's id there); Box's rows say "box:<UT's enterprise>" and hold Box's ids.
import { box, BoxError, boxSetUp, boxToken, limitedToken } from './box.ts';
import type { Env } from './env.ts';

export { BoxError as StorageError };

const UPLOAD = 'https://upload.box.com/api/2.0';
export const PERMANENT_FOLDER = 'Permanent';

export interface Store {
  /** Which storage rows in the database belong to: "box:<enterprise>". */
  identity: string;
  token: string;
  /** The TSTV Rundowns folder. */
  root: string;
}

export interface StoredFile {
  id: string;
  name: string;
  size: number;
  /** Box gives a SHA-1, kept where the Drive's MD5 was. */
  hash: string | null;
  parent: string | null;
  trashed: boolean;
}

export const storeIdentity = (env: Env) => `box:${env.BOX_ENTERPRISE_ID ?? ''}`;

/** Box, signed in, or null when it isn't set up on the website. */
export async function openStore(env: Env): Promise<Store | null> {
  if (!boxSetUp(env)) return null;
  return { identity: storeIdentity(env), token: await boxToken(env), root: env.BOX_FOLDER_ID! };
}

/** A folder called name inside parent, made if it isn't there. */
export async function makeFolder(store: Store, name: string, parent: string): Promise<string> {
  // Box doesn't allow slashes, and names must not end with a space or a dot.
  const clean = name.replace(/[\\/]/g, '-').trim().replace(/[. ]+$/, '') || 'Untitled';
  const made = await box<{ id: string }>(store.token, '/folders?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: clean, parent: { id: parent } }) });
  return made.id;
}

/** The show's folder, made the first time it's needed. */
export async function showFolder(env: Env, store: Store, show: { id: string; name: string }): Promise<string> {
  const known = await env.DB.prepare('SELECT folder_id FROM show_drive_folders WHERE show_id = ? AND email = ?').bind(show.id, store.identity).first<{ folder_id: string }>();
  if (known) return known.folder_id;
  const id = await makeFolder(store, show.name, store.root);
  await env.DB.prepare('INSERT OR REPLACE INTO show_drive_folders (show_id, email, folder_id) VALUES (?, ?, ?)').bind(show.id, store.identity, id).run();
  return id;
}

/** The show's Permanent folder, where its profile's files go. */
export async function permanentFolder(env: Env, store: Store, show: { id: string; name?: string } | string): Promise<string> {
  const showId = typeof show === 'string' ? show : show.id;
  const row = await env.DB.prepare('SELECT folder_id, permanent_folder_id FROM show_drive_folders WHERE show_id = ? AND email = ?')
    .bind(showId, store.identity)
    .first<{ folder_id: string; permanent_folder_id: string | null }>();
  if (row?.permanent_folder_id) return row.permanent_folder_id;
  const name = typeof show === 'string' || !show.name ? ((await env.DB.prepare('SELECT name FROM shows WHERE id = ?').bind(showId).first<{ name: string }>())?.name ?? showId) : show.name;
  const parent = row?.folder_id ?? (await showFolder(env, store, { id: showId, name }));
  const permanent = await makeFolder(store, PERMANENT_FOLDER, parent);
  await env.DB.prepare('UPDATE show_drive_folders SET permanent_folder_id = ? WHERE show_id = ? AND email = ?').bind(permanent, showId, store.identity).run();
  return permanent;
}

/** An episode's folder's name: its air date, then its title, so the folders sort by date. */
export function episodeFolderName(episode: { title: string; air_date?: string | null }): string {
  const title = String(episode.title).replace(/[\\/]/g, '-').trim() || 'Untitled episode';
  return episode.air_date ? `${episode.air_date} ${title}` : title;
}

/** The episode's folder, inside its show's folder, made the first time a graphic is attached. */
export async function episodeFolder(env: Env, store: Store, episodeId: string): Promise<string> {
  const known = await env.DB.prepare('SELECT folder_id FROM episode_drive_folders WHERE episode_id = ? AND email = ?').bind(episodeId, store.identity).first<{ folder_id: string }>();
  if (known) return known.folder_id;
  const episode = await env.DB.prepare('SELECT e.id, e.title, e.air_date, s.id AS show_id, s.name AS show_name FROM episodes e JOIN shows s ON s.id = e.show_id WHERE e.id = ?')
    .bind(episodeId)
    .first<{ id: string; title: string; air_date: string | null; show_id: string; show_name: string }>();
  if (!episode) throw new BoxError('That episode doesn’t exist any more.');
  const parent = await showFolder(env, store, { id: episode.show_id, name: episode.show_name });
  const id = await makeFolder(store, episodeFolderName(episode), parent);
  await env.DB.prepare('INSERT OR REPLACE INTO episode_drive_folders (episode_id, email, folder_id, created_at) VALUES (?, ?, ?, ?)').bind(episodeId, store.identity, id, Date.now()).run();
  return id;
}

/** A file's details, or null when it isn't there. */
export async function fileInfo(store: Store, id: string): Promise<StoredFile | null> {
  if (!/^\d{1,30}$/.test(id)) return null;
  try {
    const f = await box<{ id: string; name: string; size?: number; sha1?: string; parent?: { id: string } | null; item_status?: string }>(store.token, `/files/${id}?fields=id,name,size,sha1,parent,item_status`);
    return { id: f.id, name: f.name, size: Number(f.size ?? 0), hash: f.sha1 ?? null, parent: f.parent?.id ?? null, trashed: f.item_status !== undefined && f.item_status !== 'active' };
  } catch {
    return null;
  }
}

/** Deletes a file (to Box's trash, where it can be brought back for a while). Gone already is fine. */
export async function deleteFile(store: Store, id: string): Promise<void> {
  await box(store.token, `/files/${id}`, { method: 'DELETE' }).catch((e) => {
    if (!(e instanceof BoxError && /\b404\b/.test(e.message))) throw e;
  });
}

/** Deletes a folder with everything in it. Gone already is fine. */
export async function deleteFolder(store: Store, id: string): Promise<void> {
  await box(store.token, `/folders/${id}?recursive=true`, { method: 'DELETE' }).catch((e) => {
    if (!(e instanceof BoxError && /\b404\b/.test(e.message))) throw e;
  });
}

/**
 * What a browser (or RiGster) needs to send a file straight to Box, into one folder: a key that can only
 * upload into that folder, for an hour, and where to send it. See sendToBox in the website, and RiGster.
 */
export async function uploadTarget(store: Store, folderId: string): Promise<{ storage: 'box'; folderId: string; token: string; uploadUrl: string }> {
  const key = await limitedToken(store.token, ['item_upload'], { type: 'folders', id: folderId });
  return { storage: 'box', folderId, token: key.token, uploadUrl: UPLOAD };
}

/** The file's contents from Box, for a preview: the Range asked for, so seeking works. */
export async function fileContents(store: Store, id: string, range?: string): Promise<Response> {
  // Box answers with a short-lived download address, which is then fetched with the Range.
  const first = await fetch(`https://api.box.com/2.0/files/${id}/content`, { headers: { Authorization: `Bearer ${store.token}` }, redirect: 'manual' });
  const location = first.headers.get('Location');
  if (first.status >= 300 && first.status < 400 && location) return fetch(location, { headers: range ? { Range: range } : {} });
  return first;
}

/** Box's own player for a file, for a minute: for a browser that can't play it itself (Chrome and ProRes). */
export async function playerUrl(store: Store, id: string): Promise<string> {
  const f = await box<{ expiring_embed_link?: { url?: string } }>(store.token, `/files/${id}?fields=expiring_embed_link`);
  if (!f.expiring_embed_link?.url) throw new BoxError('Box gave no preview for this file.');
  return f.expiring_embed_link.url;
}
