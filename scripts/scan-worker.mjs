// Claude Wrapped (multi-source): scans a batch of session transcripts from Claude Code (.jsonl),
// Codex (rollout-*.jsonl[.zst]) and Antigravity (transcript.jsonl or conversation .db) and returns
// mergeable aggregates. Runs in a worker thread. Read-only.
import { parentPort, workerData } from 'node:worker_threads';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { GAP_CAP_MS, categorize, dayKey, inc, newAgg, scorePrompt, scoreReply } from './common.mjs';

const { files, year } = workerData;
let sqlite = null;
try { const orig = process.emitWarning; process.emitWarning = () => {}; sqlite = await import('node:sqlite'); process.emitWarning = orig; } catch {}

const LANGS = {
  ts: 'TypeScript', tsx: 'TypeScript', js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  py: 'Python', ipynb: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', kts: 'Kotlin', swift: 'Swift',
  c: 'C', h: 'C', cpp: 'C++', cc: 'C++', hpp: 'C++', cs: 'C#', php: 'PHP', scala: 'Scala', dart: 'Dart',
  lua: 'Lua', r: 'R', jl: 'Julia', ex: 'Elixir', exs: 'Elixir', sol: 'Solidity', zig: 'Zig', vue: 'Vue', svelte: 'Svelte',
  html: 'HTML', htm: 'HTML', css: 'CSS', scss: 'CSS', sass: 'CSS', less: 'CSS',
  md: 'Markdown', mdx: 'Markdown', txt: 'Plain text', rst: 'Plain text',
  json: 'JSON', jsonl: 'JSON', yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', csv: 'CSV', tsv: 'CSV',
  sql: 'SQL', sh: 'Shell', bash: 'Shell', zsh: 'Shell', ps1: 'PowerShell', bat: 'Shell', dockerfile: 'Docker',
  svg: 'SVG', tf: 'Terraform', prisma: 'Prisma', graphql: 'GraphQL', gql: 'GraphQL',
};
const langOf = fp => {
  const base = path.basename(String(fp)).toLowerCase();
  const ext = base === 'dockerfile' ? 'dockerfile' : base.includes('.') ? base.split('.').pop() : '';
  return LANGS[ext] || null;
};

const BUILTIN_SLASH = new Set(['/clear', '/compact', '/model', '/config', '/help', '/resume', '/login', '/logout', '/cost', '/status',
  '/exit', '/quit', '/memory', '/permissions', '/doctor', '/init', '/mcp', '/hooks', '/agents', '/context', '/usage', '/rewind',
  '/effort', '/fast', '/vim', '/theme', '/terminal-setup', '/ide', '/add-dir', '/export', '/bug', '/feedback', '/release-notes',
  '/statusline', '/upgrade', '/plugin', '/plugins', '/output-style', '/todos', '/tasks', '/bashes', '/privacy-settings', '/rename',
  '/stats', '/insights', '/goal', '/loop', '/sandbox', '/btw', '/copy', '/skills', '/remote-control', '/install-github-app']);

const A = newAgg();
A.bySrc = {};
const src = k => (A.bySrc[k] ||= { files: 0, bytes: 0, sessions: 0, subSessions: 0, delegated: 0, prompts: 0, msgs: 0, tokens: 0, activeMin: 0, tools: {}, firstTs: 0, lastTs: 0 });
const YEAR_START = new Date(year, 0, 1).getTime();
const YEAR_END = new Date(year + 1, 0, 1).getTime();
const N_MIN = 367 * 1440;
const minuteMaps = { claude: new Uint8Array(N_MIN), codex: new Uint8Array(N_MIN), antigravity: new Uint8Array(N_MIN) };
// Agent-minutes: how many sessions (subagents included) were working in each minute of the year.
const agentMap = new Uint16Array(N_MIN);
const AGENT_GAP_MS = GAP_CAP_MS; // the same idle cut as wall-clock time: longer silences are not counted as agent work
function markAgent(S, from, to) {
  const a = Math.max(0, Math.floor((from - YEAR_START) / 60000), S.lastAgentMin + 1), b = Math.min(N_MIN - 1, Math.floor((to - YEAR_START) / 60000));
  for (let i = a; i <= b; i++) if (agentMap[i] < 65535) agentMap[i]++;
  if (b > S.lastAgentMin) S.lastAgentMin = b;
}
// Candidate prompts for the "featured prompts" slide; the person picks the final ones from these.
const cands = { funny: [], flex: [] };
function keepCand(list, c, max = 40) {
  if (list.length >= max && c.score <= list[list.length - 1].score) return;
  list.push(c); list.sort((a, b) => b.score - a.score); if (list.length > max) list.pop();
}
const FUNNY = /(?<![\p{L}\p{N}])(kurw\p{L}*|wtf|ffs|jprdl|pierdol\p{L}*|japierdol\p{L}*|chuj\p{L}*|wkurw\p{L}*|kurde|cholera|serio|znowu|dlaczego|czemu|co ty|co robisz|nie rób|nie rob|przestań|przestan|ogarnij|debil\p{L}*|idiot\p{L}*|głup\p{L}*|glup\p{L}*|xd+|haha\p{L}*|lol|omg|bruh|fuck\p{L}*|shit|damn|why|seriously|again|stop)(?![\p{L}\p{N}])/giu;
const FLEX = /(?<![\p{L}\p{N}])(architektur\p{L}*|architecture|migracj\p{L}*|migrat\p{L}*|deploy\p{L}*|kubernetes|k8s|docker\p{L}*|postgres\p{L}*|embedding\p{L}*|nginx|tls|websocket\p{L}*|pipeline\p{L}*|worker\p{L}*|queue|kolejk\p{L}*|schema|index\p{L}*|latency|benchmark\p{L}*|throughput|mcp|agent\p{L}*|subagent\p{L}*|worktree\p{L}*|ci|monorepo|api|sdk|cli|llm|model\p{L}*|token\p{L}*|cache|redis|sqlite|grpc|rust|typescript|python|react|playwright|e2e|test\p{L}*|refaktor\p{L}*|refactor\p{L}*|parallel\p{L}*|równoleg\p{L}*|production|produkcj\p{L}*|rollback|backup\p{L}*|bucket|gpu|cpu|seed\p{L}*|train\p{L}*|trening\p{L}*|eval\p{L}*)(?![\p{L}\p{N}])/giu;
function scoreCands(S, prompt, ts) {
  const words = prompt.split(/\s+/).filter(Boolean).length;
  if (words < 3) return;
  const meta = { ts, src: S.kind, project: projectName(S.cwd) || S.fallbackProject || null, words };
  const text = prompt.replace(/\s+/g, ' ').trim().slice(0, 700);
  const fun = (prompt.match(FUNNY) || []).length * 3 + (/[!?]{2,}/.test(prompt) ? 2 : 0) + (/[A-ZĄĆĘŁŃÓŚŹŻ]{6,}/.test(prompt) ? 2 : 0) + (words <= 25 ? 1 : 0);
  if (fun >= 4 && words <= 120) keepCand(cands.funny, { ...meta, text, score: fun });
  if (words >= 25 && words <= 400) {
    const hits = new Set((prompt.toLowerCase().match(FLEX) || []));
    const flex = hits.size * 2 + Math.min(10, words / 30);
    if (hits.size >= 5) keepCand(cands.flex, { ...meta, text, score: Math.round(flex * 10) / 10 });
  }
}
const SKILL_PATH = /[\\/]skills[\\/]([A-Za-z0-9._:-]+)[\\/]SKILL\.md/g;
function noteSkillPaths(str) {
  if (typeof str !== 'string' || !str.includes('SKILL.md')) return;
  for (const m of str.matchAll(SKILL_PATH)) inc(A.skills, m[1]);
}
const markMinutes = (map, from, to) => {
  const a = Math.max(0, Math.floor((from - YEAR_START) / 60000)), b = Math.min(N_MIN - 1, Math.floor((to - YEAR_START) / 60000));
  for (let i = a; i <= b; i++) map[i] = 1;
};
const seenMsgIds = new Set();
const seenPrompts = new Set();
const fileSet = new Set();
const day = k => (A.days[k] ||= { prompts: 0, msgs: 0, minutes: 0, tokens: 0, sessions: 0 });
const inYear = ts => ts >= YEAR_START && ts < YEAR_END;

function projectName(cwd) {
  if (!cwd) return null;
  if (/^(\/Users|\/home)\/[^\/]+\/?$/.test(String(cwd)) || /^[A-Za-z]:\\Users\\[^\\]+\\?$/.test(String(cwd))) return null; // a home folder is not a project
  const root = String(cwd).split(/[\\/]\.(?:claude|codex)[\\/]worktrees[\\/]/)[0];
  let base = path.basename(root.replace(/[\\/]+$/, ''));
  base = base.replace(/[-_][0-9a-f]{6,}$/i, '');
  if (!base || ['home', 'projects', 'Users', 'tmp', 'root', 'data', 'workspace', 'src'].includes(base)) return null;
  return base;
}

// ---------- shared session bookkeeping ----------
function newSession(kind, entry) {
  return { kind, id: entry.id, sub: !!entry.sub, cwd: entry.ws || null, start: 0, end: 0, activeMs: 0, prompts: 0, msgs: 0, tokens: 0,
    entry: null, text: '', textPrompts: 0, last: 0, days: new Set(), delegated: false, modelHint: null, fallbackProject: null, agIn: 0, agOut: 0, agEnum: null,
    auto: false, autoPrompts: 0, agentMs: 0, lastAgentMin: -1, p0: null };
}
function touch(S, ts, kind) {
  if (!ts || !inYear(ts)) return false;
  if (!S.start || ts < S.start) S.start = ts;
  if (ts > S.end) S.end = ts;
  if (S.last && ts > S.last) {
    const add = Math.min(ts - S.last, GAP_CAP_MS);
    S.activeMs += add;
    if (!S.sub) { day(dayKey(new Date(ts))).minutes += add / 60000; markMinutes(minuteMaps[S.kind], ts - add, ts); }
    // The agent is working until the next event that is not a human prompt.
    if (kind !== 'prompt') { const g = Math.min(ts - S.last, AGENT_GAP_MS); S.agentMs += g; markAgent(S, ts - g, ts); }
  }
  if (ts > S.last) S.last = ts;
  if (!S.sub && kind) S.days.add(dayKey(new Date(ts)));
  return true;
}
function addTool(S, name, n = 1) { inc(A.tools, name, n); inc(src(S.kind).tools, name, n); }
const modelRow = model => (A.models[model] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, fastIn: 0, fastOut: 0, fastCR: 0, fastCW: 0 });
function addModelUsage(S, model, u, ts) {
  const mm = modelRow(model);
  mm.input += u.input || 0; mm.output += u.output || 0; mm.cacheRead += u.cacheRead || 0; mm.cacheWrite += u.cacheWrite || 0;
  mm.cacheWrite1h += u.cacheWrite1h || 0;
  if (u.fast) { mm.fastIn += u.input || 0; mm.fastOut += u.output || 0; mm.fastCR += u.cacheRead || 0; mm.fastCW += u.cacheWrite || 0; }
  const tok = (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
  S.tokens += tok;
  if (ts && inYear(ts)) day(dayKey(new Date(ts))).tokens += tok;
}
function countReply(S, model, ts) {
  if (model) modelRow(model).msgs++;
  if (!S.sub) { A.assistantTurns++; S.msgs++; if (ts && inYear(ts)) day(dayKey(new Date(ts))).msgs++; }
}
// Prompts the person did not type (subagent tasks, notifications, pipelines, SDK runs) count as automated.
function countAuto(S, prompt, ts) {
  if (!ts || !inYear(ts)) return;
  A.promptsAuto++; S.autoPrompts++;
  const d = day(dayKey(new Date(ts))); d.auto = (d.auto || 0) + 1;
}
function countPrompt(S, prompt, ts) {
  if (S.auto || S.sub) return countAuto(S, prompt, ts);
  const d = new Date(ts);
  A.prompts++; S.prompts++;
  if (!S.p0 && !prompt.startsWith('/') && prompt.length >= 25) S.p0 = hash(prompt.replace(/\s+/g, ' ').trim().slice(0, 60).toLowerCase());
  scoreCands(S, prompt, ts);
  day(dayKey(d)).prompts++;
  A.hours[d.getHours()]++;
  A.weekdays[d.getDay()]++;
  const words = scorePrompt(A, prompt);
  if (S.textPrompts < 3) { S.text += ' ' + prompt.slice(0, 1500); S.textPrompts++; }
  const snippet = prompt.replace(/\s+/g, ' ').slice(0, 160);
  if (!A.firstPrompt || ts < A.firstPrompt.ts) A.firstPrompt = { ts, text: snippet, project: projectName(S.cwd), src: S.kind };
  if (!A.longestPrompt || words > A.longestPrompt.words) A.longestPrompt = { ts, words };
}
function noteFile(fp, writes) {
  const lang = langOf(fp);
  if (lang) inc(A.langs, lang, writes ? 3 : 1);
  if (writes && fileSet.size < 200000) fileSet.add(fp);
}
function noteCommand(cmd) {
  if (typeof cmd !== 'string') return;
  if (/\bgit\b[^\n]*\bcommit\b/.test(cmd)) A.gitCommits++;
  if (/\bgit\b[^\n]*\bpush\b/.test(cmd)) A.gitPushes++;
}
function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
function finishSession(S) {
  const s = src(S.kind);
  s.autoPrompts = (s.autoPrompts || 0) + S.autoPrompts;
  s.agentMin = (s.agentMin || 0) + S.agentMs / 60000;
  if (S.start) { if (!s.firstTs || S.start < s.firstTs) s.firstTs = S.start; if (S.end > s.lastTs) s.lastTs = S.end; }
  s.tokens += S.tokens;
  if (S.sub) { if (S.start) s.subSessions++; if (S.delegated) s.delegated++; return; }
  if (!S.start) return;
  s.sessions++; s.prompts += S.prompts; s.msgs += S.msgs; s.activeMin += S.activeMs / 60000;
  for (const k of S.days) day(k).sessions++;
  A.sessions.push({
    src: S.kind, project: projectName(S.cwd) || S.fallbackProject || null, start: S.start, end: S.end,
    activeMin: Math.round(S.activeMs / 60000), prompts: S.prompts, msgs: S.msgs, tokens: S.tokens,
    entry: S.entry, cat: categorize(S.text), weekday: new Date(S.start).getDay(), modelHint: S.modelHint || null,
    auto: S.autoPrompts, agentMin: Math.round(S.agentMs / 60000), p0: S.p0 || undefined,
    ...(S.kind === 'antigravity' ? { agIn: S.agIn, agOut: S.agOut, agEnum: S.agEnum } : {}),
  });
}

// ---------- line readers ----------
function eachLine(buf, fn) {
  let start = 0;
  for (;;) {
    const nl = buf.indexOf(10, start);
    const end = nl === -1 ? buf.length : nl;
    if (end > start) fn(buf.subarray(start, end));
    if (nl === -1) break;
    start = nl + 1;
  }
}
function readStreamLines(file, fn) {
  const fd = fs.openSync(file, 'r');
  const CHUNK = 1 << 22, buf = Buffer.allocUnsafe(CHUNK);
  let carry = null, pos = 0;
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, CHUNK, pos);
      if (n <= 0) break;
      pos += n;
      let data = buf.subarray(0, n);
      if (carry) { data = Buffer.concat([carry, data]); carry = null; }
      let start = 0;
      for (;;) {
        const nl = data.indexOf(10, start);
        if (nl === -1) { carry = Buffer.from(data.subarray(start)); break; }
        if (nl > start) fn(data.subarray(start, nl));
        start = nl + 1;
      }
    }
    if (carry && carry.length) fn(carry);
  } finally { fs.closeSync(fd); }
}

// =====================================================================================
// Claude Code
// =====================================================================================
function humanText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return null;
  const parts = [];
  for (const b of content) {
    if (!b) continue;
    if (b.type === 'tool_result') return null;
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text);
  }
  if (!parts.length) return null;
  const human = parts.filter(t => !t.trimStart().startsWith('<system-reminder>'));
  return human.length ? human.join('\n') : null;
}
const PREFIX = Buffer.from('{"type":"');

// A resumed Claude session copies earlier lines (same uuid) into a new file; count each line once per project.
let seenUuids = new Set(), uuidScope = null;
function claudeFile(entry) {
  const scope = path.dirname(entry.p).split(/[\\/]projects[\\/]/).pop().split(/[\\/]/)[0];
  if (scope !== uuidScope) { seenUuids = new Set(); uuidScope = scope; }
  const S = newSession('claude', entry);
  S.fallbackProject = entry.p.split(/[\\/]projects[\\/]/)[1]?.split(/[\\/]/)[0]?.replace(/^-(Users|home)-[^-]+-?/, '') || null;
  readStreamLines(entry.p, line => claudeLine(line, S));
  finishSession(S);
}
const CLAUDE_NOISE = ['<local-command', 'Caveat:', '<bash-stdout', '<bash-stderr', '<user-memory'];
const CLAUDE_AUTO = ['<task-notification', '<side-sessions-event', '<ci-monitor-event', 'This session is being continued', '<scheduled-task', '<channel'];
function claudeLine(line, S) {
  if (line.length > 12 && line.compare(PREFIX, 0, PREFIX.length, 0, PREFIX.length) === 0) {
    const head = line.subarray(9, 24).toString('latin1');
    if (!head.startsWith('user"') && !head.startsWith('assistant"')) return;
  }
  const s = line.toString('utf8');
  const ui = s.indexOf('"uuid":"');
  if (ui !== -1) { const u = s.slice(ui + 8, ui + 44); if (seenUuids.has(u)) return; seenUuids.add(u); }
  if (s.includes('"tool_result"') && !s.includes('"type":"assistant"')) {
    const i = s.lastIndexOf('"timestamp":"');
    if (i !== -1) touch(S, Date.parse(s.slice(i + 13, i + 37)), null);
    if (s.includes('[Request interrupted by user')) A.interrupts++;
    return;
  }
  let o;
  try { o = JSON.parse(s); } catch { return; }
  if (o.type !== 'user' && o.type !== 'assistant') return;
  const ts = Date.parse(o.timestamp);
  if (!ts) return;
  if (!S.cwd && o.cwd) S.cwd = o.cwd;
  if (!S.entry && o.entrypoint) S.entry = o.entrypoint;
  if (!touch(S, ts, o.type === 'user' ? 'prompt' : 'msg')) return;
  if (o.version && !S.sub) A.versions['claude:' + o.version] = 1;

  if (o.type === 'assistant') {
    const m = o.message || {};
    const model = m.model;
    if (!model || model === '<synthetic>') return;
    const id = m.id || o.uuid;
    const first = !seenMsgIds.has(id);
    if (first) {
      seenMsgIds.add(id);
      const u = m.usage || {};
      addModelUsage(S, model, { input: u.input_tokens, output: u.output_tokens, cacheRead: u.cache_read_input_tokens, cacheWrite: u.cache_creation_input_tokens,
        cacheWrite1h: u.cache_creation?.ephemeral_1h_input_tokens || 0, fast: u.speed === 'fast' }, ts);
      A.webSearches += u.server_tool_use?.web_search_requests || 0;
      countReply(S, model, ts);
    }
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type === 'text' && typeof b.text === 'string') {
        if (!first && b.text.length < 5) continue;
        scoreReply(A, b.text);
      } else if (b.type === 'tool_use') {
        const name = b.name || 'unknown';
        const inp = b.input || {};
        if (name.startsWith('mcp__')) { inc(A.mcp, name.split('__')[1] || 'mcp'); addTool(S, 'MCP'); }
        else addTool(S, name);
        if (name === 'Skill' && inp.skill) inc(A.skills, String(inp.skill).replace(/^\//, ''));
        if (name === 'Read' || name === 'Bash') noteSkillPaths(inp.file_path || inp.command);
        if (!/^(Bash|Read|Edit|Write|MultiEdit|Grep|Glob|LS|TodoWrite|NotebookEdit)$/.test(name) && !name.startsWith('mcp__')) inc(A.notable, name);
        if (name === 'Task' || name === 'Agent') { A.subagentsSpawned++; inc(A.agentTypes, inp.subagent_type || 'general-purpose'); }
        if (name === 'WebFetch') A.webFetches++;
        if (name === 'WebSearch') A.webSearches++;
        if (name === 'TodoWrite') A.todoUpdates++;
        if (name === 'Bash') noteCommand(inp.command);
        const fp = inp.file_path || inp.notebook_path || inp.path;
        if (typeof fp === 'string' && /^(Edit|Write|MultiEdit|NotebookEdit|Read)$/.test(name)) noteFile(fp, name !== 'Read');
        if (name === 'Write' && typeof inp.content === 'string') A.linesWritten += inp.content.split('\n').length;
        if (name === 'Edit' && typeof inp.new_string === 'string') A.linesWritten += inp.new_string.split('\n').length;
      }
    }
    return;
  }

  if (o.isCompactSummary) { countAuto(S, '', ts); return; }
  if (o.isMeta || o.isVisibleInTranscriptOnly) return;
  const content = o.message?.content;
  if (!S.sub && Array.isArray(content)) for (const b of content) if (b?.type === 'image') A.screenshots++;
  const text = humanText(content);
  if (text == null) return;
  const t = text.trim();
  if (!t) return;
  if (S.sub) { countAuto(S, t, ts); return; }
  if (t.startsWith('[Request interrupted by user')) { A.interrupts++; return; }
  if (CLAUDE_AUTO.some(p => t.startsWith(p))) { countAuto(S, t, ts); return; }
  if (CLAUDE_NOISE.some(p => t.startsWith(p))) return;
  if (o.entrypoint && /^sdk/.test(o.entrypoint)) S.auto = true;
  const pid = o.promptId || o.uuid;
  if (pid && seenPrompts.has(pid + ':' + t.length)) return;
  if (pid) seenPrompts.add(pid + ':' + t.length);
  let prompt = t;
  const cmd = t.match(/<command-name>\s*(\/?[^<\s]+)\s*<\/command-name>/);
  if (cmd) {
    const name = cmd[1].startsWith('/') ? cmd[1] : '/' + cmd[1];
    A.slashPrompts++;
    if (!BUILTIN_SLASH.has(name)) inc(A.slash, name.slice(1));
    const args = t.match(/<command-args>([\s\S]*?)<\/command-args>/);
    prompt = (args ? args[1].trim() : '') || name;
  } else if (t.startsWith('<bash-input>')) {
    prompt = t.replace(/<\/?bash-input>/g, '').trim();
  } else if (t.startsWith('<')) { countAuto(S, t, ts); return; }
  if (o.entrypoint) inc(A.entrypoints, o.entrypoint);
  countPrompt(S, prompt, ts);
}

// =====================================================================================
// Codex
// =====================================================================================
const CODEX_SKIP = ['"payload":{"type":"reasoning"', '"payload":{"type":"function_call_output"', '"payload":{"type":"custom_tool_call_output"',
  '"type":"world_state"', '"type":"compacted"', '"payload":{"type":"exec_command_end"', '"payload":{"type":"exec_command_output_delta"'];
const CODEX_CTX = /^(<|# AGENTS\.md|# Context from my IDE)/;

function codexUserText(t) {
  if (typeof t !== 'string') return null;
  let s = t;
  const req = s.indexOf('## My request for Codex:');
  if (req !== -1) s = s.slice(req + 24);
  s = s.trim();
  if (!s || CODEX_CTX.test(s)) return null;
  return s;
}
function codexText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(b => b && typeof b.text === 'string').map(b => b.text).join('\n');
}
function codexCommand(args) {
  let a = args;
  if (typeof a === 'string') { try { a = JSON.parse(a); } catch { return a; } }
  if (!a || typeof a !== 'object') return '';
  const c = a.cmd ?? a.command;
  return Array.isArray(c) ? c.join(' ') : typeof c === 'string' ? c : '';
}
function codexPatch(patch) {
  if (typeof patch !== 'string') return;
  for (const m of patch.matchAll(/\*\*\* (?:Update|Add) File: ([^\n"\\]+)/g)) noteFile(m[1].trim(), true);
  for (const l of patch.split('\n')) if (l.startsWith('+') && !l.startsWith('+++')) A.linesWritten++;
}

function codexFile(entry) {
  const S = newSession('codex', entry);
  let buf;
  try {
    buf = fs.readFileSync(entry.p);
    if (entry.p.endsWith('.zst')) buf = zlib.zstdDecompressSync(buf, { maxOutputLength: 2 ** 31 - 1 });
  } catch { return; }
  const st = { model: null, prevTotal: -1, prompts: { msg: [], item: [], ev: [] }, replies: { msg: [], item: [], ev: [] } };
  eachLine(buf, line => codexLine(line, S, st));
  // Codex writes the same turn several ways depending on version; keep the richest one, never their sum.
  const pick = o => [o.msg, o.item, o.ev].reduce((a, b) => (b.length > a.length ? b : a));
  for (const { ts, text } of pick(st.prompts)) {
    if (!touch(S, ts, 'prompt')) continue;
    countPrompt(S, text, ts);
  }
  for (const { ts, text, model } of pick(st.replies)) {
    if (!inYear(ts)) continue;
    countReply(S, null, ts);
    if (text) scoreReply(A, text);
  }
  S.modelHint = st.model;
  finishSession(S);
}

function codexLine(line, S, st) {
  const head = line.subarray(0, 160).toString('latin1');
  for (const k of CODEX_SKIP) if (head.includes(k)) {
    const i = head.indexOf('"timestamp":"');
    if (i !== -1) touch(S, Date.parse(head.slice(i + 13, i + 37)), null);
    return;
  }
  let o;
  try { o = JSON.parse(line.toString('utf8')); } catch { return; }
  const ts = Date.parse(o.timestamp);
  const p = o.payload;
  if (!p || typeof p !== 'object') return;
  const t = o.type;
  if (t === 'session_meta') {
    if (p.cwd) S.cwd ||= p.cwd;
    const source = p.source;
    if ((source && typeof source === 'object' && source.subagent) || p.parent_thread_id) S.sub = true;
    if (p.originator === 'Claude Code' || p.originator === 'codex_exec' || source === 'exec') { S.sub = true; S.delegated = true; }
    if (p.originator) S.entry = p.originator;
    if (p.cli_version && !S.sub) A.versions['codex:' + p.cli_version] = 1;
    if (p.model) st.model = p.model;
    return;
  }
  if (!ts) return;
  const isUser = (t === 'response_item' && p.type === 'message' && p.role === 'user') || (t === 'event_msg' && (p.type === 'user_message' || (p.type === 'item_completed' && p.item?.type === 'UserMessage')));
  touch(S, ts, isUser ? 'prompt' : null);
  if (t === 'turn_context') { if (p.cwd) S.cwd ||= p.cwd; if (p.model) st.model = p.model; return; }
  if (t === 'event_msg') {
    const et = p.type;
    if (et === 'token_count') {
      const info = p.info;
      const tot = info?.total_token_usage?.total_tokens;
      if (info && tot != null && tot !== st.prevTotal) {
        st.prevTotal = tot;
        const u = info.last_token_usage || {};
        const cached = u.cached_input_tokens || 0;
        const model = st.model || 'gpt-unknown';
        addModelUsage(S, model, { input: Math.max(0, (u.input_tokens || 0) - cached), output: u.output_tokens || 0, cacheRead: cached }, ts);
        modelRow(model).msgs++; // one model call, comparable with one Claude API message
      }
    } else if (et === 'thread_settings_applied') {
      if (p.thread_settings?.model) st.model = p.thread_settings.model;
    } else if (et === 'user_message') {
      const x = codexUserText(p.message); if (x) st.prompts.ev.push({ ts, text: x });
    } else if (et === 'agent_message') {
      st.replies.ev.push({ ts, text: p.message || '', model: st.model });
    } else if (et === 'turn_aborted') {
      if (p.reason === 'interrupted' && !S.sub) A.interrupts++;
    } else if (et === 'item_completed') {
      const it = p.item || {};
      if (it.type === 'UserMessage') { const x = codexUserText(codexText(it.content)); if (x) st.prompts.item.push({ ts, text: x }); }
      else if (it.type === 'AgentMessage') st.replies.item.push({ ts, text: codexText(it.content), model: st.model });
    }
    return;
  }
  if (t !== 'response_item') return;
  const rt = p.type;
  if (rt === 'message') {
    if (p.role === 'user') {
      const x = codexUserText(codexText(p.content)); if (x) st.prompts.msg.push({ ts, text: x });
      if (!S.sub && Array.isArray(p.content)) for (const b of p.content) if (b?.type === 'input_image') A.screenshots++;
    }
    else if (p.role === 'assistant') st.replies.msg.push({ ts, text: codexText(p.content), model: st.model });
    return;
  }
  if (rt === 'function_call' || rt === 'custom_tool_call' || rt === 'local_shell_call') {
    const name = p.name || (rt === 'local_shell_call' ? 'shell' : 'unknown');
    const ns = p.namespace || '';
    const input = rt === 'custom_tool_call' ? p.input : p.arguments;
    if (ns.startsWith('mcp__') || name.startsWith('mcp__')) { inc(A.mcp, (ns || name).split('__')[1] || 'mcp'); addTool(S, 'MCP'); return; }
    switch (name) {
      case 'exec_command': case 'shell': case 'container.exec': case 'local_shell':
        { addTool(S, 'Bash'); const c = codexCommand(input ?? p.action); noteCommand(c); noteSkillPaths(c); } break;
      case 'exec': {
        const js = String(input || '');
        if (js.includes('apply_patch')) { addTool(S, 'Edit'); codexPatch(js); }
        else { addTool(S, 'Bash'); noteCommand(js); noteSkillPaths(js); }
        break;
      }
      case 'apply_patch': {
        addTool(S, 'Edit');
        let patch = input;
        if (typeof input === 'string' && input.startsWith('{')) { try { patch = JSON.parse(input).input; } catch {} }
        codexPatch(patch);
        break;
      }
      case 'spawn_agent': {
        addTool(S, 'Agent'); A.subagentsSpawned++;
        let a = {}; try { a = JSON.parse(input); } catch {}
        inc(A.agentTypes, a.agent_type || 'codex-agent');
        break;
      }
      case 'update_plan': addTool(S, 'TodoWrite'); A.todoUpdates++; break;
      case 'view_image': addTool(S, 'Read'); break;
      case 'send_message': case 'send_input': case 'followup_task': addTool(S, 'SendMessage'); break;
      case 'write_stdin': case 'wait_agent': case 'wait': case 'close_agent': case 'list_agents': case 'sleep': break; // polling, not a new action
      default: addTool(S, name); inc(A.notable, name);
    }
    return;
  }
  if (rt === 'web_search_call') { addTool(S, 'WebSearch'); A.webSearches++; inc(A.notable, 'WebSearch'); }
}

// =====================================================================================
// Antigravity
// =====================================================================================
const AG_TOOLS = {
  send_message: 'SendMessage', schedule: null, list_permissions: null, ask_permission: null,
  view_file: 'Read', view_file_outline: 'Read', view_code_item: 'Read', run_command: 'Bash', send_command_input: 'Bash', grep_search: 'Grep',
  replace_file_content: 'Edit', multi_replace_file_content: 'Edit', write_to_file: 'Write', list_dir: 'LS', find_by_name: 'Glob',
  search_web: 'WebSearch', read_url_content: 'WebFetch', invoke_subagent: 'Agent', browser_subagent: 'Agent', manage_task: 'TodoWrite',
};
const agModelName = s => String(s).replace(/\s*\(.*?\)\s*/g, ' ').trim() || null;
function agTool(S, name, args) {
  if (!name) return;
  if (name.startsWith('mcp_')) { inc(A.mcp, name.split('_')[1] || 'mcp'); addTool(S, 'MCP'); return; }
  const canon = name in AG_TOOLS ? AG_TOOLS[name] : name;
  if (!canon) return;
  addTool(S, canon);
  if (!(name in AG_TOOLS) || /^(WebSearch|WebFetch|Agent)$/.test(canon)) inc(A.notable, canon);
  if (args && typeof args === 'object') noteSkillPaths(args.AbsolutePath || args.CommandLine);
  if (canon === 'Agent') { A.subagentsSpawned++; inc(A.agentTypes, 'antigravity-subagent'); }
  if (canon === 'WebSearch') A.webSearches++;
  if (canon === 'WebFetch') A.webFetches++;
  if (canon === 'TodoWrite') A.todoUpdates++;
  const a = args && typeof args === 'object' ? args : {};
  if (canon === 'Bash') { noteCommand(a.CommandLine); if (a.Cwd && !S.cwd) S.cwd = a.Cwd; }
  const fp = a.TargetFile || a.AbsolutePath;
  if (typeof fp === 'string') noteFile(fp, canon !== 'Read');
  if (canon === 'Write' && typeof a.CodeContent === 'string') A.linesWritten += a.CodeContent.split('\n').length;
  if (canon === 'Edit') {
    if (typeof a.ReplacementContent === 'string') A.linesWritten += a.ReplacementContent.split('\n').length;
    for (const c of Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : []) if (typeof c?.ReplacementContent === 'string') A.linesWritten += c.ReplacementContent.split('\n').length;
  }
}
function agUserRequest(content) {
  const s = String(content || '');
  const m = s.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  return (m ? m[1] : s.startsWith('<') ? '' : s).replace(/^(@\[[^\]]*\]\s*)+/, '').trim();
}
function agModelHint(S, content) {
  for (const m of String(content || '').matchAll(/`Model Selection` from .*? to (.+?)\. No need/g)) S.modelHint = agModelName(m[1]);
}

function antigravityJsonl(entry) {
  const S = newSession('antigravity', entry);
  if (/antigravity-cli/.test(entry.root || entry.p)) S.auto = true; // headless CLI runs are pipelines
  readStreamLines(entry.p, line => {
    let o; try { o = JSON.parse(line.toString('utf8')); } catch { return; }
    const ts = Date.parse(o.created_at);
    if (!touch(S, ts, o.type === 'USER_INPUT' ? 'prompt' : o.source === 'MODEL' ? 'msg' : null)) return;
    if (o.type === 'USER_INPUT') {
      agModelHint(S, o.content);
      if (S.sub) return;
      const text = agUserRequest(o.content);
      if (text) countPrompt(S, text, ts);
      return;
    }
    if (o.type === 'PLANNER_RESPONSE' && o.source === 'MODEL') {
      countReply(S, null, ts);
      if (typeof o.content === 'string') scoreReply(A, o.content);
    }
    for (const tc of Array.isArray(o.tool_calls) ? o.tool_calls : []) agTool(S, tc.name, tc.args);
  });
  if (entry.db) agTokens(S, entry.db);
  finishSession(S);
}

// Token counts live only in the SQLite store: gen_metadata.data -> 1 { 3: model enum, 4 { 2: input, 3: output } }.
function agTokens(S, dbPath) {
  if (!sqlite) return;
  let db;
  try { db = new sqlite.DatabaseSync(dbPath, { readOnly: true }); } catch { return; }
  const enums = {};
  try {
    for (const r of db.prepare('select data from gen_metadata').iterate()) {
      const g = pbGet(r.data ? Buffer.from(r.data) : null, 1);
      const en = pbGet(g, 3), u = pbGet(g, 4);
      const inp = pbGet(u, 2), out = pbGet(u, 3);
      if (typeof en === 'number') enums[en] = (enums[en] || 0) + 1;
      if (typeof inp === 'number') S.agIn += inp;
      if (typeof out === 'number') S.agOut += out;
    }
  } catch {}
  try { db.close(); } catch {}
  S.agEnum = Object.entries(enums).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
  S.tokens += S.agIn + S.agOut;
  if (S.start) day(dayKey(new Date(S.start))).tokens += S.agIn + S.agOut;
}

// Minimal protobuf reader for Antigravity's SQLite step store (used only when no transcript exists).
function pbFields(b) {
  const out = []; let i = 0;
  const vint = () => { let r = 0, s = 0, c; do { c = b[i++]; r += (c & 0x7f) * 2 ** s; s += 7; } while (c & 0x80 && i < b.length); return r; };
  try {
    while (i < b.length) {
      const k = vint(), f = Math.floor(k / 8), w = k & 7;
      if (!f) return out;
      if (w === 0) out.push([f, vint()]);
      else if (w === 1) i += 8;
      else if (w === 5) i += 4;
      else if (w === 2) { const l = vint(); out.push([f, b.subarray(i, i + l)]); i += l; }
      else return out;
    }
  } catch {}
  return out;
}
const pbGet = (b, f) => { if (!b || typeof b === 'number') return null; for (const [ff, v] of pbFields(b)) if (ff === f) return v; return null; };
const pbStr = v => (v && typeof v !== 'number' ? v.toString('utf8') : null);

function antigravityDb(entry) {
  if (!sqlite) return;
  const S = newSession('antigravity', entry);
  let db;
  if (/antigravity-cli/.test(entry.root || entry.p)) S.auto = true; // headless CLI runs are pipelines
  try { db = new sqlite.DatabaseSync(entry.p, { readOnly: true }); } catch { return; }
  try {
    for (const r of db.prepare('select step_type, metadata, step_payload from steps order by idx').iterate()) {
      const md = r.metadata ? Buffer.from(r.metadata) : null;
      const sec = pbGet(pbGet(md, 1), 1);
      const ts = typeof sec === 'number' ? sec * 1000 : 0;
      const isUser = r.step_type === 14, isReply = r.step_type === 15;
      if (!touch(S, ts, isUser ? 'prompt' : isReply ? 'msg' : null)) continue;
      if (isUser) {
        const text = (pbStr(pbGet(pbGet(r.step_payload ? Buffer.from(r.step_payload) : null, 19), 2)) || '').trim();
        agModelHint(S, text);
        const clean = text.replace(/^(@\[[^\]]*\]\s*)+/, '').trim();
        if (clean && !S.sub) countPrompt(S, clean, ts);
        continue;
      }
      if (isReply) { countReply(S, null, ts); continue; }
      const tool = pbGet(md, 4);
      const tname = pbStr(pbGet(tool, 2));
      if (tname) {
        let args = null; const ta = pbStr(pbGet(tool, 3));
        if (ta) { try { args = JSON.parse(ta); } catch {} }
        agTool(S, tname, args);
      }
    }
  } catch {}
  try { db.close(); } catch {}
  agTokens(S, entry.p);
  finishSession(S);
}

// =====================================================================================
for (const entry of files) {
  try {
    const s = src(entry.src); s.files++; s.bytes += entry.size || 0;
    A.files++; A.bytes += entry.size || 0;
    if (entry.sub) A.subagentFiles++;
    if (entry.src === 'claude') claudeFile(entry);
    else if (entry.src === 'codex') codexFile(entry);
    else if (entry.src === 'antigravity') (entry.kind === 'db' ? antigravityDb : antigravityJsonl)(entry);
  } catch { /* skip unreadable file */ }
  parentPort.postMessage({ progress: 1 });
}
A.filesTouched = fileSet.size;
A.cands = cands;
parentPort.postMessage({ done: A, minuteMaps, agentMap });
