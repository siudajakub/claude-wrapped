# Claude Wrapped

Your year with coding agents, told like Spotify Wrapped and exported as a vertical video with music.

Claude Wrapped reads the session history that **Claude Code**, **Codex** and **Antigravity** already keep on your machines. It can also read old archives and other computers over SSH. It counts every session once and turns the year into a fast story: agent-hours, your biggest day, the prompt of the year, your top model and projects, the receipts, your personality, and a share card. The story plays in the browser, and `scripts/video.mjs` renders it to a 1080x1920 MP4 with the cuts on the beat.

Everything runs on your own computers. Prompts never leave them.

**[Try the demo in your browser](https://siuda.dev/wrapped)**, with synthetic data and sound.

<p align="center"><img src="docs/screens/hero.jpg" alt="Six slides from the demo story: cover, prompt of the year, agent-hours, agent stack, top percentile and the share card" width="100%"></p>

<details>
<summary><b>All slides</b> (synthetic demo data from <code>examples/demo.json</code>)</summary>

<p><img src="docs/screens/row-2.jpg" alt="Active days calendar, top model, top projects, kinds of work, the prompt that says it all" width="100%"></p>
<p><img src="docs/screens/row-3.jpg" alt="Biggest day, receipts, API value, personality" width="100%"></p>

</details>

## What's in the story

About a minute and a half at 124 BPM, shorter on a faster song. In order:

1. **Cover** with your name and the tools you used.
2. **Prompt of the year**: the funniest thing you typed at an agent, typed out again in a terminal.
3. **Showing up**: every active day on a calendar, and your streak, live if it is still running.
4. **Agent-hours**: how much work your agents did in parallel, next to the hours on your clock.
5. **Top model** and the rest of the lineup.
6. **Top 3 projects**.
7. **Agent stack**: subagents spawned, jobs handed between agents, MCP calls, peak parallel agents.
8. **What you built with it**: the kinds of work, from frontend to infra.
9. **The prompt that says it all**: the one that shows how you drive agents.
10. **Biggest day**, the day with the most agent-hours.
11. **Receipts**: lines written, commits, how often an agent said "you're absolutely right", swear words, pasted screenshots.
12. **The bill you didn't pay** at API list prices, then **how you stack up** against other Claude Code users.
13. **Your personality** and a **share card** you can save as an image.

## Quick start

You need Node 22.15 or newer, plus ffmpeg for the video.

```bash
git clone https://github.com/siudajakub/claude-wrapped && cd claude-wrapped
```

```bash
npm install
```

```bash
cp wrapped.config.example.json wrapped.config.json
```

Edit `wrapped.config.json` (see [Configuration](#configuration)), or skip it to scan only this computer. Then build the story:

```bash
node scripts/wrapped.mjs
```

That writes `~/claude-wrapped/claude-wrapped-<year>.html` and `.json` and opens the page. Turn the sound on and tap through. Then render the video:

```bash
node scripts/video.mjs
```

The video lands next to the JSON as `claude-wrapped-<year>.mp4`.

No history yet? Render the synthetic demo:

```bash
node scripts/video.mjs --json examples/demo.json --out demo.mp4
```

If the video step can't find a browser, install Playwright's headless shell or point `CHROME_PATH` at Chrome:

```bash
npx playwright-core install chromium-headless-shell
```

## What it reads

| Tool | Where | Notes |
|---|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl` (or `$CLAUDE_CONFIG_DIR/projects`) | subagent transcripts included |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` | `rollout-*.jsonl`, plain or `.zst` |
| Antigravity | `~/.gemini/antigravity`, `~/.gemini/antigravity-cli` | transcripts, with the SQLite step store as a fallback and for token counts |

You can add any number of extra folders, for example unpacked backups from an old laptop. You can also add other machines over SSH: the scanner is copied to that machine, runs there, and sends back only aggregates. When the same session turns up in several places (a laptop copy, a server copy, an archive), it's counted once, from the most complete copy.

Claude Code deletes sessions older than 30 days by default. To keep a full year, add this to `~/.claude/settings.json` on every machine:

```json
{ "cleanupPeriodDays": 400 }
```

## Configuration

`wrapped.config.json` is git-ignored. Start from [`wrapped.config.example.json`](wrapped.config.example.json).

| Key | What it does |
|---|---|
| `year` | Year to wrap. Also `--year`. |
| `name` | Name on the cover and the share card. Also `--name`. |
| `out` | Output folder (default `~/claude-wrapped`). Also `--out`. |
| `local.defaults` | `false` skips the default folders on this computer. |
| `local.extra` | Extra folders: `{ "type": "claude" \| "codex" \| "antigravity", "dir": "...", "label": "..." }`. |
| `remotes` | SSH hosts: `{ "host": "my-devbox", "dir": "<scratch dir on that host>", "workers": 2 }`. Optional `node` (path to Node) and `roots` (replaces the default folders on that host). |
| `projectAliases` | Rename or merge projects: `{ "old-folder-name": "shown-name" }`. Two folders mapped to the same name become one project. |
| `featured` | The prompts shown on the "prompt of the year" slides: `{ "funny": {...}, "flex": {...} }`, each `{ "text", "date", "tool", "why" }`. |
| `credit` | Text of the closing credit line (default `siuda.dev/wrapped`), or `false` to hide it. |
| `autoRepeat` | A session whose opening prompt also opens at least this many other sessions counts as a pipeline (default `10`). |

Command-line flags for `wrapped.mjs`: `--config <file>`, `--year`, `--name`, `--out`, `--local-only` (skip SSH hosts), `--no-open`.

Remote hosts need Node 22.15+ (for zstd and `node:sqlite`) and key-based SSH (`BatchMode=yes`). Nothing gets installed on them: the scanner is copied into `dir` and run from there.

### Picking the featured prompts

Every build also writes `~/claude-wrapped/prompt-candidates-<year>.json`, which holds two shortlists of your own prompts: `funny` (frustration, swearing, "why?!") and `flex` (long, technical, many moving parts). Choose one from each, shorten it if you like, and put it under `featured` in your config. This file stays on your computer and never goes into the page or the video.

## The video

```bash
node scripts/video.mjs [--json <file>] [--out <file>] [--size 1080x1920] [--fps 30] [--workers 4] [--crf 18] [--from <s>] [--to <s>] [--audio <file> --bpm <n> [--offset <s>] [--outro <bars>]] [--keep]
```

The template has a render mode (`?render=1`) in which every frame depends only on song time. Headless Chromium seeks to each frame, takes a screenshot and pipes it into ffmpeg. The soundtrack is rendered in the same page with an `OfflineAudioContext`, so picture and sound share one beat grid. Slides last whole bars at a fixed BPM, reveals land on beats and the big numbers hit on downbeats. A full render takes a few minutes on a laptop.

The built-in soundtrack is procedural, so it sounds the same every time and has no licensing issues. To cut the story to your own song instead:

```bash
node scripts/video.mjs --audio song.mp3 --bpm 120 --offset 0.4 --outro 6
```

`--bpm` is the song's tempo, `--offset` is the time in the song, in seconds, where the story starts (put it on a downbeat), and `--outro` is how many bars the closing card holds. See [docs/guidelines.md](docs/guidelines.md) for landing the climax on the chorus. Make sure you have the rights to the music you use. For Instagram or TikTok, it's usually better to render with the built-in track or none at all and add the song inside the app, which keeps the post within the platform's music licence.

[docs/guidelines.md](docs/guidelines.md) has tips on length, pacing, which slides to cut and how to match a song.

## How the numbers are counted

- **Prompts** are the turns you typed, across all three tools. Automated turns are left out: subagent tasks, notifications, scheduled and SDK runs, headless CLI pipelines, and sessions that share an opening prompt with many others (see `autoRepeat`). Briefs that one agent writes to start another session can look typed, so a few may slip through.
- **Sessions** are the sessions you started. Subagent sessions are counted separately, on the agent stack slide.
- **Agent-hours** add up parallel work. For each minute of the year, every session that was working in that minute counts once, subagents included. Silences longer than 10 minutes are cut, and the wait before your own prompt never counts as agent work. **Wall-clock hours** count each minute once, with the same 10-minute cut.
- **Active days** are days on which you typed at least one prompt; days with only automated runs don't count. **Streak** is consecutive active days, and it shows as ongoing when it reaches today. **Biggest day** is the day with the most agent-hours.
- **Value** is what the tokens would have cost at API list prices, checked on 2026-12-06:
  - Anthropic: per-model prices; 5-minute cache writes at 1.25× input, 1-hour cache writes at 2×; fast mode at 2×.
  - OpenAI: platform prices (Codex credit rates convert at 1 credit = $0.04). The long-context surcharge above 272K input tokens is ignored.
  - Google: rough Gemini prices.
  - This isn't what a subscription costs you.
- **Top %** compares your Claude Code spend per active day, at API prices, with Anthropic's published Claude Code figure (about $13 per developer per active day, under $30 for 90% of users), using a log-normal fit. Codex and Antigravity are left out because the benchmark covers Claude Code only. The result is rounded up to the next round figure, never down, and outside the top half the slide is skipped. It's an estimate.
- **Model share** counts model calls: one Claude API message, one Codex `token_count`, one Antigravity planner step. Antigravity records the model only when you change it, so the last known model is carried forward in time.
- Use-case categories and the receipts understand English and Polish.

## Privacy

- Scanning is read-only. Raw prompts are read on the machine where they live, and only aggregates (counts, per-minute activity bits, short candidate snippets) go back over SSH to the machine that builds the story.
- The page shows project folder names and the two featured prompts you chose. The share card shows your top models and projects, but no prompts. Rename anything private with `projectAliases` before you share.
- `wrapped.config.json` and `prompt-candidates-*.json` are git-ignored. Don't commit them.

## Troubleshooting

- **A host is skipped:** run `ssh <host> node --version` and check it reports 22.15 or newer. The scan uses `BatchMode`, so password prompts fail.
- **Numbers look low:** older sessions may have been deleted by the 30-day default. Look for backups and add them under `local.extra`.
- **No Antigravity tokens:** token counts come from `conversations/*.db`, which requires `node:sqlite` (Node 22.15+).
- **Video has no browser:** run `npx playwright-core install chromium-headless-shell`, or set `CHROME_PATH`.
- **Video is too long:** see [docs/guidelines.md](docs/guidelines.md#cut-slides).

## Files

| File | Role |
|---|---|
| `scripts/wrapped.mjs` | Lists sessions on every host, dedupes, scans, merges, computes the stats, writes the JSON and the page |
| `scripts/sources.mjs` | Finds Claude Code, Codex and Antigravity files under the configured roots |
| `scripts/scan.mjs` | `list` / `scan` CLI used locally and over SSH, plus the merge helpers |
| `scripts/scan-worker.mjs` | Parses the three transcript formats |
| `scripts/common.mjs` | Shared scoring rules (categories, receipts, word counts) |
| `scripts/video.mjs` | Renders the story to MP4 |
| `assets/template.html` | Story player, music engine and share card |
| `examples/demo.json` | Synthetic data for trying the template and the video |
| `SKILL.md` | Lets Claude Code run it as a skill (`/claude-wrapped`) |

## Credits

- Original [Claude Wrapped](https://github.com/nateherkai/claude-wrapped) by Nate Herk: the story format, design and personality types.
- Multi-source scanning (Codex, Antigravity, archives, SSH hosts) and the video export by [Jakub Siuda](https://siuda.dev/wrapped).

An unofficial fan project. It isn't affiliated with Anthropic, OpenAI, Google or Spotify.

## License

MIT. See [LICENSE](LICENSE).
