// Back-to-back teases through the Tease Transition on the simulator (RG, Nov 10, 2026): each tease's cue is at
// the top of its own section, as producers write them, and the prompter's section and cue events come as they
// do at a show. After each wipe, the next tease is up, never the one before it.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import * as Y from 'yjs';
import ffmpegStatic from 'ffmpeg-static';
import { addElement, CUE_NODE, DEFAULT_SHOW_SETTINGS, ensureScripts, scriptBody, insertBlock, insertSection, readBroadcast, setBroadcast, type ShowSettings } from '@tstv/shared';
import { startSimulator, type RunningSimulator } from '../../../tools/simulator/src/server.ts';
import { Runtime } from '../src/main/runtime.ts';
import { Store } from '../src/main/store.ts';

const run = promisify(execFile);
const alex = { id: 'u1', name: 'Alex Producer' };
let sim: RunningSimulator;
let folder: string;
let runtime: Runtime;
let doc: Y.Doc;
const ids: Record<string, string> = {};

async function makeClip(name: string, seconds: number, color = 'blue'): Promise<void> {
  await run(ffmpegStatic as unknown as string, ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${color}:s=160x90:d=${seconds}`, '-pix_fmt', 'yuv420p', '-y', path.join(folder, 'usb', name)]);
}
const waitFor = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const state = () => sim.switcher.snapshot();
const ddr2 = () => state().players.ddr2;
const clipOnAir = () => (state().dsks.main_dsk2.onAir ? ddr2().playlist[ddr2().index]?.name : null);
const cue = (kind: 'section' | 'cue', id: string) =>
  runtime.website.emit('cue', kind === 'section' ? { kind, sectionId: id, at: Date.now() } : { kind, sectionId: '', elementId: id, at: Date.now() });

beforeAll(async () => {
  sim = await startSimulator({ httpPort: 0, statePort: 0 });
  folder = await mkdtemp(path.join(os.tmpdir(), 'tstv-tease-'));
  await mkdir(path.join(folder, 'usb'));
  await Promise.all([makeClip('A1_TEASE_One.mp4', 2.7), makeClip('A2_TEASE_Two.mp4', 2.6, 'red'), makeClip('A3_TEASE_Three.mp4', 3, 'green'), makeClip('Tease Wipe.mov', 1.5, 'white')]);
  doc = new Y.Doc();
  insertBlock(doc, alex);
  ids.a1 = insertSection(doc, alex, { slug: 'One', type: 'Tease' });
  ids.a2 = insertSection(doc, alex, { slug: 'Two', type: 'Tease' });
  ids.a3 = insertSection(doc, alex, { slug: 'Three', type: 'Tease' });
  ids.t1 = addElement(doc, ids.a1, 'TEASE', alex)!;
  ids.t2 = addElement(doc, ids.a2, 'TEASE', alex)!;
  ids.t3 = addElement(doc, ids.a3, 'TEASE', alex)!;
  // Each tease's cue at the very top of its script, as producers write them: it fires with its section.
  ensureScripts(doc);
  for (const [section, tease] of [[ids.a1, ids.t1], [ids.a2, ids.t2], [ids.a3, ids.t3]]) {
    const chip = new Y.XmlElement(CUE_NODE);
    chip.setAttribute('elementId', tease);
    const words = new Y.XmlElement('paragraph');
    words.insert(0, [new Y.XmlText('TONIGHT ON PRIMETIME.')]);
    scriptBody(doc, section)!.insert(0, [chip, words]);
  }
  runtime = new Runtime({ store: new Store(path.join(folder, 'app')), pickFiles: async () => [], pickFile: async () => null });
  await runtime.connectSwitcher(`127.0.0.1:${sim.httpPort}`, sim.statePort);
  const settings: ShowSettings = { ...DEFAULT_SHOW_SETTINGS };
  Object.assign(runtime.website, { doc, status: 'connected', show: { id: 'show1', name: 'PrimeTime', settings }, episode: { id: 'ep1', title: 'Teases', airDate: '', airTime: '' } });
  runtime.website.emit('rundown');
  await runtime.act({ kind: 'addFiles', paths: ['A1_TEASE_One.mp4', 'A2_TEASE_Two.mp4', 'A3_TEASE_Three.mp4'].map((f) => path.join(folder, 'usb', f)) });
  await runtime.act({ kind: 'setTransition', which: 'tease', path: path.join(folder, 'usb', 'Tease Wipe.mov') });
  await waitFor(() => ddr2().playlist.length >= 3);
  setBroadcast(doc, true, alex);
  runtime.website.emit('broadcast', readBroadcast(doc));
}, 60_000);

afterAll(async () => {
  await runtime?.close();
  await sim?.close();
  await rm(folder, { recursive: true, force: true });
});

describe('back-to-back teases with a Tease Transition', () => {
  it('ends each wipe on the next tease, not the one before it', async () => {
    await waitFor(() => runtime.state().sections.flatMap((x) => x.elements).every((e) => e.playable) && runtime.state().transitions.every((t) => !t.file || t.playable), 30_000);
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const onAir = () => runtime.state().automation.onAir?.sectionLabel;
    // A1: the first tease goes up.
    cue('section', ids.a1);
    await waitFor(() => clipOnAir() === 'A1_TEASE_One' && ddr2().playing);
    await pause(300);
    cue('cue', ids.t1);
    await pause(1500);
    // A2 and A3: each through the wipe, ending on its own tease, which plays.
    for (const [section, tease, clip, label] of [
      [ids.a2, ids.t2, 'A2_TEASE_Two', 'A2'],
      [ids.a3, ids.t3, 'A3_TEASE_Three', 'A3'],
    ] as const) {
      cue('section', section);
      await waitFor(() => runtime.state().switcher.transition !== null);
      expect(onAir()).toBe(label);
      await pause(300);
      cue('cue', tease);
      await waitFor(() => clipOnAir() === clip && ddr2().playing && runtime.state().switcher.transition === null);
      // It stays up: nothing goes back to the tease before it.
      await pause(500);
      expect(clipOnAir()).toBe(clip);
      expect(onAir()).toBe(label);
    }
    // DSK 2 stayed on from the first tease to the last, so the camera never showed between them.
    const dsk = sim.externalCommands().filter((c) => c.name === 'main_dsk2_value').map((c) => c.value);
    expect(dsk).toEqual(['1']);
  }, 60_000);
});
