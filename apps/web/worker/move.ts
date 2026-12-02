// Moving the show graphics from the Google Drive to UT's Box (RG, Dec 2, 2026). An admin presses Move to Box
// on the Usage page; the website starts the repository's move-to-box workflow on GitHub's machines, which
// asks the website for one file at a time (with an hour's access to the Drive and to Box, and the Box
// folder it goes in: the same layout as in the Drive), copies it across, and reports its id in Box. The
// website then points the show profile or rundown graphic at the Box copy. The Drive's original is left
// where it is, as a backup. Files already in Box, and graphics being converted, are skipped; pressing the
// button again carries on with whatever is left. See tools/converter/src/move.ts.
import type { Hono } from 'hono';
import { runWorkflow } from './conversions.ts';
import { driveLink, openDrive } from './drive-layout.ts';
import { deleteFile, episodeFolder, fileInfo, openStore, permanentFolder, StorageError } from './storage.ts';
import type { Env, User } from './env.ts';

type App = Hono<{ Bindings: Env; Variables: { user: User } }>;

export const MOVE_WORKFLOW = 'move-to-box.yml';

/** A file still in the Drive. key: "profile:<show>:<slot>" or "graphic:<episode>:<element>". */
interface Waiting {
  key: string;
  driveFileId: string;
  fileName: string;
  size: number;
}

async function waiting(env: Env, email: string): Promise<Waiting[]> {
  const { results: profiles } = await env.DB.prepare('SELECT show_id, slot, drive_file_id, file_name, size FROM show_profile_files WHERE email = ? ORDER BY show_id, slot')
    .bind(email)
    .all<{ show_id: string; slot: string; drive_file_id: string; file_name: string; size: number }>();
  // Not an episode's whose folder was deleted (two weeks after it aired), or a graphic being converted.
  const { results: graphics } = await env.DB.prepare(
    `SELECT g.episode_id, g.element_id, g.drive_file_id, g.file_name, g.size FROM episode_graphics g JOIN episodes e ON e.id = g.episode_id
     WHERE g.email = ? AND e.graphics_deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM graphic_conversions j WHERE j.episode_id = g.episode_id AND j.element_id = g.element_id)
     ORDER BY g.episode_id, g.element_id`,
  )
    .bind(email)
    .all<{ episode_id: string; element_id: string; drive_file_id: string; file_name: string; size: number }>();
  return [
    ...profiles.map((p) => ({ key: `profile:${p.show_id}:${p.slot}`, driveFileId: p.drive_file_id, fileName: p.file_name, size: Number(p.size) })),
    ...graphics.map((g) => ({ key: `graphic:${g.episode_id}:${g.element_id}`, driveFileId: g.drive_file_id, fileName: g.file_name, size: Number(g.size) })),
  ];
}

/** What's still in the Drive, for the Usage page. */
export async function movesLeft(env: Env): Promise<{ files: number; bytes: number; drive: string | null }> {
  const drive = await driveLink(env);
  if (!drive) return { files: 0, bytes: 0, drive: null };
  const left = await waiting(env, drive.email);
  return { files: left.length, bytes: left.reduce((sum, f) => sum + f.size, 0), drive: drive.email };
}

/** Starts the move on GitHub's machines. Throws with a plain reason when it can't. */
export async function startMove(env: Env, fetchFn: typeof fetch = fetch): Promise<void> {
  await runWorkflow(env, MOVE_WORKFLOW, {}, fetchFn);
}

/** Splits a key into its kind and its two ids (a slot can have colons in it: "permanent:Intro"). */
function parseKey(key: string): { kind: 'profile' | 'graphic'; a: string; b: string } | null {
  const m = /^(profile|graphic):([^:]+):(.+)$/.exec(key);
  return m ? { kind: m[1] as 'profile' | 'graphic', a: m[2], b: m[3] } : null;
}

/** The routes the GitHub machine uses, behind the converter secret (checked in conversions.ts). */
export function registerMoveRoutes(app: App): void {
  /**
   * The next file to move (skipping any this run couldn't), with an hour's access to the Drive and to Box,
   * and the Box folder it goes in. {done: true} when there's nothing left.
   */
  app.post('/converter/move/next', async (c) => {
    const body = await c.req.json<{ skip?: string[] }>().catch(() => ({}) as Record<string, never>);
    const skip = new Set(Array.isArray(body.skip) ? body.skip.map(String) : []);
    try {
      const store = await openStore(c.env);
      if (!store) return c.json({ error: 'UT’s Box isn’t set up on the website.' }, 409);
      const open = await openDrive(c.env);
      if (!open) return c.json({ done: true, left: 0 });
      const left = (await waiting(c.env, open.drive.email)).filter((f) => !skip.has(f.key));
      const next = left[0];
      if (!next) return c.json({ done: true, left: 0 });
      const key = parseKey(next.key)!;
      const folderId = key.kind === 'profile' ? await permanentFolder(c.env, store, key.a) : await episodeFolder(c.env, store, key.a);
      return c.json({ done: false, left: left.length, ...next, folderId, driveToken: open.token, boxToken: store.token });
    } catch (e) {
      return c.json({ error: e instanceof StorageError ? e.message : e instanceof Error ? e.message : 'The Drive or Box didn’t answer.' }, 502);
    }
  });

  /** A file copied to Box: the show profile or graphic now uses the copy. */
  app.post('/converter/move/done', async (c) => {
    const body = await c.req.json<{ key?: string; driveFileId?: string; fileId?: string }>().catch(() => ({}) as Record<string, never>);
    const key = parseKey(String(body.key ?? ''));
    if (!key || !body.driveFileId || !body.fileId) return c.json({ error: 'The file, its Drive id or its Box id is missing.' }, 400);
    try {
      const store = await openStore(c.env);
      if (!store) return c.json({ error: 'UT’s Box isn’t set up on the website.' }, 409);
      const folderId = key.kind === 'profile' ? await permanentFolder(c.env, store, key.a) : await episodeFolder(c.env, store, key.a);
      const file = await fileInfo(store, String(body.fileId));
      if (!file || file.trashed || file.parent !== folderId) return c.json({ error: 'The copy isn’t in the right folder in Box.' }, 400);
      // Only if the file wasn't changed on the website while it was being copied.
      const switched =
        key.kind === 'profile'
          ? await c.env.DB.prepare('UPDATE show_profile_files SET email = ?, drive_file_id = ?, size = ?, md5 = ? WHERE show_id = ? AND slot = ? AND drive_file_id = ? AND email != ?')
              .bind(store.identity, file.id, file.size, file.hash, key.a, key.b, body.driveFileId, store.identity)
              .run()
          : await c.env.DB.prepare('UPDATE episode_graphics SET email = ?, drive_file_id = ?, size = ?, md5 = ?, shared = 0 WHERE episode_id = ? AND element_id = ? AND drive_file_id = ? AND email != ?')
              .bind(store.identity, file.id, file.size, file.hash, key.a, key.b, body.driveFileId, store.identity)
              .run();
      if (!switched.meta.changes) {
        await deleteFile(store, file.id).catch(() => undefined);
        return c.json({ ok: true, wanted: false });
      }
      return c.json({ ok: true, wanted: true });
    } catch (e) {
      return c.json({ error: e instanceof StorageError ? e.message : 'UT’s Box didn’t answer.' }, 502);
    }
  });
}
