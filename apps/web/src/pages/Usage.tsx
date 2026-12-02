// The admin's Usage page: today's Cloudflare usage against the free plan's limits, so the TD can see
// long before a limit is near. Daily limits reset at 00:00 UTC (7 pm Central in summer, 6 pm in winter).
import { useState } from 'react';
import { api, useLoad } from '../lib/api.ts';
import { timeAgo } from '../lib/format.ts';

interface UsageItem {
  key: string;
  label: string;
  help: string;
  used: number | null;
  limit: number;
  unit: 'count' | 'bytes' | 'gb-seconds';
  daily: boolean;
  error?: string;
}

type UsageData = { configured: false } | { configured: true; items: UsageItem[]; checkedAt: number };

function formatAmount(value: number, unit: UsageItem['unit']): string {
  if (unit === 'bytes') {
    const units = ['bytes', 'KB', 'MB', 'GB'];
    let v = value;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
  }
  const rounded = unit === 'gb-seconds' ? Math.round(value * 10) / 10 : Math.round(value);
  return `${rounded.toLocaleString()}${unit === 'gb-seconds' ? ' GB-s' : ''}`;
}

export function UsagePage() {
  const { data, error, reload } = useLoad<UsageData>('/admin/usage');

  return (
    <div className="page">
      <h1>Usage</h1>
      <p className="muted">
        Today’s use of Cloudflare’s free plan. Daily limits reset at 00:00 UTC: 7 pm Central in summer, 6 pm in winter. If one runs out, that
        part of the website stops until the reset, but the TriCaster and Pause keep working.
      </p>
      {error && <p className="error">{error}</p>}
      {!data && !error && <p className="muted">Asking Cloudflare…</p>}
      {data && !data.configured && (
        <p className="notice">
          The Usage page isn’t set up yet. It needs a read-only Cloudflare API token: see “Set up the Usage page” in docs/PHASE-2.md.
        </p>
      )}
      {data?.configured && (
        <>
          <table className="simple usage">
            <thead>
              <tr>
                <th>What</th>
                <th>Used</th>
                <th>Free limit</th>
                <th aria-label="How much of the limit is used" />
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => {
                const share = item.used === null ? null : item.used / item.limit;
                const level = share === null ? '' : share >= 0.8 ? 'high' : share >= 0.5 ? 'medium' : 'low';
                return (
                  <tr key={item.key}>
                    <td>
                      <strong>{item.label}</strong>
                      <div className="muted small">{item.help}</div>
                    </td>
                    <td>{item.used === null ? <span className="muted" title={item.error}>Not available</span> : formatAmount(item.used, item.unit)}</td>
                    <td>
                      {formatAmount(item.limit, item.unit)}
                      <span className="muted small">{item.daily ? ' a day' : ' in total'}</span>
                    </td>
                    <td className="usage-bar-cell">
                      {share !== null && (
                        <div className={`usage-bar ${level}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(share * 100)} aria-label={`${item.label}: ${Math.round(share * 100)}% of the free limit`}>
                          <span style={{ width: `${Math.min(100, Math.max(share * 100, share > 0 ? 1 : 0))}%` }} />
                        </div>
                      )}
                      {share !== null && <span className="small">{share < 0.01 && share > 0 ? 'under 1%' : `${Math.round(share * 100)}%`}</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="muted small">
            Checked {timeAgo(data.checkedAt)}. Cloudflare’s numbers can lag a few minutes. <button onClick={reload}>Refresh</button>
          </p>
        </>
      )}
      <BoxCheck />
      <DriveBox />
    </div>
  );
}

interface DriveStatus {
  connected: boolean;
  email: string | null;
  connectedAt: number | null;
  files: number;
  bytes: number;
  googleSetUp: boolean;
}

/** What came back from connecting the Drive (Google sends the admin back here). */
const DRIVE_RESULTS: Record<string, { text: string; ok?: boolean }> = {
  connected: { text: 'Google Drive connected. Its files can now be moved to UT’s Box.', ok: true },
  cancelled: { text: 'Connecting Google Drive was cancelled.' },
  expired: { text: 'That took too long. Click Connect Google Drive again.' },
  google: { text: 'Google didn’t finish connecting the Drive. Try again; if it keeps happening, check the Drive setup in docs/PHASE-6.md.' },
  'no-drive-permission': { text: 'Google’s page had the Drive permission unticked. Click Connect Google Drive again and leave it ticked.' },
  'admins-only': { text: 'Only an admin can connect the Drive.' },
  'not-set-up': { text: 'Google sign-in isn’t set up on the website yet.' },
};

/**
 * The Google Drive the show graphics were kept in (Nov 2 to Dec 1, 2026). It stays connected until its files
 * are moved to UT's Box (see BoxCheck); the moved files stay in it as a backup.
 */
function DriveBox() {
  const { data, error, reload } = useLoad<DriveStatus>('/drive');
  const result = DRIVE_RESULTS[new URLSearchParams(window.location.search).get('drive') ?? ''];
  const disconnect = async () => {
    if (!confirm('Disconnect the old Google Drive? Files not moved to UT’s Box yet can’t be moved or downloaded until it’s connected again. The files stay in the Drive.')) return;
    await api('/drive', { method: 'DELETE' });
    reload();
  };
  return (
    <section className="drive-box">
      <h2>The old Google Drive</h2>
      <p className="muted">
        Where the show graphics were kept until UT’s Box was set up. Keep it connected until everything is moved to Box; the moved files stay in
        the Drive as a backup.
      </p>
      {result && <p className={result.ok ? 'notice ok' : 'notice'}>{result.text}</p>}
      {error && <p className="error">{error}</p>}
      {data && (
        <>
          {data.connected ? (
            <p>
              Connected to <strong>{data.email}</strong>
              {data.connectedAt ? <span className="muted"> since {new Date(data.connectedAt).toLocaleDateString()}</span> : null}.{' '}
              {data.files} {data.files === 1 ? 'file' : 'files'} in the shows’ profiles there ({formatAmount(data.bytes, 'bytes')}).
            </p>
          ) : (
            <p className="muted">No Google Drive is connected yet.</p>
          )}
          <div className="row">
            {data.googleSetUp && (
              <a className={`button${data.connected ? '' : ' primary'}`} href="/api/drive/connect">
                {data.connected ? 'Connect a different Google Drive' : 'Connect Google Drive'}
              </a>
            )}
            {data.connected && <button onClick={disconnect}>Disconnect</button>}
          </div>
        </>
      )}
    </section>
  );
}

interface BoxCheckStep {
  step: string;
  ok: boolean;
  detail: string;
}

interface BoxStatus {
  setUp: boolean;
  folderId: string | null;
  /** The files still in the old Google Drive (Dec 2, 2026). */
  left: { files: number; bytes: number; drive: string | null };
}

/**
 * UT's Box, where the show graphics are kept (RG, Dec 1, 2026): a check, against the real Box, that the
 * website's app signs in, reaches the TSTV Rundowns folder, can write to it, and can make browser upload
 * keys and previews; and the button that moves the files still in the old Google Drive to Box.
 */
function BoxCheck() {
  const { data, error, reload } = useLoad<BoxStatus>('/box');
  const [moving, setMoving] = useState<'starting' | 'started' | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const move = async () => {
    setMoving('starting');
    setMoveError(null);
    try {
      await api('/box/move', { method: 'POST' });
      setMoving('started');
    } catch (e) {
      setMoveError(e instanceof Error ? e.message : String(e));
      setMoving(null);
    }
  };
  const [steps, setSteps] = useState<BoxCheckStep[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const check = async () => {
    setChecking(true);
    setFailed(null);
    try {
      setSteps((await api<{ steps: BoxCheckStep[] }>('/box/check', { method: 'POST' })).steps);
    } catch (e) {
      setFailed(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };
  return (
    <section className="drive-box">
      <h2>UT’s Box</h2>
      <p className="muted">
        The show graphics are kept here, in the <strong>TSTV Rundowns</strong> folder shared with the website’s Box app: a folder for each show, with
        its <strong>Permanent</strong> folder (the show profile RiGster uses) and a folder for each episode’s rundown graphics.
      </p>
      {error && <p className="error">{error}</p>}
      {data && !data.setUp && <p className="muted">The Box app’s Client ID and secret aren’t on the website yet.</p>}
      {data?.setUp && (
        <>
          <div className="row">
            <button className="primary" onClick={check} disabled={checking}>
              {checking ? 'Checking Box…' : 'Check Box'}
            </button>
            {data.folderId && (
              <a href={`https://utexas.app.box.com/folder/${data.folderId}`} target="_blank" rel="noreferrer">
                Open the TSTV Rundowns folder
              </a>
            )}
          </div>
          {failed && <p className="error">{failed}</p>}
          {data.left.files > 0 && (
            <div className="box-move">
              <p>
                <strong>
                  {data.left.files} {data.left.files === 1 ? 'file is' : 'files are'} still in the old Google Drive
                </strong>{' '}
                ({formatAmount(data.left.bytes, 'bytes')}): show profile files and rundown graphics. Moving them copies each into the same folders in
                Box; the Drive keeps its copies as a backup.
              </p>
              <div className="row">
                <button className="primary" onClick={move} disabled={moving !== null}>
                  {moving === 'starting' ? 'Starting…' : moving === 'started' ? 'Moving…' : 'Move them to Box'}
                </button>
                {moving === 'started' && <button onClick={reload}>Refresh</button>}
              </div>
              {moving === 'started' && (
                <p className="muted small">
                  Moving on GitHub’s machines: a few minutes for each gigabyte. Refresh to see what’s left;{' '}
                  <a href="https://github.com/rg-sureshkumar-goat/TSTV-TriCaster-Automation/actions/workflows/move-to-box.yml" target="_blank" rel="noreferrer">
                    its progress is on GitHub
                  </a>
                  . Anything that couldn’t move stays in the Drive: press the button again to retry it.
                </p>
              )}
              {moveError && <p className="error">{moveError}</p>}
            </div>
          )}
          {data.left.files === 0 && data.left.drive && <p className="muted small">✓ Everything from the old Google Drive is in Box.</p>}
          {steps && (
            <ul className="box-check">
              {steps.map((s) => (
                <li key={s.step} className={s.ok ? 'ok' : 'error'}>
                  {s.ok ? '✓' : '✗'} <strong>{s.step}</strong>: {s.detail}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

