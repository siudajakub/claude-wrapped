---
name: claude-wrapped
description: Use when someone says "claude wrapped", "/claude-wrapped", "my Claude Wrapped", "my year with Claude", "my year in Claude Code/Codex", or asks for a Spotify Wrapped style recap or video of how they used coding agents. Reads Claude Code, Codex and Antigravity history from this computer, archive folders and SSH hosts listed in wrapped.config.json, dedupes sessions by ID, builds a Wrapped-style story page with music and a share card, and can render it to a 1080x1920 MP4 with the cuts on the beat. Nothing is uploaded.
argument-hint: [--year 2026] [--name Alex] [--local-only]
---

# Claude Wrapped

Turns a person's coding-agent history (Claude Code, Codex, Antigravity) into a short Spotify Wrapped style story with music, and optionally an MP4. Everything runs on their machines.

## Run it

1. Check Node (22.15 or newer):

   ```bash
   node --version
   ```

   If it's older, tell them to install the current Node LTS and stop.

2. If `wrapped.config.json` doesn't exist in this skill folder and they mention other machines or backups, help them create it from `wrapped.config.example.json`: add `local.extra` folders for unpacked archives and `remotes` for SSH hosts (key-based SSH, Node 22.15+ on the host). Without a config it scans only this computer.

3. Build the story (it can take a few minutes for big histories; run it in the background if you can):

   ```bash
   node "<this skill folder>/scripts/wrapped.mjs" --no-open [--local-only] [--year 2026] [--name Alex]
   ```

   It prints progress to stderr and the page path to stdout. Output goes to `~/claude-wrapped/` (`--out` changes that).

4. Featured prompts: read `~/claude-wrapped/prompt-candidates-<year>.json` and suggest one `funny` and one `flex` prompt. Trim them to the punchline, show them to the person, and only after they agree, write them under `featured` in `wrapped.config.json` and rebuild. These are the only raw prompts that appear in the page, so the person decides.

5. Video, if they want one:

   ```bash
   npm install --prefix "<this skill folder>"
   ```

   ```bash
   node "<this skill folder>/scripts/video.mjs"
   ```

   The MP4 lands next to the JSON. If no browser is found: `npx playwright-core install chromium-headless-shell`, or set `CHROME_PATH`.

6. Give a short teaser from the JSON (agent-hours, biggest day, top model) without spoiling the personality, plus the page and video paths.

If the history starts late in the year, mention once that Claude Code deletes sessions older than 30 days by default and that `"cleanupPeriodDays": 400` in `~/.claude/settings.json` keeps a full year. Don't change their settings unless they ask.

## Privacy

- Scanning is read-only. Over SSH only aggregates come back.
- The page shows project folder names and the chosen featured prompts. The share card shows top models and projects but no prompts; `projectAliases` renames anything private.
- `wrapped.config.json` and `prompt-candidates-*.json` are private; never commit or upload them.

See `README.md` for the configuration reference and how the numbers are counted, and `docs/guidelines.md` for making a good video.
