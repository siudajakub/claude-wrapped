#!/usr/bin/env node
// Claude Wrapped (multi-source): reads Claude Code, Codex and Antigravity history from this
// computer, from archive folders and, over SSH, from your other machines, and builds one
// Wrapped-style story page. Prompts never leave your machines except as aggregates over SSH.
//
//   node wrapped.mjs [--config wrapped.config.json] [--year 2026] [--name Alex] [--out <dir>] [--no-open] [--local-only]
//
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync, spawn } from 'node:child_process';
import { defaultRoots, listAll, loadSqlite, expand } from './sources.mjs';
import { runScan, mergeAgg, unpackBits, unpackU16, addU16 } from './scan.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SKILL = path.resolve(HERE, '..');
const log = (...a) => process.stderr.write(a.join(' ') + '\n');

// ---------- args & config ----------
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i === -1 ? def : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true); };
const cfgPath = arg('config', null) || (fs.existsSync(path.join(SKILL, 'wrapped.config.json')) ? path.join(SKILL, 'wrapped.config.json') : null);
const CFG = cfgPath ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
const YEAR = Number(arg('year', CFG.year || new Date().getFullYear()));
const OPEN = !argv.includes('--no-open');
const LOCAL_ONLY = argv.includes('--local-only');
const OUT_DIR = path.resolve(expand(String(arg('out', CFG.out || '~/claude-wrapped'))));
await loadSqlite();

// ---------- 1. list sessions everywhere ----------
const localRoots = [...(CFG.local?.defaults === false ? [] : defaultRoots()), ...(CFG.local?.extra || [])];
const remotes = LOCAL_ONLY ? [] : (CFG.remotes || []);
const WORKER_FILES = ['scan.mjs', 'scan-worker.mjs', 'sources.mjs', 'common.mjs'];

function sh(cmd, args, input, { maxBuffer = 1 << 30 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [], err = [];
    p.stdout.on('data', d => out.push(d));
    p.stderr.on('data', d => { err.push(d); for (const l of d.toString().split('\n')) if (l.startsWith('  ')) log(l); });
    p.on('error', reject);
    p.on('close', code => {
      const o = Buffer.concat(out);
      if (code !== 0) reject(new Error(`${cmd} ${args.slice(0, 2).join(' ')} exited ${code}: ${Buffer.concat(err).toString().slice(-500)}`));
      else if (o.length > maxBuffer) reject(new Error('output too large'));
      else resolve(o.toString());
    });
    if (input != null) p.stdin.end(input); else p.stdin.end();
  });
}
const ssh = (r, cmd, input) => sh('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', r.host, cmd], input);
const remoteNode = r => r.node || 'node';
const q = s => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function prepareRemote(r) {
  const buf = execSync(`COPYFILE_DISABLE=1 tar -C ${q(HERE)} -cf - ${WORKER_FILES.join(' ')}`);
  await ssh(r, `mkdir -p ${q(r.dir)} && tar -xf - -C ${q(r.dir)} 2>/dev/null`, buf);
}

const hosts = [{ name: 'local', local: true, roots: localRoots }];
for (const r of remotes) hosts.push({ name: r.host, remote: r, roots: r.roots || defaultRoots() });

log(`Claude Wrapped ${YEAR}: looking for Claude Code, Codex and Antigravity sessions on ${hosts.map(h => h.name === 'local' ? 'this Mac' : h.name).join(', ')}`);
const listed = await Promise.all(hosts.map(async h => {
  try {
    if (h.local) return { h, entries: listAll(h.roots, YEAR) };
    await prepareRemote(h.remote);
    const out = await ssh(h.remote, `cd ${q(h.remote.dir)} && ${remoteNode(h.remote)} scan.mjs list --year ${YEAR} --roots ${q(JSON.stringify(h.roots))}`);
    return { h, entries: JSON.parse(out).entries };
  } catch (e) {
    log(`  ! ${h.name}: ${e.message.split('\n')[0]}`);
    return { h, entries: [], failed: true };
  }
}));

// ---------- 2. dedupe: one copy per session, the most complete one ----------
const best = new Map();
const found = {};
listed.forEach(({ h, entries }, hi) => {
  for (const e of entries) {
    const key = e.src + ':' + e.id;
    (found[h.name] ||= {})[e.src] = (found[h.name][e.src] || 0) + 1;
    const cur = best.get(key);
    if (!cur || e.est > cur.e.est * 1.02 || (e.est >= cur.e.est * 0.98 && hi < cur.hi && e.est >= cur.e.est)) best.set(key, { e, hi, host: h.name });
  }
});
const assigned = Object.fromEntries(hosts.map(h => [h.name, []]));
for (const { e, host } of best.values()) assigned[host].push(e);
for (const [h, c] of Object.entries(found)) log(`  ${h}: found ${Object.entries(c).map(([s, n]) => `${n} ${s}`).join(', ')}; scanning ${assigned[h].length} unique`);
const totalFiles = Object.values(assigned).reduce((a, l) => a + l.length, 0);
const dupes = listed.reduce((a, l) => a + l.entries.length, 0) - totalFiles;
log(`  ${totalFiles} unique session files (${dupes} duplicate copies skipped)`);
if (!totalFiles) { log(`No sessions from ${YEAR} found.`); process.exit(2); }

// ---------- 3. scan ----------
const t0 = Date.now();
const N_MIN = 367 * 1440;
const maps = { claude: new Uint8Array(N_MIN), codex: new Uint8Array(N_MIN), antigravity: new Uint8Array(N_MIN) };
const results = await Promise.all(hosts.map(async h => {
  const list = assigned[h.name];
  if (!list.length) return null;
  try {
    if (h.local) {
      let done = 0, last = 0;
      const r = await runScan(list, YEAR, { onProgress: () => { done++; const p = Math.floor(done / list.length * 10) * 10; if (p > last) { last = p; log(`  this Mac: ${p}%`); } } });
      return { agg: r.agg, maps: r.minuteMaps, agentMap: r.agentMap };
    }
    const out = await ssh(h.remote, `cd ${q(h.remote.dir)} && ${remoteNode(h.remote)} scan.mjs scan --year ${YEAR} --workers ${h.remote.workers || 2}`, JSON.stringify(list));
    const r = JSON.parse(out);
    return { agg: r.agg, maps: Object.fromEntries(Object.entries(r.minuteMaps).map(([k, v]) => [k, unpackBits(v, N_MIN)])), agentMap: r.agentMap ? unpackU16(r.agentMap, N_MIN) : null };
  } catch (e) {
    log(`  ! scan on ${h.name} failed: ${e.message.split('\n')[0]}`);
    return null;
  }
}));
const A = {};
const agentMap = new Uint16Array(N_MIN);
for (const r of results.filter(Boolean)) {
  mergeAgg(A, r.agg);
  if (r.agentMap) addU16(agentMap, r.agentMap);
  for (const k of Object.keys(maps)) { const m = r.maps[k]; if (m) for (let i = 0; i < N_MIN; i++) maps[k][i] |= m[i]; }
}
log(`  scanned in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
A.hours ||= new Array(24).fill(0); A.weekdays ||= new Array(7).fill(0);
A.prompts ||= 0; A.sessions ||= []; A.days ||= {}; A.models ||= {}; A.bySrc ||= {};
if (!A.prompts) { log('No prompts found.'); process.exit(2); }
const wall = new Uint8Array(N_MIN);
for (const m of Object.values(maps)) for (let i = 0; i < N_MIN; i++) wall[i] |= m[i];

// ---------- 4. Antigravity models: the setting persists, so carry it forward in time ----------
const agToId = name => {
  const s = String(name).trim();
  const m = s.match(/^Claude (Opus|Sonnet|Haiku) (\d+)(?:\.(\d+))?/i);
  if (m) return `ag:claude-${m[1].toLowerCase()}-${m[2]}${m[3] ? '-' + m[3] : ''}`;
  return s;
};
{
  const ag = A.sessions.filter(s => s.src === 'antigravity').sort((a, b) => a.start - b.start);
  const enumName = {};
  for (const s of ag) if (s.modelHint && s.agEnum) (enumName[s.agEnum] ||= {})[s.modelHint] = (enumName[s.agEnum][s.modelHint] || 0) + 1;
  const enumBest = Object.fromEntries(Object.entries(enumName).map(([k, v]) => [k, Object.entries(v).sort((a, b) => b[1] - a[1])[0][0]]));
  let cur = null;
  for (const s of ag) {
    const name = s.modelHint || (s.agEnum && enumBest[s.agEnum]) || cur || 'antigravity-unknown';
    if (s.modelHint) cur = s.modelHint;
    const id = agToId(name);
    const row = (A.models[id] ||= { msgs: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    row.msgs += s.msgs || 0; row.input += s.agIn || 0; row.output += s.agOut || 0;
    s.model = name;
  }
}

// ---------- models & value ----------
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);
function prettyModel(id) {
  const raw = String(id).replace(/^ag:/, '');
  const s = raw.replace(/^claude-/, '').replace(/-\d{8}$/, '').replace(/\[.*\]$/, '');
  let m = s.match(/^(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?(?:-|$)/);
  if (m) return { family: m[1], ver: Number(m[2] + '.' + (m[3] || 0)), name: `${cap(m[1])} ${m[2]}${m[3] ? '.' + m[3] : ''}`, maker: 'anthropic' };
  m = s.match(/^(\d+)(?:-(\d))?-(opus|sonnet|haiku)/);
  if (m) return { family: m[3], ver: Number(m[1] + '.' + (m[2] || 0)), name: `${cap(m[3])} ${m[1]}${m[2] ? '.' + m[2] : ''}`, maker: 'anthropic' };
  m = raw.match(/^gpt-oss/i);
  if (m) return { family: 'gpt-oss', ver: 0, name: raw.replace(/^gpt-oss[- ]?/i, 'GPT-OSS ').trim(), maker: 'openai' };
  m = raw.match(/^gpt-(\d+(?:\.\d+)?)(?:-(.+))?$/i);
  if (m) {
    const tail = (m[2] || '').split('-').filter(Boolean).map(cap).join(' ');
    return { family: /mini/i.test(raw) ? 'gpt-mini' : /nano/i.test(raw) ? 'gpt-nano' : 'gpt', ver: Number(m[1]), name: `GPT-${m[1]}${tail ? ' ' + tail : ''}`, maker: 'openai' };
  }
  if (raw === 'gpt-unknown') return { family: 'gpt', ver: 0, name: 'GPT (Codex)', maker: 'openai' };
  m = raw.match(/^gemini[- ](\d+(?:\.\d+)?)(?:[- ](.+))?$/i);
  if (m) return { family: /flash|lite/i.test(raw) ? 'gemini-flash' : 'gemini', ver: Number(m[1]), name: `Gemini ${m[1]}${m[2] ? ' ' + m[2].split(/[- ]/).map(cap).join(' ') : ''}`, maker: 'google' };
  if (raw === 'antigravity-unknown') return { family: 'gemini', ver: 0, name: 'Gemini (Antigravity)', maker: 'google' };
  return { family: 'other', ver: 0, name: raw, maker: 'other' };
}
// USD per million tokens: [input, output, cache read], list prices checked 2026-12-06.
// Anthropic: cache writes 1.25x input (5 min) or 2x input (1 h); fast mode 2x. OpenAI: platform list prices
// (Codex credits are 1 credit = $0.04 per the Codex rate card); prompts over 272K input are not surcharged here.
const OPENAI = [
  [/^gpt-6\.2 astra/, [8, 40, 0.4]], [/^gpt-6(\.\d)? astra/, [10, 50, 1]], [/^gpt-6\.\d terra/, [1, 5, 0.05]],
  [/^gpt-6\.[12] sol/, [2, 10, 0.1]], [/^gpt-6 sol/, [2, 10, 0.2]], [/^gpt-6(\.\d)? luna/, [0.1, 0.5, 0.01]],
  [/^gpt-5\.6 sol/, [5, 30, 0.5]], [/^gpt-5\.6 terra/, [2, 12, 0.2]], [/^gpt-5\.6 luna/, [0.2, 1.2, 0.02]],
  [/^gpt-5\.5/, [5, 30, 0.5]], [/^gpt-5\.4.*mini/, [0.75, 4.5, 0.075]], [/^gpt-5\.4.*nano/, [0.2, 1.25, 0.02]], [/^gpt-5\.4/, [2.5, 15, 0.25]],
  [/^gpt-5\.[23]/, [1.75, 14, 0.175]], [/^gpt-5(\.1)?.*mini/, [0.25, 2, 0.025]], [/^gpt-5(\.1)?.*nano/, [0.05, 0.4, 0.005]], [/^gpt-5/, [1.25, 10, 0.125]],
  [/^gpt-6/, [2, 10, 0.1]], [/^gpt/, [2, 10, 0.1]],
];
function price(pm) {
  const v = pm.ver;
  switch (pm.family) {
    case 'fable': case 'mythos': return v >= 5.2 ? [8, 40, 0.2] : [10, 50, 1];
    case 'opus': return v >= 5.5 ? [4, 20, 0.2] : v >= 4.5 ? [5, 25, 0.5] : [15, 75, 1.5];
    case 'sonnet': return v >= 5.5 ? [2, 10, 0.1] : v >= 5 ? [2, 10, 0.2] : [3, 15, 0.3];
    case 'haiku': return v >= 5.5 ? [0.1, 0.5, 0.01] : v >= 4.5 ? [1, 5, 0.1] : v >= 3.5 ? [0.8, 4, 0.08] : [0.25, 1.25, 0.03];
    case 'gpt-oss': return [0.15, 0.6, 0.15];
    case 'gemini': return [2, 12, 0.2];
    case 'gemini-flash': return [0.3, 2.5, 0.03];
  }
  if (pm.maker === 'openai') { const n = pm.name.toLowerCase(); for (const [re, pr] of OPENAI) if (re.test(n)) return pr; }
  return [3, 15, 0.3];
}
const FAST_MULT = pm => (pm.family === 'opus' && pm.ver >= 4.6 && pm.ver < 4.8 ? 6 : 2);
const modelRows = {};
let usd = 0, usdClaude = 0, tokIn = 0, tokOut = 0, tokCR = 0, tokCW = 0;
for (const [id, m] of Object.entries(A.models)) {
  const pm = prettyModel(id);
  const [pi, po, pr] = price(pm);
  const cw1h = m.cacheWrite1h || 0, cw5m = Math.max(0, (m.cacheWrite || 0) - cw1h);
  let cost = (m.input * pi + m.output * po + m.cacheRead * pr + cw5m * pi * 1.25 + cw1h * pi * 2) / 1e6;
  if (m.fastIn || m.fastOut) cost += (FAST_MULT(pm) - 1) * ((m.fastIn || 0) * pi + (m.fastOut || 0) * po + (m.fastCR || 0) * pr + (m.fastCW || 0) * pi * 1.25) / 1e6;
  usd += cost; tokIn += m.input; tokOut += m.output; tokCR += m.cacheRead; tokCW += m.cacheWrite || 0;
  const r = (modelRows[pm.name] ||= { name: pm.name, family: pm.family, maker: pm.maker, msgs: 0, tokens: 0, output: 0, usd: 0 });
  r.msgs += m.msgs; r.tokens += m.input + m.output + m.cacheRead + (m.cacheWrite || 0); r.output += m.output; r.usd += cost;
  if (/^claude-/.test(id)) usdClaude += cost;
}
const totalMsgs = Object.values(modelRows).reduce((a, r) => a + r.msgs, 0) || 1;
const models = Object.values(modelRows).filter(r => r.msgs > 0).sort((a, b) => b.msgs - a.msgs)
  .map(r => ({ ...r, share: r.msgs / totalMsgs, usd: Math.round(r.usd) }));

// ---------- automated sessions: the same opening prompt in many sessions is a pipeline, not a person ----------
{
  const freq = {};
  for (const s of A.sessions) if (s.p0) freq[s.p0] = (freq[s.p0] || 0) + 1;
  let moved = 0;
  for (const s of A.sessions) {
    if (!s.p0 || freq[s.p0] < (CFG.autoRepeat || 10) || !s.prompts) continue;
    const n = s.prompts, d = new Date(s.start), k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    s.auto = (s.auto || 0) + n; s.prompts = 0; moved += n;
    const bs = A.bySrc[s.src]; if (bs) { bs.prompts -= n; bs.autoPrompts = (bs.autoPrompts || 0) + n; }
    if (A.days[k]) { A.days[k].prompts = Math.max(0, A.days[k].prompts - n); A.days[k].auto = (A.days[k].auto || 0) + n; }
    A.hours[d.getHours()] = Math.max(0, A.hours[d.getHours()] - n);
  }
  A.prompts -= moved; A.promptsAuto = (A.promptsAuto || 0) + moved;
  if (moved) log(`  ${moved} prompts from repeated pipeline openers counted as automated`);
}
const ALIASES = CFG.projectAliases || {};
for (const s of A.sessions) if (s.project && ALIASES[s.project]) s.project = ALIASES[s.project];

// ---------- days, streaks, time ----------
const pad = n => (n < 10 ? '0' + n : '' + n);
const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
// A day counts when you typed at least one prompt; days with only automated runs don't.
const activeDayKeys = Object.keys(A.days).filter(k => A.days[k].prompts > 0).sort();
let longest = 0, run = 0, prev = null, longestEnd = null;
for (const k of activeDayKeys) {
  const d = new Date(k + 'T12:00:00');
  run = prev && Math.round((d - prev) / 864e5) === 1 ? run + 1 : 1;
  if (run > longest) { longest = run; longestEnd = k; }
  prev = d;
}
const activeMinutes = A.sessions.reduce((a, s) => a + s.activeMin, 0);
const Y0 = new Date(YEAR, 0, 1).getTime();
const countMap = m => { let n = 0; for (let i = 0; i < N_MIN; i++) n += m[i]; return n; };
let wallMinutes = 0; const wallByDay = {};
for (let i = 0; i < N_MIN; i++) if (wall[i]) { wallMinutes++; const k = dayKey(new Date(Y0 + i * 60000)); wallByDay[k] = (wallByDay[k] || 0) + 1; }
const tokenDays = activeDayKeys.filter(k => A.days[k].tokens > 0).length || 1;
// Agent-hours: every minute counts once per agent working in it (parallel sessions and subagents add up).
let agentMinutes = 0, peakParallel = 0, peakParallelAt = 0; const agentByDay = {}, peakByDay = {};
for (let i = 0; i < N_MIN; i++) {
  const v = agentMap[i]; if (!v) continue;
  agentMinutes += v;
  const k = dayKey(new Date(Y0 + i * 60000));
  agentByDay[k] = (agentByDay[k] || 0) + v;
  if (v > (peakByDay[k] || 0)) peakByDay[k] = v;
  if (v > peakParallel) { peakParallel = v; peakParallelAt = Y0 + i * 60000; }
}
const bigDayKey = Object.keys(agentByDay).reduce((b, k) => (!b || agentByDay[k] > agentByDay[b] ? k : b), null);
const lastActive = activeDayKeys.at(-1) || null;
const today = dayKey(new Date());
let currentStreak = 0;
if (lastActive && Math.round((new Date(today + 'T12:00:00') - new Date(lastActive + 'T12:00:00')) / 864e5) <= 1) {
  for (let i = activeDayKeys.length - 1, prevD = null; i >= 0; i--) {
    const d = new Date(activeDayKeys[i] + 'T12:00:00');
    if (prevD && Math.round((prevD - d) / 864e5) !== 1) break;
    currentStreak++; prevD = d;
  }
}
const streakOngoing = currentStreak > 0 && currentStreak >= longest;
const biggest = activeDayKeys.reduce((b, k) => (!b || A.days[k].prompts > A.days[b].prompts ? k : b), null);
const sessionsMain = A.sessions.filter(s => s.prompts > 0);
const longestSession = sessionsMain.reduce((b, s) => (!b || s.activeMin > b.activeMin ? s : b), null);
const sortedLens = sessionsMain.map(s => s.activeMin).sort((a, b) => a - b);
const medianSession = sortedLens.length ? sortedLens[Math.floor(sortedLens.length / 2)] : 0;

// ---------- per tool ----------
const SRC_LABEL = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
const bySrc = Object.entries(A.bySrc).map(([k, s]) => {
  const ms = models.filter(m => (k === 'claude' ? m.maker === 'anthropic' : k === 'codex' ? m.maker === 'openai' : false));
  const srcModels = {};
  for (const ss of A.sessions.filter(x => x.src === k)) { const nm = k === 'antigravity' ? (ss.model ? prettyModel(agToId(ss.model)).name : null) : null; if (nm) srcModels[nm] = (srcModels[nm] || 0) + (ss.msgs || 1); }
  const topModel = k === 'antigravity' ? Object.entries(srcModels).sort((a, b) => b[1] - a[1])[0]?.[0] : ms[0]?.name;
  return {
    key: k, label: SRC_LABEL[k] || k, sessions: s.sessions || 0, prompts: s.prompts || 0, autoPrompts: s.autoPrompts || 0, replies: s.msgs || 0, agentHours: Math.round((s.agentMin || 0) / 60),
    hours: Math.round(countMap(maps[k] || new Uint8Array(0)) / 60), tokens: s.tokens || 0, subagents: s.subSessions || 0, delegated: s.delegated || 0,
    first: s.firstTs ? dayKey(new Date(s.firstTs)) : null, last: s.lastTs ? dayKey(new Date(s.lastTs)) : null, topModel: topModel || null,
    topTools: Object.entries(s.tools || {}).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => ({ name, count })),
  };
}).filter(s => s.sessions > 0).sort((a, b) => b.prompts - a.prompts);
const promptsAll = bySrc.reduce((a, s) => a + s.prompts, 0) || 1;
for (const s of bySrc) s.share = s.prompts / promptsAll;
const monthly = Array.from({ length: 12 }, () => ({ claude: 0, codex: 0, antigravity: 0 }));
for (const s of sessionsMain) monthly[new Date(s.start).getMonth()][s.src] += s.prompts;
for (const [k, d] of Object.entries(A.days)) { const m = Number(k.slice(5, 7)) - 1; monthly[m].auto = (monthly[m].auto || 0) + (d.auto || 0); }
for (const k of Object.keys(agentByDay)) { const m = Number(k.slice(5, 7)) - 1; monthly[m].agentHours = Math.round(((monthly[m].agentHours || 0) * 60 + agentByDay[k]) / 60); }

// ---------- projects, use cases, tools ----------
const projMap = {};
for (const s of sessionsMain) {
  const name = s.project || 'unknown';
  const p = (projMap[name] ||= { name, minutes: 0, sessions: 0, prompts: 0, srcs: {} });
  p.minutes += s.activeMin; p.sessions++; p.prompts += s.prompts; p.srcs[s.src] = (p.srcs[s.src] || 0) + s.prompts;
}
const projects = Object.values(projMap).filter(p => p.name !== 'unknown').sort((a, b) => b.minutes - a.minutes || b.prompts - a.prompts);
const caseMap = {};
for (const s of sessionsMain) { const c = (caseMap[s.cat] ||= { name: s.cat, sessions: 0, prompts: 0 }); c.sessions++; c.prompts += s.prompts; }
const caseTotal = sessionsMain.reduce((a, s) => a + s.prompts, 0) || 1;
const useCases = Object.values(caseMap).sort((a, b) => b.prompts - a.prompts).map(c => ({ ...c, share: c.prompts / caseTotal }));
const top = (o, n = 10) => Object.entries(o || {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([name, count]) => ({ name, count }));
const toolTotal = Object.values(A.tools || {}).reduce((a, b) => a + b, 0);
const langTotal = Object.values(A.langs || {}).reduce((a, b) => a + b, 0) || 1;
const langs = top(A.langs, 8).map(l => ({ ...l, share: l.count / langTotal }));

// ---------- percentile (Claude Code only, the benchmark is Anthropic's) ----------
function phi(z) { const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989423 * Math.exp(-z * z / 2); const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return z > 0 ? 1 - p : p; }
const claudeDays = new Set(A.sessions.filter(s => s.src === 'claude' && s.tokens > 0).map(s => dayKey(new Date(s.start)))).size || 1;
const perDayClaude = usdClaude / claudeDays;
// Benchmark: Anthropic's figure for a typical developer (~$13 per active day, 90% under $30), log-normal fit.
const topRaw = perDayClaude > 0 ? (1 - phi((Math.log(perDayClaude) - Math.log(8.33)) / 1.0)) * 100 : 100;
const BUCKETS = [0.001, 0.01, 0.1, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50];
// Rounded up to the next round figure, never down: 0.14% reads as "top 0.25%". Outside the top half, no claim.
const NICE = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 3, 5, 10, 15, 20, 25, 30, 40, 50];
const topPct = usdClaude > 0 ? (NICE.find(x => x >= topRaw) ?? null) : null;

// ---------- personality ----------
const T = A.tools || {};
const builds = (T.Edit || 0) + (T.Write || 0) + (T.MultiEdit || 0) + (T.NotebookEdit || 0);
const reads = (T.Read || 0) + (T.Grep || 0) + (T.Glob || 0) + (T.WebFetch || 0) + (T.WebSearch || 0) + (T.LS || 0);
const hoursTotal = A.hours.reduce((a, b) => a + b, 0) || 1;
const share = (from, to) => { let n = 0; for (let h = from; h !== to; h = (h + 1) % 24) n += A.hours[h]; return n / hoursTotal; };
const sessionsN = Math.max(1, sessionsMain.length);
const activeDaysN = Math.max(1, activeDayKeys.length);
const clamp = x => Math.max(0, Math.min(1, x));
const caseShare = name => (caseMap[name]?.prompts || 0) / caseTotal;
const traits = {
  build: builds / Math.max(1, builds + reads),
  night: share(21, 4),
  early: share(5, 10),
  delegate: clamp((A.subagentsSpawned || 0) / sessionsN / 3),
  marathon: clamp(medianSession / 90),
  polite: clamp(((A.please || 0) + (A.thanks || 0)) / Math.max(1, A.prompts) / 0.25),
  toolsmith: clamp((((T.Skill || 0) + (T.MCP || 0)) / Math.max(1, toolTotal)) / 0.08 + (A.slashPrompts || 0) / Math.max(1, A.prompts) * 2),
  shipper: clamp((A.gitCommits || 0) / activeDaysN / 3),
  research: reads / Math.max(1, builds + reads),
  variety: clamp(projects.length / 25),
  speed: clamp(sessionsN / activeDaysN / 8),
  polyglot: clamp((bySrc.filter(s => s.share >= 0.08).length - 1) / 2),
};
const ARCHETYPES = [
  { key: 'architect', name: 'The Architect', score: traits.build * 0.6 + traits.marathon * 0.4, colors: ['#FF6B35', '#FFD23F'],
    tagline: 'You came to build, and you built a lot.', desc: 'Most of your agent time went into making things: new files, big edits, whole systems. You think in blueprints and let the agents lay the bricks.' },
  { key: 'owl', name: 'The Night Owl', score: traits.night * 1.6, colors: ['#5B2EFF', '#00E5FF'],
    tagline: 'Your best ideas show up after dark.', desc: 'A big share of your prompts landed after 9 PM. While everyone else slept, you and your agents were shipping.' },
  { key: 'lark', name: 'The Early Bird', score: traits.early * 1.4, colors: ['#FFB703', '#FF5D8F'],
    tagline: 'Coffee, then Claude.', desc: 'You get your best work done before most people open their laptops. Your mornings are where the magic happens.' },
  { key: 'delegator', name: 'The Delegator', score: traits.delegate * 1.1, colors: ['#00C2A8', '#B4FF39'],
    tagline: 'Why do it alone when you can run a team?', desc: 'You spun up subagents like a manager with an unlimited hiring budget. You run your agents like a team, not a chat.' },
  { key: 'conductor', name: 'The Conductor', score: traits.polyglot * 0.75 + traits.delegate * 0.3, colors: ['#FF4D6D', '#7B2FF7'],
    tagline: 'One prompt, three orchestras.', desc: 'Claude Code, Codex and Antigravity all had a seat in your band. You pick the agent for the job and keep them all playing.' },
  { key: 'shipper', name: 'The Shipper', score: traits.shipper, colors: ['#FF3D71', '#FFC93C'],
    tagline: 'If it is not committed, it did not happen.', desc: 'Your sessions end in commits. You treat your agents as teammates who have to get things out the door.' },
  { key: 'toolsmith', name: 'The Toolsmith', score: traits.toolsmith * 0.9, colors: ['#7B2FF7', '#F72585'],
    tagline: 'You built the tools that build the things.', desc: 'Skills, slash commands, and connectors run your workflow. You have turned your agents into your own custom machine.' },
  { key: 'marathoner', name: 'The Marathoner', score: traits.marathon * 0.85, colors: ['#0EAD69', '#3BCEAC'],
    tagline: 'You do not start a session. You move in.', desc: 'Your sessions run long and deep. Once you pick up a problem, you stay with it until it is done.' },
  { key: 'speedrunner', name: 'The Speedrunner', score: (1 - traits.marathon) * 0.45 + traits.speed * 0.45, colors: ['#FF006E', '#3A86FF'],
    tagline: 'In, done, next.', desc: 'Lots of short, sharp sessions. You know exactly what you want, you ask for it, and you move on.' },
  { key: 'wordsmith', name: 'The Wordsmith', score: caseShare('Writing & content') * 1.8, colors: ['#E63946', '#F1FAEE'],
    tagline: 'Your keyboard has a voice.', desc: 'Scripts, posts, emails, and outlines. Claude was your writing partner more than your coding partner.' },
  { key: 'detective', name: 'The Detective', score: caseShare('Fixing bugs') * 1.8 + traits.research * 0.15, colors: ['#2EC4B6', '#CBF3F0'],
    tagline: 'No bug survives you.', desc: 'You spent the year hunting down what was broken and why. Error messages do not scare you. They tell you where to look.' },
  { key: 'explorer', name: 'The Explorer', score: traits.variety * 0.6 + traits.research * 0.3, colors: ['#FB8500', '#8ECAE6'],
    tagline: 'A new project every time you blink.', desc: 'You bounced across more projects than most people touch in a career. Curiosity is your operating system.' },
  { key: 'diplomat', name: 'The Diplomat', score: traits.polite * 0.8, colors: ['#FF8FAB', '#FFE5EC'],
    tagline: 'Manners, even with machines.', desc: 'You said please and thank you more than almost anyone. When the AI takes over, you are on the safe list.' },
];
const persona = ARCHETYPES.reduce((b, a) => (a.score > b.score ? a : b));
const runnerUp = ARCHETYPES.filter(a => a !== persona).reduce((b, a) => (a.score > b.score ? a : b));
const meanHour = A.hours.reduce((a, n, h) => a + n * h, 0) / hoursTotal;
const code = [
  traits.build >= 0.3 ? 'B' : 'R',
  (A.subagentsSpawned || 0) / sessionsN >= 0.5 ? 'D' : 'S',
  traits.night > traits.early || meanHour >= 15 ? 'O' : 'L',
  medianSession >= 20 ? 'M' : 'Q',
].join('');
const codeLegend = {
  B: ['Builder', 'You write more than you read.'], R: ['Reader', 'You explore before you touch anything.'],
  D: ['Delegator', 'You hand work to subagents.'], S: ['Solo', 'You and the agent, one on one.'],
  O: ['Owl', 'You peak late.'], L: ['Lark', 'You peak early.'],
  M: ['Marathon', 'Long, deep sessions.'], Q: ['Quick', 'Short, sharp sessions.'],
};

// ---------- name ----------
let name = arg('name', CFG.name || null);
if (!name || name === true) {
  try { name = execSync('git config --global user.name', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split(/\s+/)[0]; } catch {}
  if (!name) { try { name = os.userInfo().username; } catch { name = 'You'; } }
  name = cap(String(name));
}

// ---------- assemble ----------
const heat = {};
for (const k of activeDayKeys) heat[k] = A.days[k].prompts || Math.max(1, Math.round((A.days[k].msgs || 0) / 4));
const peakHour = A.hours.indexOf(Math.max(...A.hours));
const fmtHour = h => `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}`;
const clockLabel = peakHour >= 21 || peakHour < 4 ? 'Night Owl' : peakHour < 10 ? 'Early Bird' : peakHour < 13 ? 'Morning Builder' : peakHour < 18 ? 'Afternoon Grinder' : 'Evening Shipper';
const firstDay = activeDayKeys[0] || null;
const coverageGap = firstDay ? Math.round((new Date(firstDay) - new Date(`${YEAR}-01-01`)) / 864e5) : 0;

const fmtN = n => Math.round(n).toLocaleString('en-US');
const subSessions = Object.values(A.bySrc).reduce((a, s) => a + (s.subSessions || 0), 0);
const promptsAuto = A.promptsAuto || 0;
const BASIC = /^(Bash|Read|Edit|Write|MultiEdit|Grep|Glob|LS|TodoWrite|NotebookEdit|MCP|Skill|SendMessage|unknown|ToolSearch|Agent|Task)$/;
const receipts = [
  { key: 'agentHours', label: 'agent-hours of work', value: Math.round(agentMinutes / 60) },
  { key: 'linesWritten', label: 'lines of code written by your agents', value: A.linesWritten || 0 },
  { key: 'commits', label: 'git commits', value: A.gitCommits || 0 },
  { key: 'subagents', label: 'subagents spawned', value: (A.subagentsSpawned || 0) + subSessions > 0 ? Math.max(A.subagentsSpawned || 0, subSessions) : 0 },
  { key: 'letMe', label: 'times an agent said "Let me…"', value: A.letMe || 0 },
  { key: 'youreRight', label: '"You\'re absolutely right" (or "masz rację")', value: A.youreRight || 0 },
  { key: 'goOn', label: 'one-word "ok / dalej / kontynuuj" prompts', value: A.goOn || 0 },
  { key: 'kurwa', label: 'swear words aimed at machines', value: A.swearHits || 0, sub: A.kurwa ? `${fmtN(A.kurwa)} of them start with "kurw"` : null },
  { key: 'nieDziala', label: '"nie działa" / "still broken"', value: A.nieDziala || 0 },
  { key: 'screenshots', label: 'screenshots pasted', value: A.screenshots || 0 },
  { key: 'interrupts', label: 'times you hit Esc mid-answer', value: A.interrupts || 0 },
  { key: 'checkmarks', label: '✅ emojis from agents', value: A.checkmarks || 0 },
  { key: 'perfect', label: '"Perfect!" from agents', value: A.perfect || 0 },
  { key: 'webSearches', label: 'web searches', value: A.webSearches || 0 },
  { key: 'chars', label: 'characters you typed', value: A.promptChars || 0 },
].filter(r => r.value > 0);
const mcpClean = Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k) && !/^(ccd_|claude-artifacts$|mcp$)/.test(k)));
const stack = {
  mcp: top(mcpClean, 8).map(x => ({ name: x.name, calls: x.count })),
  mcpCalls: Object.values(mcpClean).reduce((a, b) => a + b, 0),
  skills: top(A.skills, 8).map(x => ({ name: x.name, uses: x.count })),
  skillUses: Object.values(A.skills || {}).reduce((a, b) => a + b, 0),
  subagents: Math.max(A.subagentsSpawned || 0, subSessions), delegations: A.bySrc.codex?.delegated || 0,
  agentTypes: top(A.agentTypes, 6),
  notable: top(Object.fromEntries(Object.entries(A.notable || {}).filter(([k]) => !BASIC.test(k))), 8).map(x => ({ name: x.name, calls: x.count })),
};
const featured = CFG.featured || null;
const bigDay = bigDayKey ? { date: bigDayKey, agentHours: Math.round(agentByDay[bigDayKey] / 6) / 10, wallHours: Math.round((wallByDay[bigDayKey] || 0) / 6) / 10,
  sessions: A.days[bigDayKey]?.sessions || 0, prompts: A.days[bigDayKey]?.prompts || 0, peakParallel: peakByDay[bigDayKey] || 0 } : null;
const firstActive = activeDayKeys[0] || null;
const daysSinceStart = firstActive ? Math.round((new Date(today + 'T12:00:00') - new Date(firstActive + 'T12:00:00')) / 864e5) + 1 : 0;

const data = {
  version: 3, year: YEAR, name, generatedAt: new Date().toISOString(),
  coverage: { firstDay, lastDay: activeDayKeys.at(-1) || null, codeFirstDay: firstDay, partial: coverageGap > 45, files: totalFiles, duplicatesSkipped: dupes,
    machines: listed.filter(l => !l.failed && l.entries.length).map(l => l.h.name === 'local' ? 'Mac' : l.h.name), failed: listed.filter(l => l.failed).map(l => l.h.name), chat: false },
  totals: {
    sessions: sessionsMain.length, sessionsTyped: sessionsMain.length, subSessions,
    prompts: A.prompts || 0, promptsTyped: A.prompts || 0, promptsAuto, replies: A.assistantTurns || 0,
    agentHours: Math.round(agentMinutes / 60), wallHours: Math.round(wallMinutes / 60), peakParallel, peakParallelAt: peakParallelAt ? new Date(peakParallelAt).toISOString() : null,
    activeHours: Math.round(wallMinutes / 60), minutes: Math.round(wallMinutes), claudeHours: Math.round(activeMinutes / 60), activeDays: activeDayKeys.length, longestStreak: longest, streakEnd: longestEnd,
    tokens: tokIn + tokOut + tokCR + tokCW, input: tokIn, output: tokOut, cacheRead: tokCR, cacheWrite: tokCW,
    claudeWords: A.claudeWords || 0, promptWords: A.promptWords || 0, linesWritten: A.linesWritten || 0,
    filesTouched: A.filesTouched || 0, subagents: A.subagentsSpawned || 0, commits: A.gitCommits || 0, pushes: A.gitPushes || 0,
    webSearches: A.webSearches || 0, webFetches: A.webFetches || 0, toolCalls: toolTotal, projects: projects.length,
    versions: Object.keys(A.versions || {}).length, medianSessionMin: medianSession, chats: 0, codeSessions: sessionsMain.length,
    delegatedToCodex: A.bySrc.codex?.delegated || 0,
  },
  chat: null,
  sources: bySrc, monthly,
  streak: { days: longest, end: longestEnd, current: currentStreak, ongoing: streakOngoing },
  firstActive, daysSinceStart, stack, featured, bigDay, credit: CFG.credit === false ? null : (CFG.credit || 'github.com/siudajakub'), story: CFG.story || undefined,
  receiptsList: receipts,
  value: { usd: Math.round(usd), usdClaude: Math.round(usdClaude), perActiveDay: Math.round(usd / tokenDays * 100) / 100, perClaudeDay: Math.round(perDayClaude * 100) / 100, topPct, topRaw: Math.round(topRaw * 1e5) / 1e5,
    benchmark: 'Anthropic: about $13 per developer per active day, under $30 for 90% of users' },
  models: models.slice(0, 6),
  projects: projects.slice(0, 6).map(p => ({ name: p.name, hours: Math.round(p.minutes / 6) / 10, sessions: p.sessions, prompts: p.prompts,
    tools: Object.entries(p.srcs).sort((a, b) => b[1] - a[1]).map(([k]) => SRC_LABEL[k]) })),
  skills: top(A.skills, 5), slash: top(A.slash, 5), tools: top(A.tools, 8),
  mcp: top(Object.fromEntries(Object.entries(A.mcp || {}).filter(([k]) => !/^[0-9a-f]{8}-[0-9a-f]{4}/i.test(k) && !/^(ccd_|claude-artifacts$)/.test(k))), 5), agentTypes: top(A.agentTypes, 5),
  langs, useCases: useCases.slice(0, 12),
  clock: { hours: A.hours, peakHour, peakLabel: fmtHour(peakHour), label: clockLabel }, weekdays: A.weekdays,
  heat,
  biggestDay: biggest ? { date: biggest, prompts: A.days[biggest].prompts, hours: Math.round((wallByDay[biggest] || 0) / 6) / 10, claudeHours: Math.round(A.days[biggest].minutes / 6) / 10, sessions: A.days[biggest].sessions } : null,
  longestSession: longestSession ? { project: longestSession.project, minutes: longestSession.activeMin, date: dayKey(new Date(longestSession.start)), prompts: longestSession.prompts, tool: SRC_LABEL[longestSession.src] } : null,
  receipts: {
    absolutelyRight: A.absolutelyRight || 0, greatQuestion: A.greatQuestion || 0, please: A.please || 0, thanks: A.thanks || 0,
    sorry: A.sorry || 0, swears: A.swears || 0, pushback: A.pushback || 0, interrupts: A.interrupts || 0, allCaps: A.allCaps || 0,
    questions: A.questions || 0, wow: A.wow || 0,
  },
  firstPrompt: A.firstPrompt ? { date: dayKey(new Date(A.firstPrompt.ts)), text: A.firstPrompt.text, project: A.firstPrompt.project, tool: SRC_LABEL[A.firstPrompt.src] || null } : null,
  entrypoints: A.entrypoints || {},
  personality: { key: persona.key, name: persona.name, tagline: persona.tagline, desc: persona.desc, colors: persona.colors, runnerUp: runnerUp.name,
    code, legend: code.split('').map(c => ({ letter: c, word: codeLegend[c][0], line: codeLegend[c][1] })),
    traits: [
      { label: 'Builder', value: traits.build }, { label: 'Night owl', value: traits.night },
      { label: 'Delegator', value: traits.delegate }, { label: 'Marathoner', value: traits.marathon },
    ] },
};

// ---------- render ----------
fs.mkdirSync(OUT_DIR, { recursive: true });
const jsonPath = path.join(OUT_DIR, `claude-wrapped-${YEAR}.json`);
fs.writeFileSync(jsonPath, JSON.stringify(data, null, 2));
// Prompt candidates for the featured slide stay in a local side file, never in the shareable page.
fs.writeFileSync(path.join(OUT_DIR, `prompt-candidates-${YEAR}.json`), JSON.stringify({ funny: A.cands?.funny || [], flex: A.cands?.flex || [],
  projects: projects.slice(0, 40).map(p => ({ name: p.name, hours: Math.round(p.minutes / 60), prompts: p.prompts })) }, null, 1));
const tpl = fs.readFileSync(path.join(SKILL, 'assets', 'template.html'), 'utf8');
const html = tpl.replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'));
const htmlPath = path.join(OUT_DIR, `claude-wrapped-${YEAR}.html`);
fs.writeFileSync(htmlPath, html);

const t = data.totals;
log('');
log(`Done. ${t.prompts.toLocaleString()} prompts in ${t.sessions.toLocaleString()} sessions, ${t.activeHours.toLocaleString()} hours, ${t.activeDays} active days, top model ${models[0]?.name || 'n/a'}, personality ${persona.name}.`);
for (const s of bySrc) log(`  ${s.label}: ${s.sessions} sessions, ${s.prompts} prompts, ${s.hours} h, ${s.first} -> ${s.last}`);
if (data.coverage.failed.length) log(`Note: could not read ${data.coverage.failed.join(', ')}.`);
console.log(htmlPath);

if (OPEN) {
  try {
    if (process.platform === 'darwin') spawn('open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else if (process.platform === 'win32') spawn('cmd', ['/c', 'start', '', htmlPath], { detached: true, stdio: 'ignore' }).unref();
    else spawn('xdg-open', [htmlPath], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}
