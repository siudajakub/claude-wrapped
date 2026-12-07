#!/usr/bin/env node
// Claude Wrapped (multi-source): list or scan session transcripts on this machine.
//
//   node scan.mjs list --year 2026 [--roots '<json>']   -> JSON array of session files (stdout)
//   node scan.mjs scan --year 2026 [--workers 4] < entries.json   -> partial aggregate JSON (stdout)
//
// The orchestrator (wrapped.mjs) runs this locally and, over SSH, on remote machines,
// then merges the partial results. Read-only; prompt text never leaves the aggregate.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { defaultRoots, listAll, loadSqlite } from './sources.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const N_MIN = 367 * 1440;

export function packBits(u8) {
  const out = Buffer.alloc(Math.ceil(u8.length / 8));
  for (let i = 0; i < u8.length; i++) if (u8[i]) out[i >> 3] |= 1 << (i & 7);
  return out.toString('base64');
}
export function unpackBits(b64, n = N_MIN) {
  const b = Buffer.from(b64, 'base64'), out = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (b[i >> 3] & (1 << (i & 7))) out[i] = 1;
  return out;
}

export const packU16 = u16 => zlib.gzipSync(Buffer.from(u16.buffer, u16.byteOffset, u16.byteLength)).toString('base64');
export function unpackU16(b64, n = N_MIN) {
  const b = zlib.gunzipSync(Buffer.from(b64, 'base64'));
  const out = new Uint16Array(n); out.set(new Uint16Array(b.buffer, b.byteOffset, Math.min(n, b.byteLength >> 1)));
  return out;
}
export function addU16(acc, src) { for (let i = 0; i < acc.length; i++) { const v = acc[i] + src[i]; acc[i] = v > 65535 ? 65535 : v; } return acc; }

export function mergeAgg(acc, p) {
  for (const [k, v] of Object.entries(p)) {
    if (typeof v === 'number') acc[k] = (acc[k] || 0) + v;
    else if (k === 'cands') { acc[k] ||= { funny: [], flex: [] }; for (const t of ['funny', 'flex']) acc[k][t] = acc[k][t].concat(v?.[t] || []).sort((a, b) => b.score - a.score).slice(0, 80); }
    else if (Array.isArray(v) && k === 'sessions') acc[k] = (acc[k] || []).concat(v);
    else if (Array.isArray(v)) acc[k] = (acc[k] || new Array(v.length).fill(0)).map((x, i) => x + v[i]);
    else if (k === 'firstPrompt') { if (v && (!acc[k] || v.ts < acc[k].ts)) acc[k] = v; }
    else if (k === 'longestPrompt') { if (v && (!acc[k] || v.words > acc[k].words)) acc[k] = v; }
    else if (k === 'bySrc') {
      acc[k] ||= {};
      for (const [s, row] of Object.entries(v)) {
        const t = (acc[k][s] ||= {});
        for (const [a, b] of Object.entries(row)) {
          if (a === 'firstTs') { if (b && (!t[a] || b < t[a])) t[a] = b; }
          else if (a === 'lastTs') { if (b > (t[a] || 0)) t[a] = b; }
          else if (typeof b === 'number') t[a] = (t[a] || 0) + b;
          else if (b && typeof b === 'object') { const tt = (t[a] ||= {}); for (const [x, y] of Object.entries(b)) tt[x] = (tt[x] || 0) + y; }
        }
      }
    }
    else if (v && typeof v === 'object') {
      acc[k] ||= {};
      for (const [kk, vv] of Object.entries(v)) {
        if (typeof vv === 'number') acc[k][kk] = (acc[k][kk] || 0) + vv;
        else if (vv && typeof vv === 'object') { const t = (acc[k][kk] ||= {}); for (const [a, b] of Object.entries(vv)) t[a] = (t[a] || 0) + b; }
      }
    }
  }
  return acc;
}

// Scans entries with a worker pool. Claude files of one project folder stay in one worker,
// so a message copied into a resumed session is counted once.
export async function runScan(entries, year, { workers, onProgress } = {}) {
  const groups = new Map();
  for (const e of entries) {
    const key = e.src === 'claude' ? 'c:' + path.dirname(e.p).split(/[\\/]projects[\\/]/).pop().split(/[\\/]/)[0] : e.src + ':' + e.id;
    const g = groups.get(key) || { files: [], size: 0 };
    g.files.push(e); g.size += e.est || e.size || 0;
    groups.set(key, g);
  }
  const n = Math.max(1, Math.min(workers || Math.min(8, (os.cpus()?.length || 2) - 1), groups.size || 1));
  const buckets = Array.from({ length: n }, () => ({ files: [], size: 0 }));
  for (const g of [...groups.values()].sort((a, b) => b.size - a.size)) {
    const b = buckets.reduce((m, x) => (x.size < m.size ? x : m));
    b.files.push(...g.files); b.size += g.size;
  }
  const maps = { claude: new Uint8Array(N_MIN), codex: new Uint8Array(N_MIN), antigravity: new Uint8Array(N_MIN) };
  const agentMap = new Uint16Array(N_MIN);
  const parts = await Promise.all(buckets.filter(b => b.files.length).map(b => new Promise((resolve, reject) => {
    const w = new Worker(path.join(HERE, 'scan-worker.mjs'), { workerData: { files: b.files, year } });
    w.on('message', m => {
      if (m.progress) onProgress?.();
      else if (m.done) {
        for (const k of Object.keys(maps)) { const src = m.minuteMaps[k]; for (let i = 0; i < N_MIN; i++) maps[k][i] |= src[i]; }
        addU16(agentMap, m.agentMap);
        resolve(m.done);
      }
    });
    w.on('error', reject);
  })));
  const agg = parts.reduce(mergeAgg, {});
  return { agg, minuteMaps: maps, agentMap };
}

// ---------- CLI ----------
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2);
  const arg = (name, def) => { const i = argv.indexOf('--' + name); return i === -1 ? def : argv[i + 1]; };
  const year = Number(arg('year', new Date().getFullYear()));
  const mode = argv[0];
  await loadSqlite();
  if (mode === 'list') {
    const roots = arg('roots') ? JSON.parse(arg('roots')) : defaultRoots();
    const list = listAll(roots, year);
    process.stdout.write(JSON.stringify({ host: os.hostname(), entries: list }));
  } else if (mode === 'scan') {
    const entries = JSON.parse(fs.readFileSync(0, 'utf8'));
    let done = 0, last = 0;
    const t0 = Date.now();
    const r = await runScan(entries, year, {
      workers: arg('workers') ? Number(arg('workers')) : undefined,
      onProgress: () => { done++; const pct = Math.floor(done / entries.length * 10) * 10; if (pct > last) { last = pct; process.stderr.write(`  ${os.hostname()}: ${pct}%\n`); } },
    });
    process.stderr.write(`  ${os.hostname()}: ${entries.length} files in ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);
    const out = { host: os.hostname(), agg: r.agg, minuteMaps: Object.fromEntries(Object.entries(r.minuteMaps).map(([k, v]) => [k, packBits(v)])), agentMap: packU16(r.agentMap) };
    process.stdout.write(JSON.stringify(out));
  } else {
    process.stderr.write('usage: scan.mjs list|scan --year <y>\n');
    process.exit(2);
  }
}
