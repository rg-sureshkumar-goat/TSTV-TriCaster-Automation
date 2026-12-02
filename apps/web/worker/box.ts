// UT Austin's Box, for the show graphics (RG, Dec 1, 2026). UT's Box admins authorized a Client Credentials
// Grant app, "TSTV Rundowns": the website signs in to Box as the app's own service account (no one signs in
// on the website), which can only reach the folder RG shared with it, TSTV Rundowns. Each sign-in lasts an
// hour; there's no refresh token, so the website simply asks again.
//
// Step 1 is a check, on the Usage page, that it all works against the real Box before anything depends on
// it: the sign-in, the folder, writing to it, the limited keys browsers would upload with, and Box's preview.

const TOKEN = 'https://api.box.com/oauth2/token';
const API = 'https://api.box.com/2.0';
const UPLOAD = 'https://upload.box.com/api/2.0';

export class BoxError extends Error {}

export interface BoxSettings {
  BOX_CLIENT_ID?: string;
  BOX_CLIENT_SECRET?: string;
  /** UT Austin's Box enterprise (not secret), in wrangler.jsonc. */
  BOX_ENTERPRISE_ID?: string;
  /** The TSTV Rundowns folder RG shared with the app's service account (not secret), in wrangler.jsonc. */
  BOX_FOLDER_ID?: string;
}

export const boxSetUp = (env: BoxSettings) => Boolean(env.BOX_CLIENT_ID && env.BOX_CLIENT_SECRET && env.BOX_ENTERPRISE_ID && env.BOX_FOLDER_ID);

/** An hour's sign-in to Box as the app's service account, kept for 50 minutes. */
let cached: { token: string; until: number; client: string } | null = null;

export async function boxToken(env: BoxSettings, fetchFn: typeof fetch = fetch): Promise<string> {
  if (!boxSetUp(env)) throw new BoxError('Box isn’t set up on the website yet (its Client ID and secret).');
  if (cached && cached.client === env.BOX_CLIENT_ID && cached.until > Date.now()) return cached.token;
  const response = await fetchFn(TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.BOX_CLIENT_ID!,
      client_secret: env.BOX_CLIENT_SECRET!,
      box_subject_type: 'enterprise',
      box_subject_id: env.BOX_ENTERPRISE_ID!,
    }),
  });
  const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!response.ok || !data.access_token) throw new BoxError(`Box didn’t sign the app in: ${data.error_description ?? data.error ?? response.status}.`);
  cached = { token: data.access_token, until: Date.now() + Math.min(50 * 60, (data.expires_in ?? 3600) - 300) * 1000, client: env.BOX_CLIENT_ID! };
  return data.access_token;
}

/** For tests: forget the cached sign-in. */
export function forgetBoxToken(): void {
  cached = null;
}

export async function box<T>(token: string, path: string, init: RequestInit = {}, fetchFn: typeof fetch = fetch): Promise<T> {
  const response = await fetchFn(path.startsWith('https://') ? path : `${API}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { code?: string; message?: string; context_info?: { conflicts?: { id: string } | { id: string }[] } };
    const conflict = data.context_info?.conflicts;
    // A folder of that name is already there: it's the one to use.
    if (response.status === 409 && conflict) return { id: Array.isArray(conflict) ? conflict[0]?.id : conflict.id } as T;
    throw new BoxError(`Box answered ${response.status}${data.code ? ` (${data.code})` : ''}${data.message ? `: ${data.message}` : ''}.`);
  }
  return (response.status === 204 ? {} : await response.json()) as T;
}

/**
 * A key limited to some actions on one item (a folder or a file), for a browser or RiGster to use without
 * the app's full sign-in (Box's "downscoped" tokens). scopes like item_upload, item_download, item_preview.
 */
export async function limitedToken(token: string, scopes: string[], item: { type: 'folders' | 'files'; id: string }, fetchFn: typeof fetch = fetch): Promise<{ token: string; until: number }> {
  const response = await fetchFn(TOKEN, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      subject_token: token,
      subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      scope: scopes.join(' '),
      resource: `${API}/${item.type}/${item.id}`,
    }),
  });
  const data = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!response.ok || !data.access_token) throw new BoxError(`Box didn’t make a limited key: ${data.error_description ?? data.error ?? response.status}.`);
  return { token: data.access_token, until: Date.now() + (data.expires_in ?? 3600) * 1000 };
}

export interface BoxCheck {
  step: string;
  ok: boolean;
  detail: string;
}

/**
 * The check on the Usage page: signs in, reads the TSTV Rundowns folder, makes a test folder with a small
 * file in it, asks for a limited upload key and Box's preview of the file, then deletes the test folder.
 * Stops at the first step that fails, saying what Box said.
 */
export async function checkBox(env: BoxSettings, fetchFn: typeof fetch = fetch): Promise<BoxCheck[]> {
  const steps: BoxCheck[] = [];
  const step = async (name: string, run: () => Promise<string>): Promise<boolean> => {
    try {
      steps.push({ step: name, ok: true, detail: await run() });
      return true;
    } catch (e) {
      steps.push({ step: name, ok: false, detail: e instanceof Error ? e.message : String(e) });
      return false;
    }
  };
  let token = '';
  if (!(await step('The app signs in to UT’s Box', async () => {
    forgetBoxToken();
    token = await boxToken(env, fetchFn);
    const me = await box<{ login?: string; name?: string }>(token, '/users/me?fields=login,name', {}, fetchFn);
    return `as its service account, ${me.name ?? 'TSTV Rundowns'} (${me.login ?? 'no login shown'})`;
  }))) return steps;
  if (!(await step('It can see the TSTV Rundowns folder', async () => {
    const folder = await box<{ name: string; owned_by?: { login?: string } }>(token, `/folders/${env.BOX_FOLDER_ID}?fields=name,owned_by`, {}, fetchFn);
    return `“${folder.name}”${folder.owned_by?.login ? `, owned by ${folder.owned_by.login}` : ''}`;
  }))) return steps;
  let testFolder = '';
  let testFile = '';
  if (!(await step('It can make folders and files in it', async () => {
    testFolder = (await box<{ id: string }>(token, '/folders?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: `Connection check ${new Date().toISOString().slice(0, 19).replace('T', ' ')}`, parent: { id: env.BOX_FOLDER_ID } }) }, fetchFn)).id;
    const form = new FormData();
    form.append('attributes', JSON.stringify({ name: 'check.txt', parent: { id: testFolder } }));
    form.append('file', new Blob(['TSTV Rundowns connection check']), 'check.txt');
    const uploaded = await box<{ entries: { id: string }[] }>(token, `${UPLOAD}/files/content?fields=id`, { method: 'POST', body: form }, fetchFn);
    testFile = uploaded.entries[0].id;
    return 'made a test folder, with a small file in it';
  }))) return steps;
  try {
    await step('It can make a limited key for browser uploads', async () => {
      await limitedToken(token, ['item_upload'], { type: 'folders', id: testFolder }, fetchFn);
      return 'an upload key limited to one folder';
    });
    await step('Box’s own player can preview files', async () => {
      const file = await box<{ expiring_embed_link?: { url?: string } }>(token, `/files/${testFile}?fields=expiring_embed_link`, {}, fetchFn);
      if (!file.expiring_embed_link?.url) throw new BoxError('Box gave no preview link for the test file.');
      return 'a preview link, for the website’s preview window';
    });
  } finally {
    await step('It can delete what it made', async () => {
      await box(token, `/folders/${testFolder}?recursive=true`, { method: 'DELETE' }, fetchFn);
      return 'the test folder is gone';
    });
  }
  return steps;
}
