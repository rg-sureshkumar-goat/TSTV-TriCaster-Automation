import { describe, expect, it } from 'vitest';
import { boxToken, checkBox, forgetBoxToken } from '../box.ts';

const env = { BOX_CLIENT_ID: 'cid', BOX_CLIENT_SECRET: 'shh', BOX_ENTERPRISE_ID: '134853', BOX_FOLDER_ID: '443147531730' };

/** A pretend Box: answers by address, and remembers what it was asked. */
function pretendBox(fail?: string) {
  const asked: { url: string; method: string; body: string }[] = [];
  const fetchFn = (async (url: string, init: RequestInit = {}) => {
    const body = init.body instanceof URLSearchParams ? init.body.toString() : typeof init.body === 'string' ? init.body : '';
    asked.push({ url, method: init.method ?? 'GET', body });
    if (fail && url.includes(fail)) return Response.json({ code: 'access_denied_insufficient_permissions', message: 'Access denied' }, { status: 403 });
    if (url.endsWith('/oauth2/token')) {
      return body.includes('client_credentials') ? Response.json({ access_token: 'app-token', expires_in: 3600 }) : Response.json({ access_token: 'limited', expires_in: 3600 });
    }
    if (url.includes('/users/me')) return Response.json({ login: 'AutomationUser_1@boxdevedition.com', name: 'TSTV Rundowns' });
    if (url.includes('/folders/443147531730')) return Response.json({ name: 'TSTV Rundowns', owned_by: { login: 'rg@utexas.edu' } });
    if (url.endsWith('/folders?fields=id')) return Response.json({ id: 'test-folder' }, { status: 201 });
    if (url.includes('/files/content')) return Response.json({ entries: [{ id: 'test-file' }] }, { status: 201 });
    if (url.includes('/files/test-file')) return Response.json({ expiring_embed_link: { url: 'https://app.box.com/preview/expiring_embed/x' } });
    if (url.includes('/folders/test-folder?recursive=true')) return new Response(null, { status: 204 });
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchFn, asked };
}

describe('UT’s Box, for the show graphics (RG, Dec 1, 2026)', () => {
  it('signs in as the app’s service account with the client credentials, and keeps the sign-in', async () => {
    forgetBoxToken();
    const { fetchFn, asked } = pretendBox();
    expect(await boxToken(env, fetchFn)).toBe('app-token');
    expect(await boxToken(env, fetchFn)).toBe('app-token');
    expect(asked).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(asked[0].body))).toEqual({ grant_type: 'client_credentials', client_id: 'cid', client_secret: 'shh', box_subject_type: 'enterprise', box_subject_id: '134853' });
  });

  it('checks every step against Box, and deletes what it made', async () => {
    const { fetchFn, asked } = pretendBox();
    const steps = await checkBox(env, fetchFn);
    expect(steps.map((s) => [s.ok, s.step])).toEqual([
      [true, 'The app signs in to UT’s Box'],
      [true, 'It can see the TSTV Rundowns folder'],
      [true, 'It can make folders and files in it'],
      [true, 'It can make a limited key for browser uploads'],
      [true, 'Box’s own player can preview files'],
      [true, 'It can delete what it made'],
    ]);
    expect(steps[0].detail).toContain('AutomationUser_1@boxdevedition.com');
    const exchange = asked.find((a) => a.body.includes('token-exchange'))!;
    expect(new URLSearchParams(exchange.body).get('resource')).toBe('https://api.box.com/2.0/folders/test-folder');
    expect(asked.at(-1)).toMatchObject({ method: 'DELETE', url: 'https://api.box.com/2.0/folders/test-folder?recursive=true' });
  });

  it('stops at the step Box refuses, saying what Box said', async () => {
    const { fetchFn } = pretendBox('/folders/443147531730');
    const steps = await checkBox(env, fetchFn);
    expect(steps.map((s) => s.ok)).toEqual([true, false]);
    expect(steps[1].detail).toContain('403');
  });

  it('says plainly when it isn’t set up', async () => {
    forgetBoxToken();
    await expect(boxToken({ BOX_FOLDER_ID: '1' })).rejects.toThrow('isn’t set up');
  });
});
