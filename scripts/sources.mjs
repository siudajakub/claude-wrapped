// Claude Wrapped (multi-source): finds session transcripts of Claude Code, Codex and Antigravity
// under a set of roots. Read-only. Runs on the Mac and, copied over SSH, on remote devboxes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SRC = ['claude', 'codex', 'antigravity'];

export const expand = p => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p === '~' ? os.homedir() : p);

// Default places each tool keeps its history on a machine.
export function defaultRoots() {
  const claude = process.env.CLAUDE_CONFIG_DIR || '~/.claude';
  return [
    { type: 'claude', dir: `${claude}/projects` },
    { type: 'codex', dir: '~/.codex/sessions' },
    { type: 'codex', dir: '~/.codex/archived_sessions' },
    { type: 'antigravity', dir: '~/.gemini/antigravity' },
    { type: 'antigravity', dir: '~/.gemini/antigravity-cli' },
  ];
}

function walk(dir, visit, depth = 0) {
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) { try { isDir = fs.statSync(p).isDirectory(); } catch { continue; } }
    if (isDir) { if (depth < 12 && e.name !== 'node_modules') walk(p, visit, depth + 1); }
    else visit(p, e.name);
  }
}

const stat = p => { try { return fs.statSync(p); } catch { return null; } };

// Every entry: { src, id, p, size, est, mtime, sub?, ws?, kind? }.
// `id` is stable across machines and archives, so the same session found twice is counted once.
// `est` estimates the uncompressed size, so the most complete copy wins.
export function listRoot(root, year) {
  const dir = expand(root.dir);
  const out = [];
  const minMtime = new Date(year, 0, 1).getTime();
  if (root.type === 'claude') {
    walk(dir, (p, name) => {
      if (!name.endsWith('.jsonl')) return;
      const st = stat(p); if (!st || st.mtimeMs < minMtime) return;
      const base = name.slice(0, -6);
      const sub = /[\\/]subagents[\\/]/.test(p);
      const id = sub ? `${path.basename(path.dirname(path.dirname(p)))}/${base}` : base;
      out.push({ src: 'claude', id, p, size: st.size, est: st.size, mtime: st.mtimeMs, sub });
    });
  } else if (root.type === 'codex') {
    walk(dir, (p, name) => {
      if (!name.startsWith('rollout-') || !/\.jsonl(\.zst)?$/.test(name)) return;
      const st = stat(p); if (!st) return;
      const m = name.match(/^rollout-(\d{4})-\d{2}-\d{2}T[\d-]+-(.+?)\.jsonl(\.zst)?$/);
      if (!m || Number(m[1]) < year) return;
      const zst = !!m[3];
      out.push({ src: 'codex', id: m[2], p, size: st.size, est: zst ? st.size * 7 : st.size, mtime: st.mtimeMs });
    });
  } else if (root.type === 'antigravity') {
    const meta = readAntigravitySummaries(dir);
    const brain = path.join(dir, 'brain');
    const withTranscript = new Set();
    let ents = [];
    try { ents = fs.readdirSync(brain); } catch {}
    for (const id of ents) {
      const logs = path.join(brain, id, '.system_generated', 'logs');
      let p = path.join(logs, 'transcript_full.jsonl');
      let st = stat(p);
      if (!st) { p = path.join(logs, 'transcript.jsonl'); st = stat(p); }
      if (!st || st.mtimeMs < minMtime) continue;
      withTranscript.add(id);
      const m = meta[id] || {};
      const db = path.join(dir, 'conversations', id + '.db');
      out.push({ src: 'antigravity', id, p, size: st.size, est: st.size * 3, mtime: st.mtimeMs, kind: 'jsonl', ws: m.ws, sub: !!m.parent, db: fs.existsSync(db) ? db : undefined });
    }
    // Conversations without a readable transcript: fall back to the SQLite step store.
    let convs = [];
    try { convs = fs.readdirSync(path.join(dir, 'conversations')); } catch {}
    for (const name of convs) {
      if (!name.endsWith('.db')) continue;
      const id = name.slice(0, -3);
      if (withTranscript.has(id)) continue;
      const p = path.join(dir, 'conversations', name);
      const st = stat(p); if (!st || st.mtimeMs < minMtime) continue;
      const m = meta[id] || {};
      out.push({ src: 'antigravity', id, p, size: st.size, est: st.size, mtime: st.mtimeMs, kind: 'db', ws: m.ws, sub: !!m.parent });
    }
  }
  return out;
}

let sqliteMod = null;
export async function loadSqlite() {
  if (sqliteMod !== null) return sqliteMod;
  try {
    const orig = process.emitWarning; process.emitWarning = () => {};
    sqliteMod = await import('node:sqlite');
    process.emitWarning = orig;
  } catch { sqliteMod = false; }
  return sqliteMod;
}

let summariesCache = {};
function readAntigravitySummaries(dir) {
  if (summariesCache[dir]) return summariesCache[dir];
  const out = {};
  const dbp = path.join(dir, 'conversation_summaries.db');
  if (sqliteMod && fs.existsSync(dbp)) {
    try {
      const db = new sqliteMod.DatabaseSync(dbp, { readOnly: true });
      for (const r of db.prepare('select conversation_id, workspace_uris, parent_conversation_id from conversation_summaries').all()) {
        let ws = null;
        const m = String(r.workspace_uris || '').match(/file:\/\/([^"\s,\]]+)/);
        if (m) ws = decodeURIComponent(m[1]);
        out[r.conversation_id] = { ws, parent: r.parent_conversation_id || null };
      }
      db.close();
    } catch {}
  }
  return (summariesCache[dir] = out);
}

export function listAll(roots, year) {
  const all = [];
  for (const r of roots) all.push(...listRoot(r, year).map(e => ({ ...e, root: r.label || r.dir })));
  return all;
}
