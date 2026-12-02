// The graphics attached to a rundown (RG, Nov 17, 2026). Each item in a section's Graphics column has a
// Choose Graphic button: the browser sends the file straight to UT's Box (Google Drive until Dec 1, 2026),
// into the episode's folder (see storage.ts), and the website remembers which file goes with which item.
// RiGster, with the episode's RiGster key, gets the list and downloads each file onto its cue. The episode's
// folder is deleted two weeks after its air date (deleteAiredGraphics, run every morning).
//
// Files still in Google Drive (attached before the move to Box, until they're moved) still preview and
// delete from there.
import type { Hono } from 'hono';
import { graphicsDeleteDate, isAttachable, isFormatChecked, type AttachedGraphic } from '@tstv/shared';
import { CONVERSION_TIMEOUT_MS, convertGraphic } from './conversions.ts';
import { deleteForever } from './drive.ts';
import { openDrive } from './drive-layout.ts';
import { deleteFile, deleteFolder, episodeFolder, fileContents, fileInfo, openStore, playerUrl, StorageError, storeIdentity, uploadTarget } from './storage.ts';
import type { Env, User } from './env.ts';

type App = Hono<{ Bindings: Env; Variables: { user: User } }>;
type VisibleEpisode = (env: Env, user: User, id: string) => Promise<Record<string, unknown> | null>;

/** What kind of file it is, from its name, so the browser knows how to play it. */
export function mediaType(fileName: string): string {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  const types: Record<string, string> = { mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', tif: 'image/tiff', tiff: 'image/tiff', gif: 'image/gif' };
  return types[ext] ?? 'application/octet-stream';
}

const NO_STORAGE = 'UT’s Box isn’t set up on the website yet.';
const STORAGE_DOWN = 'UT’s Box didn’t answer.';
const problem = (e: unknown) => (e instanceof StorageError ? e.message : STORAGE_DOWN);

function graphicJson(r: Record<string, unknown>, box: string | null): AttachedGraphic {
  // A conversion that never reported back counts as failed, so the graphic doesn't say Converting forever.
  const started = r.conversion_started as number | null;
  const stuck = started !== null && started !== undefined && Date.now() - started > CONVERSION_TIMEOUT_MS;
  return {
    converting: started !== null && started !== undefined && !stuck,
    fixes: r.fixes ? (JSON.parse(String(r.fixes)) as string[]) : null,
    convertError: stuck ? 'The converter didn’t finish. Replace the file to try again.' : ((r.convert_error as string | null) ?? null),
    elementId: String(r.element_id),
    driveFileId: String(r.drive_file_id),
    fileName: String(r.file_name),
    size: Number(r.size),
    md5: (r.md5 as string | null) ?? null,
    uploadedBy: (r.uploaded_by_name as string | null) ?? null,
    uploadedAt: Number(r.uploaded_at),
    storage: box !== null && r.email === box ? 'box' : 'drive',
  };
}

async function attached(env: Env, episodeId: string): Promise<AttachedGraphic[]> {
  const { results } = await env.DB.prepare(
    `SELECT g.*, u.name AS uploaded_by_name,
       (SELECT j.created_at FROM graphic_conversions j WHERE j.episode_id = g.episode_id AND j.element_id = g.element_id AND j.drive_file_id = g.drive_file_id) AS conversion_started
     FROM episode_graphics g LEFT JOIN users u ON u.id = g.uploaded_by WHERE g.episode_id = ? ORDER BY g.uploaded_at`,
  )
    .bind(episodeId)
    .all<Record<string, unknown>>();
  const box = storeIdentity(env);
  return results.map((r) => graphicJson(r, box));
}

/**
 * Whether an id looks like a rundown item's. The rundown itself lives in the episode's room, not the
 * database, so the browser says which type the item is when it starts sending (music and permanent
 * graphics are refused); only the signed-in crew can send anything.
 */
const validElementId = (id: string) => /^[A-Za-z0-9_-]{1,80}$/.test(id);

export function registerGraphicsRoutes(app: App, visibleEpisode: VisibleEpisode): void {
  /** The files attached to an episode's rundown, and when its folder is deleted. */
  app.get('/episodes/:id/graphics', async (c) => {
    const episode = await visibleEpisode(c.env, c.get('user'), c.req.param('id'));
    if (!episode) return c.json({ error: 'Episode not found.' }, 404);
    const folder = await c.env.DB.prepare('SELECT folder_id FROM episode_drive_folders WHERE episode_id = ? AND email = ?')
      .bind(episode.id, storeIdentity(c.env))
      .first<{ folder_id: string }>();
    return c.json({
      storageReady: Boolean(c.env.BOX_CLIENT_ID && c.env.BOX_CLIENT_SECRET),
      deleteOn: graphicsDeleteDate(episode.air_date as string | null),
      deletedAt: (episode.graphics_deleted_at as number | null) ?? null,
      // The folder is in RG's UT Box, so only admins get its link.
      folderUrl: c.get('user').isAdmin && folder ? `https://utexas.app.box.com/folder/${folder.folder_id}` : null,
      graphics: await attached(c.env, String(episode.id)),
    });
  });

  /**
   * Starts sending a file for one of the rundown's graphics: the browser gets a key that can only upload into
   * the episode's folder in Box, for an hour, and sends the file straight there.
   */
  app.post('/episodes/:id/graphics/:elementId/uploads', async (c) => {
    const episode = await visibleEpisode(c.env, c.get('user'), c.req.param('id'));
    if (!episode) return c.json({ error: 'Episode not found.' }, 404);
    if (episode.status === 'archived') return c.json({ error: 'This episode is archived, so its graphics can’t change.' }, 403);
    if (episode.graphics_deleted_at) return c.json({ error: 'This episode’s graphics were deleted two weeks after it aired.' }, 403);
    const elementId = c.req.param('elementId');
    const body = await c.req.json<{ fileName?: string; size?: number; type?: string; elementType?: string }>().catch(() => ({}) as Record<string, never>);
    if (!isAttachable(String(body.elementType ?? ''))) return c.json({ error: 'Music and permanent graphics don’t take a file here.' }, 400);
    if (!validElementId(elementId)) return c.json({ error: 'That graphic isn’t in the rundown.' }, 400);
    const fileName = String(body.fileName ?? '').replace(/[\\/]/g, '_').slice(0, 200);
    const size = Number(body.size);
    if (!fileName || !Number.isFinite(size) || size <= 0) return c.json({ error: 'The file’s name or size is missing.' }, 400);
    try {
      const store = await openStore(c.env);
      if (!store) return c.json({ error: NO_STORAGE }, 409);
      const folder = await episodeFolder(c.env, store, String(episode.id));
      return c.json({ upload: await uploadTarget(store, folder) });
    } catch (e) {
      return c.json({ error: problem(e) }, 502);
    }
  });

  /** Attaches a file the browser sent to the graphic, in place of the one before (deleted for good, to save space). */
  app.post('/episodes/:id/graphics/:elementId', async (c) => {
    const user = c.get('user');
    const episode = await visibleEpisode(c.env, user, c.req.param('id'));
    if (!episode) return c.json({ error: 'Episode not found.' }, 404);
    if (episode.status === 'archived') return c.json({ error: 'This episode is archived, so its graphics can’t change.' }, 403);
    const elementId = c.req.param('elementId');
    if (!validElementId(elementId)) return c.json({ error: 'That graphic isn’t in the rundown.' }, 400);
    // The browser says the graphic's type and, for an L3, OTSL or OTSR, what's wrong with the file's format.
    const body = await c.req.json<{ driveFileId?: string; elementType?: string; formatProblems?: string[] }>().catch(() => ({}) as Record<string, never>);
    try {
      const store = await openStore(c.env);
      if (!store) return c.json({ error: NO_STORAGE }, 409);
      const folder = await episodeFolder(c.env, store, String(episode.id));
      const file = await fileInfo(store, String(body.driveFileId ?? ''));
      if (!file || file.trashed || file.parent !== folder) return c.json({ error: 'That file isn’t in the episode’s folder in Box.' }, 400);
      const before = await c.env.DB.prepare('SELECT drive_file_id, email FROM episode_graphics WHERE episode_id = ? AND element_id = ?')
        .bind(episode.id, elementId)
        .first<{ drive_file_id: string; email: string }>();
      await c.env.DB.prepare(
        'INSERT OR REPLACE INTO episode_graphics (episode_id, element_id, email, drive_file_id, file_name, size, md5, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
        .bind(episode.id, elementId, store.identity, file.id, file.name, file.size, file.hash, user.id, Date.now())
        .run();
      await c.env.DB.prepare('DELETE FROM graphic_conversions WHERE episode_id = ? AND element_id = ?').bind(episode.id, elementId).run();
      if (before && before.drive_file_id !== file.id) await removeStored(c.env, before).catch(() => undefined);
      // An L3, OTSL or OTSR not in the right format is converted on GitHub's machines (RG, Nov 17, 2026).
      const problems = Array.isArray(body.formatProblems) ? body.formatProblems : [];
      if (isFormatChecked(String(body.elementType ?? '')) && problems.length) await convertGraphic(c.env, String(episode.id), elementId, file.id);
      return c.json({ graphics: await attached(c.env, String(episode.id)) });
    } catch (e) {
      return c.json({ error: problem(e) }, 502);
    }
  });

  /**
   * The graphic's file, streamed from Box for its preview window (RG, Nov 17, 2026). Seeking works: the
   * browser's Range header goes to Box, and the part asked for comes back. Anyone who can see the episode
   * can preview it, though the file is in RG's Box.
   */
  app.get('/episodes/:id/graphics/:elementId/media', async (c) => {
    const episode = await visibleEpisode(c.env, c.get('user'), c.req.param('id'));
    if (!episode) return c.json({ error: 'Episode not found.' }, 404);
    const row = await c.env.DB.prepare('SELECT drive_file_id, file_name, email FROM episode_graphics WHERE episode_id = ? AND element_id = ?')
      .bind(episode.id, c.req.param('elementId'))
      .first<{ drive_file_id: string; file_name: string; email: string }>();
    if (!row) return c.json({ error: 'That graphic has no file.' }, 404);
    const range = c.req.header('Range');
    let source: Response;
    try {
      if (row.email === storeIdentity(c.env)) {
        const store = await openStore(c.env);
        if (!store) return c.json({ error: NO_STORAGE }, 409);
        source = await fileContents(store, row.drive_file_id, range);
      } else {
        // Still in Google Drive, from before the move to Box.
        const open = await openDrive(c.env);
        if (!open || open.drive.email !== row.email) return c.json({ error: 'That file is in a Google Drive that’s no longer connected.' }, 409);
        source = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(row.drive_file_id)}?alt=media`, { headers: { Authorization: `Bearer ${open.token}`, ...(range ? { Range: range } : {}) } });
      }
    } catch (e) {
      return c.json({ error: problem(e) }, 502);
    }
    if (!source.ok && source.status !== 206) return c.json({ error: `The file’s storage answered ${source.status}.` }, 502);
    const headers = new Headers({ 'Content-Type': mediaType(row.file_name), 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=300' });
    for (const h of ['Content-Length', 'Content-Range']) {
      const v = source.headers.get(h);
      if (v) headers.set(h, v);
    }
    return new Response(source.body, { status: source.status, headers });
  });

  /**
   * Box's own player for the graphic's file, for a browser that can't play it itself (Chrome and Apple ProRes;
   * RG, Nov 17, 2026): a link that works for a minute, so the file needn't be shared with anyone. A file still
   * in Google Drive gets Drive's player, as before the move.
   */
  app.post('/episodes/:id/graphics/:elementId/player', async (c) => {
    const episode = await visibleEpisode(c.env, c.get('user'), c.req.param('id'));
    if (!episode) return c.json({ error: 'Episode not found.' }, 404);
    const row = await c.env.DB.prepare('SELECT drive_file_id, email FROM episode_graphics WHERE episode_id = ? AND element_id = ?')
      .bind(episode.id, c.req.param('elementId'))
      .first<{ drive_file_id: string; email: string }>();
    if (!row) return c.json({ error: 'That graphic has no file.' }, 404);
    if (row.email !== storeIdentity(c.env)) return c.json({ playerUrl: `https://drive.google.com/file/d/${encodeURIComponent(row.drive_file_id)}/preview`, player: 'drive' });
    try {
      const store = await openStore(c.env);
      if (!store) return c.json({ error: NO_STORAGE }, 409);
      return c.json({ playerUrl: await playerUrl(store, row.drive_file_id), player: 'box' });
    } catch (e) {
      return c.json({ error: problem(e) }, 502);
    }
  });

  /** Takes the file off the graphic (deleted for good, to save space). */
  app.delete('/episodes/:id/graphics/:elementId', async (c) => {
    const episode = await visibleEpisode(c.env, c.get('user'), c.req.param('id'));
    if (!episode) return c.json({ error: 'Episode not found.' }, 404);
    if (episode.status === 'archived') return c.json({ error: 'This episode is archived, so its graphics can’t change.' }, 403);
    const elementId = c.req.param('elementId');
    const before = await c.env.DB.prepare('SELECT drive_file_id, email FROM episode_graphics WHERE episode_id = ? AND element_id = ?')
      .bind(episode.id, elementId)
      .first<{ drive_file_id: string; email: string }>();
    await c.env.DB.prepare('DELETE FROM episode_graphics WHERE episode_id = ? AND element_id = ?').bind(episode.id, elementId).run();
    await c.env.DB.prepare('DELETE FROM graphic_conversions WHERE episode_id = ? AND element_id = ?').bind(episode.id, elementId).run();
    if (before) await removeStored(c.env, before).catch(() => undefined);
    return c.json({ graphics: await attached(c.env, String(episode.id)) });
  });
}

/** Deletes a file that was on a graphic, from Box, or from Google Drive if it's still there. */
async function removeStored(env: Env, file: { drive_file_id: string; email: string }): Promise<void> {
  if (file.email === storeIdentity(env)) {
    const store = await openStore(env);
    if (store) await deleteFile(store, file.drive_file_id);
    return;
  }
  const open = await openDrive(env);
  if (open && open.drive.email === file.email) await deleteForever(open.token, file.drive_file_id);
}

/** For RiGster, with the episode's RiGster key: the files attached to its rundown, by graphic. */
export async function graphicsForRiGster(env: Env, episodeId: string): Promise<{ graphics: AttachedGraphic[]; deletedAt: number | null }> {
  const row = await env.DB.prepare('SELECT graphics_deleted_at FROM episodes WHERE id = ?').bind(episodeId).first<{ graphics_deleted_at: number | null }>();
  return { graphics: await attached(env, episodeId), deletedAt: row?.graphics_deleted_at ?? null };
}

/** Deletes an episode's graphics folder for good, and forgets its files (an admin deleting the episode, say). */
export async function deleteEpisodeGraphics(env: Env, episodeId: string): Promise<void> {
  const { results: folders } = await env.DB.prepare('SELECT folder_id, email FROM episode_drive_folders WHERE episode_id = ?').bind(episodeId).all<{ folder_id: string; email: string }>();
  for (const folder of folders) {
    if (folder.email === storeIdentity(env)) {
      const store = await openStore(env);
      if (store) await deleteFolder(store, folder.folder_id);
    } else {
      const open = await openDrive(env);
      if (open && open.drive.email === folder.email) await deleteForever(open.token, folder.folder_id);
    }
  }
  await env.DB.prepare('DELETE FROM episode_graphics WHERE episode_id = ?').bind(episodeId).run();
  await env.DB.prepare('DELETE FROM graphic_conversions WHERE episode_id = ?').bind(episodeId).run();
  await env.DB.prepare('DELETE FROM episode_drive_folders WHERE episode_id = ?').bind(episodeId).run();
}

/**
 * Every morning: the graphics folders of episodes whose air date was two weeks ago or more are deleted for
 * good (RG, Nov 17, 2026), and each episode notes when. today is a YYYY-MM-DD date.
 */
export async function deleteAiredGraphics(env: Env, today: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    `SELECT e.id, e.air_date FROM episodes e
     WHERE e.air_date IS NOT NULL AND e.graphics_deleted_at IS NULL
       AND (EXISTS (SELECT 1 FROM episode_drive_folders f WHERE f.episode_id = e.id) OR EXISTS (SELECT 1 FROM episode_graphics g WHERE g.episode_id = e.id))`,
  ).all<{ id: string; air_date: string }>();
  const deleted: string[] = [];
  for (const e of results) {
    const on = graphicsDeleteDate(e.air_date);
    if (!on || on > today) continue;
    try {
      await deleteEpisodeGraphics(env, e.id);
      await env.DB.prepare('UPDATE episodes SET graphics_deleted_at = ? WHERE id = ?').bind(Date.now(), e.id).run();
      deleted.push(e.id);
    } catch (err) {
      // Box (or the Drive) didn't answer: it's tried again tomorrow.
      console.error(`Couldn't delete the graphics of episode ${e.id}:`, err);
    }
  }
  return deleted;
}
