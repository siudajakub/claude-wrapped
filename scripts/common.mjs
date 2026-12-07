// Claude Wrapped: helpers shared by the Claude Code scanner and the claude.ai chat export reader.

export const GAP_CAP_MS = 10 * 60 * 1000; // idle gaps longer than this do not count as active time

// Use-case "genres", scored from the first prompts of each session. Words ending in * match as stems.
const cat = (name, words) => [name, new RegExp('(?<![\\p{L}\\p{N}])(' + words.split(/\s+/).filter(Boolean)
  .map(w => w.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*$/, '\\p{L}*').replace(/_/g, ' ')).join('|') + ')(?![\\p{L}\\p{N}])', 'gu')];
export const CATEGORIES = [
  cat('Frontend & UI', 'frontend front-end react next.js nextjs vite tailwind css html ui ux component* komponent* layout* landing_page strona* stron* ekran* widok* makiet* dashboard* panel* przycisk* formularz* responsyw* svelte vue shadcn'),
  cat('Mobile apps', 'flutter dart ios android swift swiftui kotlin xcode apk aplikacj*_mobiln* mobile* telefon* symulator* simulator testflight fcm push*'),
  cat('Backend & APIs', 'backend api* endpoint* fastapi express django flask route* auth* oauth token* webhook* rest graphql server-side serwis* usług* worker* kolejk* queue* microservice*'),
  cat('GIS & geodata', 'gis postgis gdal qgis shapefile geojson geotiff wms wfs mapa* map* mapbox leaflet openlayers warstw* geocod* współrzędn* epsg'),
  cat('Data & databases', 'sql postgres* postgresql sqlite mysql baz*_danych database* migracj*_baz* schema* schemat* etl csv parquet dane danych tabel* index* indeks* zapytani* query s3 bucket* duckdb redis'),
  cat('AI agents & LLMs', 'agent* subagent* llm* prompt* model* claude codex gpt* openai anthropic gemini antigravity mcp embedding* rag skill* asystent* assistant* inference token*'),
  cat('Infra & DevOps', 'serwer* server* ssh docker* kubernetes k8s systemd nginx vps aws azure gcp terraform deploy* wdroż* wdroz* ci cd dns domen* ram swap* oom pamię* pamie* dysk* volume* backup* tls cron kontener* container*'),
  cat('Debugging & incidents', 'bug* error* fix* crash* broken failing traceback exception* debug* błąd* błęd* bled* napraw* nie_działa* nie_dziala* psuje zepsu* wywala* popraw* log* awari* padł* padl*'),
  cat('Testing & QA', 'test* e2e playwright pytest jest vitest review* audit* audyt* qa lint* coverage weryfik* zweryfikuj przetestuj przejrzyj sprawdź_czy'),
  cat('Refactoring & architecture', 'refactor* refaktor* architektur* architecture clean_up cleanup restructure* uporządkuj uporzadkuj uprość monorepo modu* rozbij* przepisz* rewrite* migrat* przenieś przenies'),
  cat('Automation & integrations', 'automat* automation* workflow* n8n zapier integracj* integration* bot* slack discord gmail calendar kalendarz* mail* scrap* harmonogram* scheduled*'),
  cat('Docs & writing', 'readme dokumentacj* docs napisz napisać tekst* opis* post* artyku* copy newsletter linkedin wiadomoś* notatk* raport*'),
  cat('Research & planning', 'research* zbadaj sprawdź sprawdz wyjaśnij wyjasnij dlaczego jak_działa porównaj porownaj compare explain plan* zaplanuj strategi* koszt* cennik* pricing przeanalizuj analiz* propozycj* zaproponuj'),
  cat('Design & media', 'design* logo* figma wideo video* animacj* animation* kolor* color* czcion* font* grafik* obraz* image* zdjęci* photo* ikon* icon* muzyk* music brand* styl*'),
];

export function categorize(text) {
  if (!text) return 'Everything else';
  const t = text.toLowerCase();
  let cat = null, best = 0;
  for (const [name, re] of CATEGORIES) { const m = t.match(re); if (m && m.length > best) { best = m.length; cat = name; } }
  return cat || 'Everything else';
}

export const pad = n => (n < 10 ? '0' + n : '' + n);
export const dayKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const inc = (o, k, n = 1) => { o[k] = (o[k] || 0) + n; };

export function wordCount(s) {
  let n = 0, inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const ws = c === 32 || c === 10 || c === 9 || c === 13;
    if (!ws && !inWord) { n++; inWord = true; } else if (ws) inWord = false;
  }
  return n;
}

export function newAgg() {
  return {
    files: 0, bytes: 0, subagentFiles: 0,
    models: {},               // model -> { msgs, input, output, cacheRead, cacheWrite }
    tools: {}, skills: {}, slash: {}, mcp: {}, agentTypes: {}, langs: {},
    hours: new Array(24).fill(0), weekdays: new Array(7).fill(0),
    days: {},                 // YYYY-MM-DD -> { prompts, msgs, minutes, tokens, sessions }
    sessions: [],
    prompts: 0, promptWords: 0, slashPrompts: 0,
    please: 0, thanks: 0, sorry: 0, swears: 0, pushback: 0, allCaps: 0, questions: 0, wow: 0,
    interrupts: 0, absolutelyRight: 0, greatQuestion: 0, claudeWords: 0, assistantTurns: 0,
    gitCommits: 0, gitPushes: 0, webSearches: 0, webFetches: 0, subagentsSpawned: 0, todoUpdates: 0,
    linesWritten: 0, filesTouched: 0,
    entrypoints: {}, versions: {}, notable: {},
    promptsAuto: 0, promptChars: 0, screenshots: 0, kurwa: 0, swearHits: 0, nieDziala: 0, goOn: 0, shortPrompts: 0, laughs: 0, ultrathink: 0,
    letMe: 0, perfect: 0, checkmarks: 0, agentSorry: 0, youreRight: 0,
    firstPrompt: null, longestPrompt: null,
  };
}

// Counts one human prompt into the aggregate: words, the receipts, questions, and ALL CAPS.
// Returns the prompt's word count.
export function scorePrompt(A, prompt) {
  const words = wordCount(prompt);
  A.promptWords += words;
  const low = prompt.toLowerCase();
  A.promptChars += prompt.length;
  const cnt = re => (low.match(re) || []).length;
  A.kurwa += cnt(/kurw\p{L}*/gu);
  A.swearHits += cnt(/(?<![\p{L}\p{N}])(wtf|ffs|fuck\p{L}*|shit\p{L}*|kurw\p{L}*|kurde|cholera|jprdl|chuj\p{L}*|pierdol\p{L}*|japierdol\p{L}*|wkurw\p{L}*|jeban\p{L}*|zajeb\p{L}*|dojeb\p{L}*)(?![\p{L}\p{N}])/gu);
  A.nieDziala += cnt(/(nie działa|nie dziala|doesn'?t work|not working|dalej nie|nadal nie|wciąż nie|wciaz nie|still broken)/gu);
  A.laughs += cnt(/(?<![\p{L}\p{N}])(xd+|haha\p{L}*|lol|lmao|😂|🤣)/gu);
  A.ultrathink += cnt(/ultrathink|think hard/gu);
  if (words <= 2) A.shortPrompts++;
  if (/^(ok|okej|okay|oki|dalej|tak|yes|go|kontynuuj|continue|działaj|dzialaj|rób|rob|zrób|zrob|next|dawaj|lecimy|jedziemy|leć|lec|śmiało|smialo|git|spoko|zgoda|y)[.!\s]*$/u.test(low.trim())) A.goOn++;
  if (/(?<![\p{L}\p{N}])(please|pls|plz|proszę|prosze|poproszę|poprosze|plis)/u.test(low)) A.please++;
  if (/(?<![\p{L}\p{N}])(thank you|thanks|thx|appreciate it|dzięki|dzieki|dziękuję|dziekuje|dzięks|dziena)/u.test(low)) A.thanks++;
  if (/(?<![\p{L}\p{N}])(sorry|my bad|apologies|przepraszam|sorka|sory|mój błąd)/u.test(low)) A.sorry++;
  if (/(?<![\p{L}\p{N}])(wtf|wth|ffs|fuck\p{L}*|shit\p{L}*|damn\p{L}*|goddamn|ugh+|bruh|kurw\p{L}*|kurde|kurcze|kurczę|cholera|jprdl|chuj\p{L}*|pierdol\p{L}*|japierdol\p{L}*|wkurw\p{L}*)(?![\p{L}\p{N}])/u.test(low)) A.swears++;
  if (/(?<![\p{L}\p{N}])(that'?s wrong|still (not|broken|doesn'?t|isn'?t)|not what i (asked|wanted)|doesn'?t work|try again|you broke|nope|dalej nie|nadal nie|wciąż nie|wciaz nie|nie działa|nie dziala|to nie to|źle|zle|spróbuj jeszcze|zepsułeś|zepsules|nie o to)(?![\p{L}\p{N}])/u.test(low)) A.pushback++;
  if (/(?<![\p{L}\p{N}])(wow|amazing|incredible|perfect|beautiful|love it|nailed it|awesome|insane|świetnie|swietnie|idealnie|zajebiście|zajebiscie|genialnie|petarda|ekstra|mega|super)(?![\p{L}\p{N}])/u.test(low)) A.wow++;
  if (prompt.includes('?')) A.questions++;
  const letters = prompt.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 12 && letters.replace(/[^A-Z]/g, '').length / letters.length > 0.75) A.allCaps++;
  return words;
}

// Counts one Claude reply's text: words and the catchphrases.
export function scoreReply(A, text) {
  A.claudeWords += wordCount(text);
  if (/absolutely right|masz (całkowitą |absolutną |zupełną )?rację/i.test(text)) A.absolutelyRight++;
  if (/you'?re (absolutely |completely |totally )?right|masz rację|masz racje/i.test(text)) A.youreRight++;
  A.letMe += (text.match(/(?<![\p{L}])(let me|sprawdzę|sprawdze|zobaczę|zobacze|teraz sprawdz)/giu) || []).length;
  A.perfect += (text.match(/(?<![\p{L}])(perfect|excellent|świetnie|swietnie|doskonale|idealnie)!/giu) || []).length;
  A.checkmarks += (text.match(/✅/gu) || []).length;
  if (/(?<![\p{L}])(i apologi[sz]e|sorry for|przepraszam)/iu.test(text)) A.agentSorry++;
  if (/great question/i.test(text)) A.greatQuestion++;
}
