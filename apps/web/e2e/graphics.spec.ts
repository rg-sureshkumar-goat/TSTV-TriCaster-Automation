// The graphics attached to a rundown (RG, Nov 17, 2026): Choose graphic, then the file's name with Replace and
// Delete beside it, and its preview window. Google Drive is made up here, so the test needs no real Drive.
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const opened: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(opened.splice(0).map((c) => c.close()));
});

async function signIn(browser: Browser, name: string): Promise<Page> {
  const context = await browser.newContext();
  opened.push(context);
  const page = await context.newPage();
  await page.goto('/');
  await page.getByRole('button', { name }).click();
  await expect(page.getByRole('link', { name: 'Shows', exact: true })).toBeVisible();
  return page;
}

// A 30-second test clip, in a format every browser here plays.
const CLIP = readFileSync(new URL('./fixtures/graphic.webm', import.meta.url));

test('a graphic’s file can be previewed, replaced and deleted from the rundown', async ({ browser }) => {
  const page = await signIn(browser, 'RG (TD)');
  const ids = await page.evaluate(async () => {
    const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const show = await post('/api/shows', { name: 'Graphics Show' });
    const episode = await post(`/api/shows/${show.id}/episodes`, { title: 'Graphics Episode', airDate: '2026-11-20', airTime: '18:00' });
    return { episode: episode.id as string };
  });

  // The pretend Google Drive: connected, and holding what's attached.
  let nextName = 'A1_L3_Score.webm';
  let attached: { elementId: string; driveFileId: string; fileName: string; size: number; md5: null; uploadedBy: string; uploadedAt: number }[] = [];
  const state = () => ({ storageReady: true, deletedAt: null, folderUrl: null, graphics: attached });
  await page.route(`**/api/episodes/${ids.episode}/graphics`, (route) => route.fulfill({ json: state() }));
  // A pretend Box: the website hands out an upload key for the episode's folder, and the file goes straight there.
  await page.route(`**/api/episodes/${ids.episode}/graphics/*/uploads`, (route) => route.fulfill({ json: { upload: { token: 'up-key', folderId: 'f1', uploadUrl: 'https://upload.example/api/2.0' } } }));
  await page.route('https://upload.example/api/2.0/files/content*', (route) =>
    route.request().method() === 'OPTIONS'
      ? route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization', 'Access-Control-Allow-Methods': 'POST' } })
      : route.fulfill({ status: 201, json: { entries: [{ id: '1001' }] }, headers: { 'Access-Control-Allow-Origin': '*' } }),
  );
  await page.route(new RegExp(`/api/episodes/${ids.episode}/graphics/([^/]+)$`), async (route) => {
    const elementId = new URL(route.request().url()).pathname.split('/').pop()!;
    if (route.request().method() === 'DELETE') attached = [];
    else attached = [{ elementId, driveFileId: '1001', fileName: nextName, size: CLIP.length, md5: null, uploadedBy: 'RG', uploadedAt: Date.now() }];
    await route.fulfill({ json: { graphics: attached } });
  });
  // Like the website's own route, it answers a Range request with just that part, so the video can seek.
  // Box's own player, for a file the browser can't play (Chrome and Apple ProRes).
  let shared = 0;
  await page.route('**/graphics/*/player', (route) => {
    shared++;
    return route.fulfill({ json: { playerUrl: 'https://app.box.com/preview/expiring_embed/abc', player: 'box' } });
  });
  await page.route('https://app.box.com/**', (route) => route.fulfill({ contentType: 'text/html', body: '<body style="background:#000;color:#fff">Box’s player</body>' }));
  await page.route('**/graphics/*/media', (route) => {
    const m = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] ?? '');
    if (!m) return route.fulfill({ body: CLIP, contentType: 'video/webm', headers: { 'Accept-Ranges': 'bytes' } });
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : CLIP.length - 1;
    return route.fulfill({
      status: 206,
      body: CLIP.subarray(start, end + 1),
      contentType: 'video/webm',
      headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${CLIP.length}` },
    });
  });

  await page.goto(`/episodes/${ids.episode}`);
  // Kept for good (RG, Dec 2, 2026): no deletion date.
  await expect(page.getByText('deleted on')).toHaveCount(0);
  await page.getByRole('button', { name: 'Add a graphic to A1' }).click();
  await page.getByRole('menuitem').filter({ hasText: /^L3/ }).click();

  // Choose graphic: the file goes up, and its name shows, with Replace and Delete beside it.
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose graphic for L3' }).click();
  await (await chooser).setFiles({ name: 'A1_L3_Score.webm', mimeType: 'video/webm', buffer: CLIP });
  await expect(page.getByRole('button', { name: 'Preview A1_L3_Score.webm' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Replace A1_L3_Score.webm on L3' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Delete A1_L3_Score.webm from L3' })).toBeVisible();

  // The name opens the preview, which plays, pauses, skips 10 seconds either way and seeks with its bar.
  await page.getByRole('button', { name: 'Preview A1_L3_Score.webm' }).click();
  const preview = page.getByRole('dialog', { name: 'Preview of A1_L3_Score.webm' });
  await expect(preview).toBeVisible();
  const video = preview.locator('video');
  const at = () => video.evaluate((v: HTMLVideoElement) => v.currentTime);
  await expect(preview.getByRole('button', { name: 'Pause' })).toBeVisible();
  await preview.getByRole('button', { name: 'Pause' }).click();
  await expect(preview.getByRole('button', { name: 'Play' })).toBeVisible();
  await video.evaluate((v: HTMLVideoElement) => (v.currentTime = 2));
  await preview.getByRole('button', { name: 'Forward 10 seconds' }).click();
  await expect.poll(at).toBeGreaterThanOrEqual(11.9);
  await preview.getByRole('button', { name: 'Back 10 seconds' }).click();
  await expect.poll(at).toBeLessThan(3);
  await preview.getByRole('slider', { name: 'Position in the graphic' }).fill('20');
  await expect.poll(at).toBeGreaterThanOrEqual(19.9);
  await expect(preview.locator('.graphic-preview-time').last()).toHaveText('0:30');
  await preview.getByRole('button', { name: 'Close the preview' }).click();
  await expect(preview).toBeHidden();

  // Delete takes it off, after asking.
  page.once('dialog', (d) => void d.accept());
  await page.getByRole('button', { name: 'Delete A1_L3_Score.webm from L3' }).click();
  await expect(page.getByRole('button', { name: 'Choose graphic for L3' })).toBeVisible();

  // An Apple ProRes .mov, which Chrome can't play: the preview shows Box's own player.
  test.skip(await page.evaluate(() => document.createElement('video').canPlayType('video/quicktime') !== ''), 'This browser plays QuickTime itself.');
  nextName = 'A1_L3_Score.mov';
  const again = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose graphic for L3' }).click();
  await (await again).setFiles({ name: 'A1_L3_Score.mov', mimeType: 'video/quicktime', buffer: CLIP });
  await page.getByRole('button', { name: 'Preview A1_L3_Score.mov' }).click();
  const drive = page.getByRole('dialog', { name: 'Preview of A1_L3_Score.mov' });
  await expect(drive.locator('iframe[title="Box’s player for A1_L3_Score.mov"]')).toHaveAttribute('src', 'https://app.box.com/preview/expiring_embed/abc');
  await expect(drive.getByText('see-through parts may show black')).toBeVisible();
  await expect(drive.getByRole('button', { name: 'Play' })).toHaveCount(0);
  expect(shared).toBeGreaterThan(0);
});

test('an L3, OTSL or OTSR in the wrong format shows Converting…, then the converted file (RG, Nov 17, 2026)', async ({ browser }) => {
  const page = await signIn(browser, 'RG (TD)');
  const ids = await page.evaluate(async () => {
    const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    const show = await post('/api/shows', { name: 'Converting Show' });
    const episode = await post(`/api/shows/${show.id}/episodes`, { title: 'Converting Episode', airDate: '2026-11-20', airTime: '18:00' });
    return { episode: episode.id as string };
  });
  let attached: Record<string, unknown>[] = [];
  let sent: { elementType?: string; formatProblems?: string[] } = {};
  await page.route(`**/api/episodes/${ids.episode}/graphics`, (route) => route.fulfill({ json: { storageReady: true, deletedAt: null, folderUrl: null, graphics: attached } }));
  // A pretend Box: the website hands out an upload key for the episode's folder, and the file goes straight there.
  await page.route(`**/api/episodes/${ids.episode}/graphics/*/uploads`, (route) => route.fulfill({ json: { upload: { token: 'up-key', folderId: 'f1', uploadUrl: 'https://upload.example/api/2.0' } } }));
  await page.route('https://upload.example/api/2.0/files/content*', (route) =>
    route.request().method() === 'OPTIONS'
      ? route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization', 'Access-Control-Allow-Methods': 'POST' } })
      : route.fulfill({ status: 201, json: { entries: [{ id: '1001' }] }, headers: { 'Access-Control-Allow-Origin': '*' } }),
  );
  await page.route(new RegExp(`/api/episodes/${ids.episode}/graphics/([^/]+)$`), async (route) => {
    const elementId = new URL(route.request().url()).pathname.split('/').pop()!;
    sent = route.request().postDataJSON();
    // The website starts converting it, as its format is wrong.
    attached = [{ elementId, driveFileId: '1001', fileName: 'A1_OTSL_Map.mp4', size: CLIP.length, md5: null, uploadedBy: 'RG', uploadedAt: Date.now(), converting: true }];
    await route.fulfill({ json: { graphics: attached } });
  });

  await page.goto(`/episodes/${ids.episode}`);
  await page.getByRole('button', { name: 'Add a graphic to A1' }).click();
  await page.getByRole('menuitem').filter({ hasText: /^OTSL/ }).click();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose graphic for OTSL' }).click();
  await (await chooser).setFiles({ name: 'A1_OTSL_Map.mp4', mimeType: 'video/mp4', buffer: CLIP });
  // The browser read the format before uploading, and said what's wrong.
  await expect.poll(() => sent.formatProblems?.[0]).toBe('it’s an .mp4 file, not a QuickTime .mov');
  expect(sent.elementType).toBe('OTSL');
  await expect(page.getByText('Converting A1_OTSL_Map.mp4 to 1080p ProRes 4444…')).toBeVisible();
  // GitHub's machine finishes: the converted .mov is on the graphic, marked Converted.
  attached = [{ ...attached[0], converting: false, driveFileId: 'drive-2', fileName: 'A1_OTSL_Map.mov', fixes: ['it’s an .mp4 file, not a QuickTime .mov'] }];
  await expect(page.getByRole('button', { name: 'Preview A1_OTSL_Map.mov' })).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('.graphic-tag.converted')).toHaveText('Converted');
});

test('the Usage page moves the files still in the old Google Drive to Box (Dec 2, 2026)', async ({ browser }) => {
  const page = await signIn(browser, 'RG (TD)');
  // A pretend Box that's set up, with 68 files still in the Drive; the move starts on GitHub.
  let left = 68;
  let started = 0;
  await page.route('**/api/box', (route) => route.fulfill({ json: { setUp: true, folderId: '443147531730', left: { files: left, bytes: 4_100_000_000, drive: 'tstv@example.com' } } }));
  await page.route('**/api/box/move', (route) => {
    started++;
    return route.fulfill({ json: { ok: true } });
  });
  await page.getByRole('link', { name: 'Usage' }).click();
  await expect(page.getByRole('heading', { name: 'UT’s Box' })).toBeVisible();
  // The old Google Drive's own section is gone (RG, Dec 2, 2026: disconnected once everything was in Box).
  await expect(page.getByRole('heading', { name: 'The old Google Drive' })).toHaveCount(0);
  await expect(page.getByText('68 files are still in the old Google Drive')).toBeVisible();
  await page.getByRole('button', { name: 'Move them to Box' }).click();
  await expect(page.getByRole('button', { name: 'Moving…' })).toBeDisabled();
  await expect(page.getByRole('link', { name: 'its progress is on GitHub' })).toBeVisible();
  expect(started).toBe(1);
  // Once it's done, Refresh says so.
  left = 0;
  await page.getByRole('button', { name: 'Refresh' }).last().click();
  await expect(page.getByText('Everything from the old Google Drive is in Box.')).toBeVisible();
});
