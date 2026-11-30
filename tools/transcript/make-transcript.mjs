// Makes docs/PROJECT-TRANSCRIPT.md from Claude Code's record of the project's session (RG, Nov 2 and Nov 30,
// 2026): RG's messages and Claude's replies in full, one line per tool step (no tool output), the
// summaries Claude was given when the conversation got long (folded), times in Austin time. Episode
// keys, RG's email address and anything shaped like an access token are blanked out.
//
//   node tools/transcript/make-transcript.mjs <session record .jsonl> > docs/PROJECT-TRANSCRIPT.md
//
// The record is in ~/.claude/projects/<this folder's name>/<session id>.jsonl. Needs only Node.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = process.env.HOME || process.env.USERPROFILE || '';
const ZONE = 'America/Chicago';

/** Episode keys, RG's email, and tokens are blanked out wherever they appear. */
function blank(text) {
  return text
    .replace(/\btstv-[A-Za-z0-9_-]{30,}/g, 'tstv-[episode key]')
    .replace(/ks\.ramganesh2005@gmail\.com/gi, "[RG's email]")
    .replace(/\b(github_pat_|ghp_|gho_|ghs_)[A-Za-z0-9_]{20,}/g, '[GitHub key]')
    .replace(/\bya29\.[A-Za-z0-9._-]{20,}/g, '[Google access]')
    .replace(/\b1\/\/[A-Za-z0-9_-]{30,}/g, '[Google refresh token]')
    .replace(/\bAIza[A-Za-z0-9_-]{30,}/g, '[Google key]')
    .replace(/\bsk-[A-Za-z0-9_-]{30,}/g, '[secret key]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]{25,}=*/g, '$1[token]');
}

const day = (d) => d.toLocaleDateString('en-US', { timeZone: ZONE, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const time = (d) => d.toLocaleTimeString('en-US', { timeZone: ZONE, hour: 'numeric', minute: '2-digit' });
const oneLine = (s, max = 160) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};
const shortPath = (p) => {
  const s = String(p ?? '');
  if (s.startsWith(`${PROJECT}/`)) return s.slice(PROJECT.length + 1);
  return HOME && s.startsWith(HOME) ? `~${s.slice(HOME.length)}` : s;
};

/** A tool step, as one line: its name and what it was given, never what it gave back. */
function toolLine(name, input = {}) {
  if (name.startsWith('mcp__ccd_')) return null;
  let label = name;
  let detail = '';
  const browser = /^mcp__Claude_Browser__(.+)$/.exec(name);
  const terminal = /^mcp__terminal__(.+)$/.exec(name);
  const docs = /^mcp__[0-9a-f-]{36}__(.+)$/.exec(name);
  if (browser) {
    label = `Browser ${browser[1]}`;
    detail = input.url ?? input.name ?? (browser[1] === 'computer' ? input.action : '') ?? '';
  } else if (terminal) {
    label = `Terminal ${terminal[1]}`;
  } else if (docs) {
    label = `Docs ${docs[1]}`;
  } else if (name === 'Bash') {
    detail = input.description || input.command;
  } else if (['Read', 'Write', 'Edit', 'NotebookEdit'].includes(name)) {
    detail = shortPath(input.file_path);
  } else if (name === 'WebSearch' || name === 'ToolSearch') {
    detail = input.query;
  } else if (name === 'WebFetch') {
    detail = input.url;
  } else if (name === 'Agent') {
    detail = input.description;
  } else if (name === 'Artifact') {
    detail = input.action ?? 'publish';
  } else if (name === 'Skill') {
    detail = input.skill;
  }
  detail = oneLine(blank(String(detail ?? '')));
  return `› *${label}*${detail ? `: ${detail}` : ''}  `;
}

/** What RG typed, without what the app adds around it. Null for something that isn't a message from RG. */
function cleanUser(text) {
  if (text.startsWith('Your response above was cut off')) return null;
  if (text.startsWith('Base directory for this skill:')) return null;
  if (/^\[Image: original \d+x\d+/.test(text)) return '[image]';
  let t = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<artifact-view-context[\s\S]*?<\/artifact-view-context>/g, '')
    .replace(/\(The JSON line above is this viewer[\s\S]*?\)\n?/g, '')
    .replace(/<artifact-content-authored-by-others\/>/g, '')
    .replace(/<pasted_content id="[^"]*">\n?([\s\S]*?)\n?<\/pasted_content id="[^"]*">/g, (_, inner) => `\n${inner.trim()}\n`)
    .trim();
  if (t === '[Request interrupted by user]' || t === '[Request interrupted by user for tool use]') return '*[Request interrupted by user]*';
  return t || null;
}

const out = [];
let lastDay = '';
/** The latest time seen so far. */
let latest = null;
const heading = (when) => {
  const d = day(when);
  if (d !== lastDay) {
    out.push(`## ${d}`, '');
    lastDay = d;
  }
};
const rg = (when, text, note = '') => {
  heading(when);
  out.push(`**RG** · ${time(when)}${note}`, '', blank(text), '');
};

const lines = createInterface({ input: createReadStream(process.argv[2]), crlfDelay: Infinity });
for await (const line of lines) {
  let d;
  try {
    d = JSON.parse(line);
  } catch {
    continue;
  }
  let when = d.timestamp ? new Date(d.timestamp) : null;
  if (!when) continue;
  // A summary is stamped when summarizing started, but recorded once it was done: it goes where it was recorded.
  if (d.isCompactSummary && latest && when < latest) when = latest;
  if (!latest || when > latest) latest = when;
  // A message RG sent while Claude was working: the app hands it over during the turn.
  if (d.type === 'attachment' && d.attachment?.type === 'queued_command') {
    const p = String(d.attachment.prompt ?? '');
    if (!p.startsWith('<task-notification')) {
      const t = cleanUser(p);
      if (t) rg(when, t, ' *(while Claude was working)*');
    }
    continue;
  }
  if (d.type === 'user') {
    if (d.isMeta) continue;
    const content = d.message?.content;
    if (d.isCompactSummary) {
      heading(when);
      out.push('<details><summary><em>Earlier part of the conversation, as summarized for Claude</em></summary>', '', blank(String(typeof content === 'string' ? content : content?.map((c) => c.text ?? '').join('\n')).replace(/<\/?system-reminder>\n?/g, '')), '', '</details>', '');
      continue;
    }
    if (typeof content === 'string') {
      const t = cleanUser(content);
      if (t) rg(when, t);
    } else if (Array.isArray(content)) {
      const parts = [];
      for (const c of content) {
        if (c.type === 'text') {
          const t = cleanUser(c.text);
          if (t) parts.push(t);
        } else if (c.type === 'image') parts.push('[image]');
      }
      if (parts.length) rg(when, parts.join('\n\n'));
    }
    continue;
  }
  if (d.type === 'assistant' && Array.isArray(d.message?.content)) {
    for (const c of d.message.content) {
      if (c.type === 'text' && c.text.trim()) {
        heading(when);
        out.push('**Claude**', '', blank(c.text.trim()), '');
      } else if (c.type === 'tool_use') {
        const l = toolLine(c.name, c.input);
        if (l) {
          heading(when);
          out.push(l);
          out.push('');
        }
      }
    }
  }
}

// Tool steps in a row sit together, one per line.
const body = out.join('\n').replace(/(› [^\n]*  )\n\n(?=› )/g, '$1\n');
process.stdout.write(`# TSTV Show Automation: project transcript

The whole conversation between RG (TSTV’s technical director) and Claude Code that built this project: the rundown website, the prompter and RiGster (the show app). Times are Austin time. Made with \`tools/transcript/make-transcript.mjs\`.

- **RG** and **Claude** messages are in full. Messages RG sent while Claude was in the middle of something are marked *(while Claude was working)*.
- Each step Claude took with a tool (running a command, reading or editing a file, using the browser) is one line starting with ›; the tools’ output is left out.
- Whenever the conversation got too long, its earlier part was summarized for Claude; those summaries are included, folded.
- Episode keys, RG’s email address and other secrets are blanked out. Images RG attached show as [image].

${body}`);
