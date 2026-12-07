# How to make a good Wrapped video

These notes are for anyone adapting Claude Wrapped to their own year.

## Keep it short

Aim for 60 to 90 seconds. People watch a vertical story to the end only when it moves. Every slide should land a single number or a single line, so if a slide needs a paragraph to explain, cut it.

A good order:

1. Cover and a one-line hook.
2. The prompt of the year: something funny or frustrated, with the dull details trimmed.
3. Days active, with the streak.
4. Agent-hours (the big number).
5. Top model.
6. Top projects (top 3 is enough).
7. Agent stack: subagents, handoffs, MCP calls, peak parallel agents.
8. Biggest day.
9. The receipts.
10. Value at API prices and top %.
11. Personality.
12. Share card.

## Pace it in bars

The story runs on one fixed tempo. Each slide lasts a whole number of bars (one bar is 4 beats; at 124 BPM that's about 1.94 s):

- 2 bars for a teaser or a single number,
- 3 bars for a number with one line underneath,
- 4 bars for a slide with a list or a typed-out prompt,
- 6 bars at most, and only for the receipts or the personality.

Put cuts on downbeats and big numbers on the first beat of a bar. Use risers before a reveal and an impact on it. Two quiet slides in a row cost viewers.

## Choose the featured prompts

Each build writes `prompt-candidates-<year>.json` next to the output. It holds two shortlists:

- **funny**: frustration, swearing, "why did you do that?!". These work best when short. Trim the middle and keep the punchline: the question and the outrage, not the file names or the stack trace.
- **flex**: long technical briefs. Pick one that shows how you work (parallel agents, a plan, tests, a guard against failure), and trim it to 2 or 3 sentences.

Paste your picks into `featured` in `wrapped.config.json`. They're the only raw prompt text that ends up in the page and the video, so read them once more before posting.

## Cut slides

Cut these first when the story runs long:

- the clock / peak hour,
- languages,
- the per-tool split, unless the tools you used are part of the story,
- long project lists. Keep the top 3.

Merge where you can: put agent-hours and the biggest day on consecutive beats, and value next to top %.

## Pick a song

- Choose a track between 115 and 130 BPM with a clear four-on-the-floor beat. Pop and dance tracks work well, and a drop after about 20 to 30 seconds lines up nicely with the big-number slides.
- Measure the BPM and the time of the first downbeat (most DAWs and online tap-tempo tools will do this). Pass both to the renderer: `--audio song.mp3 --bpm 122 --offset 0.35`.
- Pick the window, not just the start. Find where the chorus (or the drop) begins, count back in bars, and choose `--offset` so the climax slide (the top-% reveal) starts exactly on it. Example at 128 BPM (a bar is 1.875 s): if the climax slide sits at bar 36 and the chorus starts at 75.0 s, start the story 36 bars earlier, at 7.5 s.
- Faster songs shorten every slide. Above ~150 BPM give text-heavy slides (long prompts) an extra bar.
- End on a phrase: `--outro <bars>` sets how long the closing card holds, so the last frame lands on a 4- or 8-bar boundary; the renderer fades the song out over the final two seconds.
- Licensed music is your responsibility. For Instagram Reels and TikTok, render with the built-in track (or muted) and add the song from the app's music library. The platform then handles the licence, and the beat grid still matches if you use the same BPM.

## Render settings for social

| Setting | Value |
|---|---|
| Size | 1080x1920 (9:16) |
| Frame rate | 30 fps |
| Codec | H.264, `yuv420p`, AAC 48 kHz, `+faststart` (the defaults) |
| Quality | `--crf 18` (the default) |
| Length | 60–90 s for Reels and TikTok, at most 60 s for Shorts |

To check one section without rendering everything, use `--from` and `--to` (in seconds).
