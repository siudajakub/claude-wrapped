#!/usr/bin/env node
// Claude Wrapped: render the story to an MP4 (H.264 + AAC) with the music in sync.
//
//   node scripts/video.mjs [--json ~/claude-wrapped/claude-wrapped-2026.json] [--out ~/claude-wrapped/claude-wrapped-2026.mp4]
//                          [--size 1080x1920] [--fps 30] [--workers 4] [--crf 18] [--from 0] [--to <seconds>]
//                          [--audio song.mp3 --bpm 124 [--offset 0.0]]   (your own track: cuts follow its tempo)
//                          [--outro 4]   (bars the closing card holds before the end)
//
// How it works: the template has a deterministic render mode (?render=1). Every frame is a pure function of
// song time, so headless Chromium seeks to t, takes a screenshot, and pipes it to ffmpeg. The soundtrack is
// the same procedural track rendered offline (OfflineAudioContext) in the page, so picture and music share
// one beat grid. Needs: npm install (playwright-core), a Chromium (Playwright cache or Google Chrome), ffmpeg.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const argv = process.argv.slice(2);
const arg = (n, def) => { const i = argv.indexOf('--' + n); return i === -1 ? def : argv[i + 1]; };
const expand = p => (p && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

let chromium;
try { ({ chromium } = await import('playwright-core')); }
catch { console.error('Missing dependency. Run: npm install   (in ' + ROOT + ')'); process.exit(1); }

function findJson() {
  const j = expand(arg('json'));
  if (j) return j;
  const dir = path.join(os.homedir(), 'claude-wrapped');
  const c = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => /^claude-wrapped-\d{4}\.json$/.test(f)).sort() : [];
  if (!c.length) { console.error('No wrapped JSON found. Run node scripts/wrapped.mjs first, or pass --json.'); process.exit(1); }
  return path.join(dir, c[c.length - 1]);
}
function findBrowser() {
  const env = process.env.CHROME_PATH; if (env && fs.existsSync(env)) return env;
  try { const p = chromium.executablePath(); if (p && fs.existsSync(p)) return p; } catch {}
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH || (process.platform === 'darwin' ? path.join(os.homedir(), 'Library/Caches/ms-playwright') : path.join(os.homedir(), '.cache/ms-playwright'));
  const cands = [];
  if (fs.existsSync(cache)) for (const d of fs.readdirSync(cache).sort().reverse()) {
    const base = path.join(cache, d);
    if (d.startsWith('chromium_headless_shell-')) cands.push(...['chrome-headless-shell-mac-arm64/chrome-headless-shell', 'chrome-headless-shell-mac-x64/chrome-headless-shell', 'chrome-headless-shell-linux64/chrome-headless-shell'].map(x => path.join(base, x)));
    if (d.startsWith('chromium-')) cands.push(...['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium', 'chrome-linux64/chrome', 'chrome-linux/chrome'].map(x => path.join(base, x)));
  }
  cands.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  const hit = cands.find(p => fs.existsSync(p));
  if (!hit) { console.error('No Chromium found. Run: npx playwright-core install chromium-headless-shell   (or set CHROME_PATH)'); process.exit(1); }
  return hit;
}
const ffmpeg = process.env.FFMPEG || 'ffmpeg';
if (spawnSync(ffmpeg, ['-version']).status !== 0) { console.error('ffmpeg not found (brew install ffmpeg).'); process.exit(1); }

const jsonPath = findJson();
const data = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
const year = data.year || new Date().getFullYear();
const out = expand(arg('out')) || path.join(path.dirname(jsonPath), `claude-wrapped-${year}.mp4`);
const [W, H] = (arg('size', '1080x1920')).split('x').map(Number);
const FPS = Number(arg('fps', 30));
const CRF = String(arg('crf', 18));
const WORKERS = Math.max(1, Number(arg('workers', Math.min(4, Math.max(1, os.cpus().length - 2)))));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-wrapped-video-'));

// Page = the template with the data inlined (same injection as wrapped.mjs).
const tpl = fs.readFileSync(path.join(ROOT, 'assets', 'template.html'), 'utf8');
const html = tpl.replace('/*__WRAPPED_DATA__*/null', JSON.stringify(data).replace(/</g, '\\u003c'));
const pagePath = path.join(work, 'story.html');
fs.writeFileSync(pagePath, html);
// Your own song: the story runs on the song's tempo, and --offset is where in the song bar 1 starts.
const AUDIO = expand(arg('audio'));
const SONG_BPM = Number(arg('bpm', 0));
const OFFSET = Number(arg('offset', 0));
if (AUDIO && !fs.existsSync(AUDIO)) { console.error('Audio file not found: ' + AUDIO); process.exit(1); }
if (AUDIO && !SONG_BPM) { console.error('--audio needs --bpm <tempo of the song> so slide cuts land on its beats.'); process.exit(1); }
const OUTRO = Number(arg('outro', 0)); // bars the closing card holds; pick it so the video ends on a phrase of the song
const url = pathToFileURL(pagePath).href + '?render=1' + (SONG_BPM ? '&bpm=' + SONG_BPM : '') + (OUTRO ? '&outro=' + OUTRO : '');

const t0 = Date.now();
const log = m => process.stderr.write(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}\n`);
const browser = await chromium.launch({ executablePath: findBrowser(), headless: true, args: ['--autoplay-policy=no-user-gesture-required', '--hide-scrollbars', '--force-color-profile=srgb', '--disable-lcd-text'] });

async function openPage() {
  const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  page.on('pageerror', e => log('page error: ' + e.message));
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.__render, null, { timeout: 30000 });
  await page.evaluate(() => window.__render.ready);
  return page;
}

try {
  const main = await openPage();
  const info = await main.evaluate(() => ({ duration: window.__render.duration, bpm: window.__render.bpm, bars: window.__render.bars, slides: window.__render.slides }));
  const from = Number(arg('from', 0)) * 1000, to = Math.min(info.duration, Number(arg('to', info.duration / 1000)) * 1000);
  const frames = Math.round((to - from) / 1000 * FPS);
  log(`${info.slides.length} slides, ${info.bars} bars at ${info.bpm} BPM, ${(info.duration / 1000).toFixed(1)}s; rendering ${frames} frames at ${W}x${H}@${FPS} with ${WORKERS} workers`);

  // 1. soundtrack
  const wavPath = path.join(work, 'music.wav');
  const durS = (to - from) / 1000;
  if (AUDIO) {
    // Trim the song to the story, fade out over the last two seconds.
    const r = spawnSync(ffmpeg, ['-y', '-loglevel', 'error', '-ss', String(OFFSET + from / 1000), '-i', AUDIO, '-t', String(durS),
      '-af', `afade=t=in:d=0.05,afade=t=out:st=${Math.max(0, durS - 2)}:d=2`, '-ar', '48000', '-ac', '2', wavPath], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('could not read ' + AUDIO);
    log(`using ${path.basename(AUDIO)} at ${SONG_BPM} BPM from ${OFFSET}s`);
  } else {
    const size = await main.evaluate(() => window.__render.audio(48000));
    const CH = 4 << 20, fd = fs.openSync(wavPath, 'w');
    for (let i = 0; i * CH < size; i++) fs.writeSync(fd, Buffer.from(await main.evaluate(([i, CH]) => window.__render.chunk(i, CH), [i, CH]), 'base64'));
    fs.closeSync(fd);
    log(`music rendered (${(size / 1048576).toFixed(1)} MB wav)`);
  }

  // 2. frames, split across pages; each segment encoded on its own, then concatenated
  const per = Math.ceil(frames / WORKERS);
  const pages = [main]; for (let i = 1; i < WORKERS; i++) pages.push(await openPage());
  let done = 0, lastPct = -1;
  const segs = await Promise.all(pages.map(async (page, w) => {
    const a = w * per, b = Math.min(frames, a + per); if (a >= b) return null;
    const seg = path.join(work, `seg${w}.mp4`);
    const ff = spawn(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', CRF, '-pix_fmt', 'yuv420p', '-r', String(FPS), seg], { stdio: ['pipe', 'inherit', 'inherit'] });
    const closed = new Promise((res, rej) => ff.on('close', c => (c === 0 ? res() : rej(new Error('ffmpeg exited ' + c)))));
    const cdp = await page.context().newCDPSession(page);
    for (let f = a; f < b; f++) {
      await page.evaluate(t => window.__render.seek(t), from + f * 1000 / FPS);
      const { data: jpg } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 92, optimizeForSpeed: true });
      if (!ff.stdin.write(Buffer.from(jpg, 'base64'))) await new Promise(r => ff.stdin.once('drain', r));
      done++; const pct = Math.floor(done / frames * 20) * 5; if (pct !== lastPct) { lastPct = pct; log(`frames ${pct}%`); }
    }
    ff.stdin.end(); await closed; return seg;
  }));
  const list = path.join(work, 'list.txt');
  fs.writeFileSync(list, segs.filter(Boolean).map(s => `file '${s}'`).join('\n'));

  // 3. mux
  fs.mkdirSync(path.dirname(out), { recursive: true });
  const mux = spawnSync(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, ...(AUDIO ? [] : ['-ss', String(from / 1000)]), '-i', wavPath,
    '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-t', String((to - from) / 1000), '-movflags', '+faststart', out], { stdio: 'inherit' });
  if (mux.status !== 0) throw new Error('mux failed');
  log(`done: ${out} (${(fs.statSync(out).size / 1048576).toFixed(1)} MB)`);
} finally {
  await browser.close();
  if (!argv.includes('--keep')) fs.rmSync(work, { recursive: true, force: true }); else log('kept work dir ' + work);
}
