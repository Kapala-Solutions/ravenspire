// usage.js — tokenomics engine.
//
// Reads Claude Code transcripts (~/.claude/projects) and OpenAI Codex rollouts
// (~/.codex/sessions) straight from disk, so history is back-filled and no hook
// is required. Each session becomes a "task" with per-model token counts, active
// time and cost, grouped by project folder, then rolled up and turned into
// planning estimates (median / average / P80 per project and task type).
//
// Files are parsed incrementally and keyed by (path, mtime, size) in a local
// SQLite database (~/.ravenspire/ravenspire.db), so only new or changed
// transcripts are re-read, and sessions stay in the history after their source
// transcript is deleted.

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { DatabaseSync } = require('node:sqlite'); // built in from Node 22.5 (no flag from 22.13)
const { extractPromptText, estimateCost } = require('./transcript');

const CACHE_VERSION = 2;
const ACTIVE_GAP_CAP = 5 * 60 * 1000; // idle gaps over 5 min don't count as work
const TOKEN_KEYS = ['input', 'output', 'cacheCreation', 'cacheRead'];
const TASK_TYPES = ['feature', 'bug', 'refactor', 'docs', 'test', 'research', 'other'];

const emptyBucket = () => ({ input: 0, output: 0, cacheCreation: 0, cacheRead: 0, reasoning: 0 });
const bucketTotal = (b) => b.input + b.output + b.cacheCreation + b.cacheRead;

// ---------------------------------------------------------------------------
// Project resolution: always by project folder. Subfolders roll up to the repo
// root, and git worktrees (Orca, `git worktree`, Claude worktrees) roll up to
// their main repo, so one project never splits across its worktrees.
// ---------------------------------------------------------------------------
const projectCache = new Map();

function resolveProject(cwd) {
  if (!cwd) return { root: '', name: '(unknown)' };
  const p = String(cwd).replace(/\\/g, '/').replace(/\/+$/, '');
  if (projectCache.has(p)) return projectCache.get(p);
  const res = resolveProjectUncached(p);
  projectCache.set(p, res);
  return res;
}

function resolveProjectUncached(p) {
  const home = os.homedir().replace(/\\/g, '/').replace(/\/+$/, '');
  if (p.toLowerCase() === home.toLowerCase()) return { root: p, name: '~ (home)' };

  // Orca worktrees: <...>/orca/workspaces/<repo>/<worktree>[/...] — works even
  // after the worktree folder has been deleted.
  let m = p.match(/^(.*\/orca\/workspaces\/([^/]+))\/[^/]+/i);
  if (m) return { root: m[1], name: m[2] };
  // Claude Code worktrees: <repo>/.claude/worktrees/<name>[/...]
  m = p.match(/^(.*)\/\.claude\/worktrees\/[^/]+/i);
  if (m) return { root: m[1], name: path.posix.basename(m[1]) };

  // Walk up looking for .git (dir = repo root, file = worktree pointer).
  let dir = p;
  for (let i = 0; i < 40; i++) {
    const g = dir + '/.git';
    let st = null;
    try { st = fs.statSync(g); } catch { /* not here */ }
    if (st) {
      let root = dir;
      if (st.isFile()) {
        try {
          const ptr = /gitdir:\s*(.+)/.exec(fs.readFileSync(g, 'utf8'));
          if (ptr) {
            const target = path.resolve(dir, ptr[1].trim()).replace(/\\/g, '/');
            const wm = target.match(/^(.*)\/\.git\/worktrees\/[^/]+$/);
            if (wm) root = wm[1];
          }
        } catch { /* keep dir */ }
      }
      if (root.toLowerCase() !== home.toLowerCase()) return { root, name: path.posix.basename(root) };
      break; // a .git in the home dir is not a project
    }
    const parent = path.posix.dirname(dir);
    // posix dirname('C:') is '.', which would escape the drive root into the process cwd
    if (parent === dir || parent === '.' || /^[A-Za-z]:$/.test(parent)) break;
    dir = parent;
  }
  return { root: p, name: path.posix.basename(p) || p };
}

// ---------------------------------------------------------------------------
// Task type: guessed from the first prompt; user overrides live in labels.
// ---------------------------------------------------------------------------
function classify(text) {
  const t = String(text || '').toLowerCase();
  if (!t.trim()) return 'other';
  if (/\b(fix|bug|broken|crash|regression|not working|doesn'?t work|fails?|failing|error|exception|stack ?trace|hotfix)\b/.test(t)) return 'bug';
  if (/\b(refactor|clean ?up|rename|reorgani[sz]e|simplify|restructure|migrate|deprecate|tidy)\b/.test(t)) return 'refactor';
  if (/\b(readme|docs?|documentation|changelog|comment)\b/.test(t)) return 'docs';
  if (/\b(tests?|unit test|coverage|e2e|spec)\b/.test(t)) return 'test';
  if (/\b(review|audit|investigate|explain|why|how (do|does|can|to)|what|analy[sz]e|research|compare|look into|find out|check)\b/.test(t)) return 'research';
  if (/\b(add|implement|build|create|new|feature|support|enable|make|introduce|let'?s make|develop|wire|integrate)\b/.test(t)) return 'feature';
  return 'other';
}

// ---------------------------------------------------------------------------
// Parsers (streaming; cheap substring filters so huge transcripts stay fast)
// ---------------------------------------------------------------------------
function tsOf(line) {
  const i = line.indexOf('"timestamp":"');
  if (i < 0) return NaN;
  return Date.parse(line.slice(i + 13, i + 37));
}

function readLines(file, onLine) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
    rl.on('line', onLine);
    rl.on('close', resolve);
    rl.on('error', reject);
  });
}

// Skips injected context (system reminders, AGENTS.md) and Orca's own housekeeping
// prompts (chat titling, "other chats" digests) so they never name or type a task.
function isRealPrompt(p) {
  return !!p && p.length > 1 && !p.startsWith('<') && !p.startsWith('Caveat:') && !p.startsWith('[Orca:')
    && !p.startsWith('Name this chat') && !p.startsWith('You are working inside Orca')
    && !/AGENTS\.md instructions/.test(p.slice(0, 200));
}

async function parseClaudeFile(file, sessionId, sub) {
  const rec = { source: 'claude', sessionId, sub, cwd: null, start: null, end: null, activeMs: 0, firstPrompt: null, messages: 0, byModel: {} };
  const best = new Map(); // message id -> { model, u } (streaming repeats: keep the max)
  let prev = null;
  await readLines(file, (line) => {
    if (!line) return;
    const ts = tsOf(line);
    if (!isNaN(ts)) {
      if (rec.start == null || ts < rec.start) rec.start = ts;
      if (rec.end == null || ts > rec.end) rec.end = ts;
      if (!sub && prev != null) {
        const d = ts - prev;
        if (d > 0 && d < ACTIVE_GAP_CAP) rec.activeMs += d;
      }
      prev = ts;
    }
    if (!rec.cwd) {
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line);
      if (m) { try { rec.cwd = JSON.parse('"' + m[1] + '"'); } catch { /* ignore */ } }
    }
    if (!sub && !rec.firstPrompt && line.includes('"role":"user"')) {
      try {
        const p = extractPromptText(JSON.parse(line));
        if (isRealPrompt(p)) rec.firstPrompt = p.slice(0, 200);
      } catch { /* skip malformed */ }
    }
    if (line.includes('"usage"') && line.includes('"role":"assistant"')) {
      let e;
      try { e = JSON.parse(line); } catch { return; }
      const msg = e && e.message;
      if (!msg || !msg.usage || !msg.model || msg.model === '<synthetic>') return;
      const id = msg.id || e.uuid;
      const u = {
        input: msg.usage.input_tokens || 0,
        output: msg.usage.output_tokens || 0,
        cacheCreation: msg.usage.cache_creation_input_tokens || 0,
        cacheRead: msg.usage.cache_read_input_tokens || 0,
      };
      const cur = id && best.get(id);
      if (cur) { for (const k of TOKEN_KEYS) cur.u[k] = Math.max(cur.u[k], u[k]); }
      else best.set(id || Symbol(), { model: msg.model, u });
    }
  });
  for (const { model, u } of best.values()) {
    const b = rec.byModel[model] || (rec.byModel[model] = emptyBucket());
    for (const k of TOKEN_KEYS) b[k] += u[k];
    rec.messages++;
  }
  return rec;
}

async function parseCodexFile(file) {
  const rec = { source: 'codex', sessionId: null, sub: false, cwd: null, start: null, end: null, activeMs: 0, firstPrompt: null, messages: 0, byModel: {} };
  let model = 'unknown';
  let prev = null;
  let last = null; // previous cumulative total_token_usage
  await readLines(file, (line) => {
    if (!line) return;
    const ts = tsOf(line);
    if (!isNaN(ts)) {
      if (rec.start == null || ts < rec.start) rec.start = ts;
      if (rec.end == null || ts > rec.end) rec.end = ts;
      if (prev != null) {
        const d = ts - prev;
        if (d > 0 && d < ACTIVE_GAP_CAP) rec.activeMs += d;
      }
      prev = ts;
    }
    const head = line.slice(0, 160);
    if (head.includes('"type":"session_meta"')) {
      try {
        const p = JSON.parse(line).payload || {};
        rec.sessionId = p.session_id || p.id || rec.sessionId;
        if (p.cwd) rec.cwd = p.cwd;
      } catch { /* ignore */ }
    } else if (head.includes('"type":"turn_context"')) {
      try {
        const p = JSON.parse(line).payload || {};
        if (p.model) model = p.model;
        if (!rec.cwd && p.cwd) rec.cwd = p.cwd;
      } catch { /* ignore */ }
    } else if (head.includes('"type":"event_msg"') && line.includes('"type":"token_count"') && line.includes('total_token_usage')) {
      try {
        const info = JSON.parse(line).payload.info;
        const t = info && info.total_token_usage;
        if (!t) return;
        const cur = {
          input: t.input_tokens || 0, cached: t.cached_input_tokens || 0, write: t.cache_write_input_tokens || 0,
          output: t.output_tokens || 0, reasoning: t.reasoning_output_tokens || 0,
        };
        let d = cur;
        if (last) {
          d = { input: cur.input - last.input, cached: cur.cached - last.cached, write: cur.write - last.write, output: cur.output - last.output, reasoning: cur.reasoning - last.reasoning };
          if (Object.values(d).some((v) => v < 0)) d = cur; // counter reset (compaction / new thread)
        }
        last = cur;
        const b = rec.byModel[model] || (rec.byModel[model] = emptyBucket());
        b.cacheRead += d.cached;
        b.cacheCreation += d.write;
        b.input += Math.max(0, d.input - d.cached - d.write);
        b.output += d.output;
        b.reasoning += d.reasoning; // subset of output, tracked separately
        rec.messages++;
      } catch { /* ignore */ }
    } else if (!rec.firstPrompt && head.includes('"type":"response_item"') && line.includes('"role":"user"')) {
      try {
        const c = JSON.parse(line).payload.content;
        const items = Array.isArray(c) ? c : [];
        for (const it of items) {
          const text = it && (it.text || '').trim();
          if (isRealPrompt(text)) { rec.firstPrompt = text.slice(0, 200); break; }
        }
      } catch { /* ignore */ }
    }
  });
  if (!rec.sessionId) rec.sessionId = path.basename(file, '.jsonl');
  return rec;
}

// ---------------------------------------------------------------------------
// File discovery
// ---------------------------------------------------------------------------
async function walk(dir, out, filter) {
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) await walk(full, out, filter);
    else if (e.isFile() && filter(e.name)) out.push(full);
  }
}

async function listClaudeFiles(root) {
  const files = [];
  await walk(root, files, (n) => n.endsWith('.jsonl'));
  const out = [];
  for (const f of files) {
    const rel = path.relative(root, f).split(path.sep);
    if (rel.length === 2) out.push({ file: f, kind: 'claude', sessionId: path.basename(rel[1], '.jsonl'), sub: false });
    else if (rel.length > 2) out.push({ file: f, kind: 'claude', sessionId: rel[1], sub: true });
  }
  return out;
}

async function listCodexFiles(roots) {
  const out = [];
  for (const r of roots) {
    const files = [];
    await walk(r, files, (n) => n.startsWith('rollout-') && n.endsWith('.jsonl'));
    for (const f of files) out.push({ file: f, kind: 'codex' });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Merge file records into tasks and enrich (project, type, cost, primary model)
// ---------------------------------------------------------------------------
const PRICED = /opus|sonnet|haiku|fable/i;

function buildTasks(fileRecs, labels) {
  const bySession = new Map();
  for (const r of fileRecs) {
    const key = r.source + ':' + r.sessionId;
    let t = bySession.get(key);
    if (!t) {
      t = { id: key, source: r.source, sessionId: r.sessionId, cwd: null, start: null, end: null, activeMs: 0, firstPrompt: null, messages: 0, byModel: {} };
      bySession.set(key, t);
    }
    if (!r.sub) { // the main file owns cwd/prompt/active time; subagent files only add tokens
      t.cwd = r.cwd || t.cwd;
      t.firstPrompt = r.firstPrompt || t.firstPrompt;
      t.activeMs += r.activeMs;
    } else if (!t.cwd) t.cwd = r.cwd;
    if (r.start != null && (t.start == null || r.start < t.start)) t.start = r.start;
    if (r.end != null && (t.end == null || r.end > t.end)) t.end = r.end;
    t.messages += r.messages;
    for (const [m, b] of Object.entries(r.byModel)) {
      const tb = t.byModel[m] || (t.byModel[m] = emptyBucket());
      for (const k of [...TOKEN_KEYS, 'reasoning']) tb[k] += b[k] || 0;
    }
  }
  const tasks = [];
  for (const t of bySession.values()) {
    const models = {};
    const tokens = emptyBucket();
    let cost = 0, costKnown = false, costUnknown = false, primary = null, primaryTotal = -1;
    for (const [m, b] of Object.entries(t.byModel)) {
      const total = bucketTotal(b);
      const priced = PRICED.test(m);
      const mc = priced ? estimateCost(b, m) : null;
      if (priced) { cost += mc; costKnown = true; } else costUnknown = true;
      models[m] = { ...b, total, cost: mc };
      for (const k of [...TOKEN_KEYS, 'reasoning']) tokens[k] += b[k];
      if (total > primaryTotal) { primaryTotal = total; primary = m; }
    }
    tokens.total = bucketTotal(tokens);
    if (tokens.total === 0) continue; // nothing consumed (e.g. an aborted start)
    const proj = resolveProject(t.cwd);
    const task = t.firstPrompt || '';
    tasks.push({
      id: t.id, source: t.source, sessionId: t.sessionId,
      project: proj.name, projectRoot: proj.root, cwd: t.cwd,
      task, type: (labels && labels[t.id]) || classify(task), typeAuto: !(labels && labels[t.id]),
      start: t.start, end: t.end, activeMs: Math.round(t.activeMs),
      messages: t.messages, models, primaryModel: primary, tokens,
      cost: costKnown ? Math.round(cost * 10000) / 10000 : null, costPartial: costKnown && costUnknown,
    });
  }
  return tasks;
}

// ---------------------------------------------------------------------------
// Aggregation
// ---------------------------------------------------------------------------
function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

function stats(values) {
  const s = values.filter((v) => v != null && !isNaN(v)).sort((a, b) => a - b);
  if (!s.length) return { median: 0, mean: 0, p80: 0, min: 0, max: 0 };
  const sum = s.reduce((a, b) => a + b, 0);
  return { median: Math.round(percentile(s, 0.5)), mean: Math.round(sum / s.length), p80: Math.round(percentile(s, 0.8)), min: s[0], max: s[s.length - 1] };
}

// tokenMode: 'total' (everything) | 'work' (excludes cache reads, which dominate long sessions)
function tokenValue(tokens, tokenMode) {
  return tokenMode === 'work' ? tokens.total - tokens.cacheRead : tokens.total;
}

const UNTAGGED = '__untagged__';

// Tags are free-form labels the user puts on projects (COMPANY, PERSONAL, ...).
// Returns a cleaned list, or null if the input is not a list of strings.
function normalizeTags(list) {
  if (!Array.isArray(list) || list.some((x) => typeof x !== 'string')) return null;
  const out = [];
  for (const raw of list) {
    const t = raw.replace(/[\u0000-\u001f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
    if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  return out.slice(0, 8);
}

function filterTasks(tasks, q, tags) {
  const from = q.from ? Date.parse(q.from) : null;
  const to = q.to ? Date.parse(q.to) + 86400000 : null; // inclusive day
  return tasks.filter((t) => {
    if (from != null && (t.start == null || t.start < from)) return false;
    if (to != null && (t.start == null || t.start >= to)) return false;
    if (q.source && q.source !== 'all' && t.source !== q.source) return false;
    if (q.project && q.project !== 'all' && t.project !== q.project) return false;
    if (q.tag && q.tag !== 'all') {
      const pt = (tags && tags[t.project]) || [];
      if (q.tag === UNTAGGED) { if (pt.length) return false; }
      else if (!pt.some((x) => x.toLowerCase() === String(q.tag).toLowerCase())) return false;
    }
    return true;
  });
}

function rollup(tasks, tokenMode) {
  const projects = new Map();
  const models = new Map();
  const totals = { tasks: 0, tokens: emptyBucket(), cost: 0, activeMs: 0, work: 0 };
  totals.tokens.total = 0;
  for (const t of tasks) {
    let p = projects.get(t.project);
    if (!p) {
      p = { name: t.project, tasks: 0, tokens: { ...emptyBucket(), total: 0 }, work: 0, cost: 0, costPartial: false, activeMs: 0, models: {}, sources: { claude: 0, codex: 0 }, byType: {}, last: 0 };
      projects.set(t.project, p);
    }
    p.tasks++; totals.tasks++;
    p.activeMs += t.activeMs; totals.activeMs += t.activeMs;
    for (const k of [...TOKEN_KEYS, 'reasoning', 'total']) { p.tokens[k] += t.tokens[k]; totals.tokens[k] += t.tokens[k]; }
    const w = tokenValue(t.tokens, 'work'); p.work += w; totals.work += w;
    if (t.cost != null) { p.cost += t.cost; totals.cost += t.cost; }
    if (t.costPartial || (t.cost == null)) p.costPartial = true;
    p.sources[t.source] = (p.sources[t.source] || 0) + 1;
    p.byType[t.type] = (p.byType[t.type] || 0) + 1;
    p.last = Math.max(p.last, t.end || 0);
    for (const [m, b] of Object.entries(t.models)) {
      const pm = p.models[m] || (p.models[m] = { total: 0, work: 0, cost: 0, tasks: 0 });
      pm.total += b.total; pm.work += b.total - b.cacheRead; pm.tasks++; if (b.cost != null) pm.cost += b.cost;
      const gm = models.get(m) || { model: m, total: 0, work: 0, cost: 0, priced: b.cost != null, tasks: 0, reasoning: 0 };
      gm.total += b.total; gm.work += b.total - b.cacheRead; gm.tasks++; gm.reasoning += b.reasoning || 0; if (b.cost != null) gm.cost += b.cost;
      models.set(m, gm);
    }
  }
  return {
    totals,
    projects: [...projects.values()].sort((a, b) => (tokenMode === 'work' ? b.work - a.work : b.tokens.total - a.tokens.total)),
    models: [...models.values()].sort((a, b) => (tokenMode === 'work' ? b.work - a.work : b.total - a.total)),
  };
}

function estimates(tasks, { tokenMode = 'total', minTokens = 10000 } = {}) {
  const usable = tasks.filter((t) => t.tokens.total >= minTokens);
  const groups = new Map();
  const add = (key, project, type, t) => {
    let g = groups.get(key);
    if (!g) { g = { project, type, items: [] }; groups.set(key, g); }
    g.items.push(t);
  };
  for (const t of usable) { add(t.project + '\u0000' + t.type, t.project, t.type, t); add(t.project + '\u0000*', t.project, 'all', t); }
  const rows = [];
  for (const g of groups.values()) {
    rows.push({
      project: g.project, type: g.type, n: g.items.length,
      tokens: stats(g.items.map((t) => tokenValue(t.tokens, tokenMode))),
      activeMs: stats(g.items.map((t) => t.activeMs)),
      cost: stats(g.items.filter((t) => t.cost != null).map((t) => t.cost)),
    });
  }
  rows.sort((a, b) => a.project.localeCompare(b.project) || (a.type === 'all' ? -1 : b.type === 'all' ? 1 : b.n - a.n));
  return { minTokens, rows };
}

// ---------------------------------------------------------------------------
// Store: scanning, caching, querying
// ---------------------------------------------------------------------------
function createUsageStore(opts = {}) {
  const home = os.homedir();
  const claudeDir = opts.claudeDir || path.join(home, '.claude', 'projects');
  const codexDirs = opts.codexDirs || [path.join(home, '.codex', 'sessions'), path.join(home, '.codex', 'archived_sessions')];
  // Kept outside the app folder: the static file handler serves everything under it,
  // and this data holds project paths and prompt snippets for all your history.
  const dataDir = opts.dataDir || process.env.RAVENSPIRE_DATA || path.join(home, '.ravenspire');
  const dbFile = opts.dbFile || path.join(dataDir, 'ravenspire.db');
  // Pre-SQLite flat files: imported once, then left in place as a backup.
  const legacyDir = path.dirname(dbFile);
  const legacy = {
    cache: opts.cacheFile || path.join(legacyDir, 'usage-cache.json'),
    labels: opts.labelsFile || path.join(legacyDir, 'usage-labels.json'),
    tags: opts.tagsFile || path.join(legacyDir, 'usage-tags.json'),
  };
  const concurrency = opts.concurrency || 3;

  try { fs.mkdirSync(path.dirname(dbFile), { recursive: true }); } catch { /* open will report */ }
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY, mtime_ms REAL NOT NULL, size INTEGER NOT NULL,
      present INTEGER NOT NULL DEFAULT 1,      -- 0 once the transcript is gone; the row is kept
      error TEXT,                              -- set when parsing failed (no usable record)
      source TEXT, session_id TEXT, sub INTEGER, cwd TEXT,
      start_ms REAL, end_ms REAL, active_ms REAL, first_prompt TEXT, messages INTEGER
    );
    CREATE TABLE IF NOT EXISTS file_models (
      path TEXT NOT NULL REFERENCES files(path) ON DELETE CASCADE, model TEXT NOT NULL,
      input INTEGER NOT NULL, output INTEGER NOT NULL, cache_creation INTEGER NOT NULL,
      cache_read INTEGER NOT NULL, reasoning INTEGER NOT NULL,
      PRIMARY KEY (path, model)
    );
    CREATE TABLE IF NOT EXISTS labels (task_id TEXT PRIMARY KEY, type TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS project_tags (
      project TEXT NOT NULL, tag TEXT NOT NULL, pos INTEGER NOT NULL, PRIMARY KEY (project, tag)
    );
  `);
  db.exec('PRAGMA foreign_keys = ON;');

  const tx = (fn) => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch { /* already gone */ } throw e; }
  };
  const getMeta = (k) => { const r = db.prepare('SELECT value FROM meta WHERE key = ?').get(k); return r ? r.value : null; };
  const setMeta = (k, v) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, String(v));

  const stmts = {
    upsertFile: db.prepare(`INSERT INTO files (path, mtime_ms, size, present, error, source, session_id, sub, cwd, start_ms, end_ms, active_ms, first_prompt, messages)
      VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET mtime_ms = excluded.mtime_ms, size = excluded.size, present = 1, error = excluded.error, source = excluded.source,
        session_id = excluded.session_id, sub = excluded.sub, cwd = excluded.cwd, start_ms = excluded.start_ms, end_ms = excluded.end_ms,
        active_ms = excluded.active_ms, first_prompt = excluded.first_prompt, messages = excluded.messages`),
    delModels: db.prepare('DELETE FROM file_models WHERE path = ?'),
    addModel: db.prepare('INSERT INTO file_models (path, model, input, output, cache_creation, cache_read, reasoning) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    setPresent: db.prepare('UPDATE files SET present = ? WHERE path = ?'),
  };

  function saveFile(file, mtimeMs, size, rec, error) {
    stmts.upsertFile.run(file, mtimeMs, size, error || null,
      rec ? rec.source : null, rec ? rec.sessionId : null, rec ? (rec.sub ? 1 : 0) : null, rec ? rec.cwd : null,
      rec ? rec.start : null, rec ? rec.end : null, rec ? rec.activeMs : null, rec ? rec.firstPrompt : null, rec ? rec.messages : null);
    stmts.delModels.run(file);
    if (rec) for (const [m, b] of Object.entries(rec.byModel)) stmts.addModel.run(file, m, b.input || 0, b.output || 0, b.cacheCreation || 0, b.cacheRead || 0, b.reasoning || 0);
  }

  // One-time import of the JSON files this store used before SQLite. Originals are not touched.
  if (!getMeta('imported_json')) {
    const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
    tx(() => {
      const c = read(legacy.cache);
      if (c && c.files) for (const [p, e] of Object.entries(c.files)) saveFile(p, e.mtimeMs, e.size, e.rec || null, e.error);
      const l = read(legacy.labels) || {};
      for (const [id, type] of Object.entries(l)) if (TASK_TYPES.includes(type)) db.prepare('INSERT OR REPLACE INTO labels (task_id, type) VALUES (?, ?)').run(id, type);
      const t = read(legacy.tags) || {};
      for (const [proj, list] of Object.entries(t)) (normalizeTags(list) || []).forEach((tag, i) => db.prepare('INSERT OR IGNORE INTO project_tags (project, tag, pos) VALUES (?, ?, ?)').run(proj, tag, i));
      // a cache written by an older parser stays usable but gets re-parsed where the file still exists
      setMeta('parser_version', c && c.version != null ? c.version : CACHE_VERSION);
      setMeta('imported_json', new Date().toISOString());
    });
  }

  // In-memory mirror of the database; every change below is written through in a transaction.
  const recs = new Map();   // path -> rec (files that parsed)
  const sigs = new Map();   // path -> { mtimeMs, size, present }
  const stale = String(getMeta('parser_version')) !== String(CACHE_VERSION); // re-parse what still exists
  {
    const models = new Map();
    for (const m of db.prepare('SELECT * FROM file_models').all()) {
      let o = models.get(m.path); if (!o) models.set(m.path, o = {});
      o[m.model] = { input: m.input, output: m.output, cacheCreation: m.cache_creation, cacheRead: m.cache_read, reasoning: m.reasoning };
    }
    for (const r of db.prepare('SELECT * FROM files').all()) {
      sigs.set(r.path, { mtimeMs: stale ? -1 : r.mtime_ms, size: r.size, present: !!r.present });
      if (r.source) {
        recs.set(r.path, {
          source: r.source, sessionId: r.session_id, sub: !!r.sub, cwd: r.cwd, start: r.start_ms, end: r.end_ms,
          activeMs: r.active_ms, firstPrompt: r.first_prompt, messages: r.messages, byModel: models.get(r.path) || {},
        });
      }
    }
  }
  const labels = {};
  for (const r of db.prepare('SELECT task_id, type FROM labels').all()) labels[r.task_id] = r.type;
  const tags = {}; // project name -> [tag]
  for (const r of db.prepare('SELECT project, tag FROM project_tags ORDER BY project, pos').all()) (tags[r.project] || (tags[r.project] = [])).push(r.tag);

  let tasks = [];
  let scan = { state: 'idle', done: 0, total: 0, lastScanAt: null, error: null };
  let running = null;

  function rebuild() { tasks = buildTasks([...recs.values()], labels); }
  rebuild();

  async function doRefresh() {
    scan = { ...scan, state: 'scanning', done: 0, total: 0, error: null };
    try {
      const listed = [...await listClaudeFiles(claudeDir), ...await listCodexFiles(codexDirs)];
      const todo = [];
      const alive = new Set();
      for (const f of listed) {
        let st;
        try { st = await fs.promises.stat(f.file); } catch { continue; }
        alive.add(f.file);
        const c = sigs.get(f.file);
        if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) todo.push({ ...f, mtimeMs: st.mtimeMs, size: st.size });
      }
      // Transcripts that vanished keep their rows: that history is the point of storing it.
      tx(() => {
        for (const [p, s] of sigs) {
          const here = alive.has(p);
          if (here !== s.present) { stmts.setPresent.run(here ? 1 : 0, p); s.present = here; }
        }
      });
      scan.total = todo.length;
      let i = 0;
      let batch = [];
      const flush = () => {
        if (!batch.length) return;
        const b = batch; batch = [];
        try {
          tx(() => { for (const x of b) saveFile(x.file, x.mtimeMs, x.size, x.rec, x.error); });
        } catch (e) { console.error('[Usage] db write failed:', e.message); return; }
        for (const x of b) {
          sigs.set(x.file, { mtimeMs: x.mtimeMs, size: x.size, present: true });
          if (x.rec) recs.set(x.file, x.rec); else recs.delete(x.file);
        }
      };
      const worker = async () => {
        while (i < todo.length) {
          const f = todo[i++];
          let rec = null, error = null;
          try { rec = f.kind === 'claude' ? await parseClaudeFile(f.file, f.sessionId, f.sub) : await parseCodexFile(f.file); } catch (e) { error = String(e.message || e); }
          batch.push({ file: f.file, mtimeMs: f.mtimeMs, size: f.size, rec, error });
          scan.done++;
          if (batch.length >= 100) flush();
          if (scan.done % 400 === 0) { flush(); rebuild(); } // let the UI fill in during the first backfill
        }
      };
      await Promise.all(Array.from({ length: concurrency }, worker));
      flush();
      if (stale) setMeta('parser_version', CACHE_VERSION); // everything that still exists was re-parsed
      rebuild();
      scan = { ...scan, state: 'idle', lastScanAt: new Date().toISOString() };
    } catch (e) {
      scan = { ...scan, state: 'idle', error: String(e.message || e) };
      console.error('[Usage] scan failed:', e.message);
    }
  }

  function refresh() {
    if (!running) running = doRefresh().finally(() => { running = null; });
    return running;
  }

  // Re-scan lazily: at most every `maxAgeMs` when someone asks for data.
  function refreshIfStale(maxAgeMs = 30000) {
    const age = scan.lastScanAt ? Date.now() - Date.parse(scan.lastScanAt) : Infinity;
    if (age > maxAgeMs) refresh();
  }

  function query(q = {}) {
    const tokenMode = q.tokens === 'work' ? 'work' : 'total';
    const minTokens = q.minTokens != null && q.minTokens !== '' ? Number(q.minTokens) : 50000;
    let sel = filterTasks(tasks, q, tags);
    const modelRoll = rollup(sel, tokenMode); // model table ignores the model filter
    if (q.model && q.model !== 'all') sel = sel.filter((t) => t.primaryModel === q.model);
    const r = rollup(sel, tokenMode);
    for (const p of r.projects) p.tags = tags[p.name] || [];
    const list = sel.slice().sort((a, b) => (b.start || 0) - (a.start || 0)).slice(0, Math.min(Number(q.limit) || 300, 2000));
    return {
      scan: { ...scan },
      tokenMode,
      filterOptions: {
        projects: [...new Set(tasks.map((t) => t.project))].sort((a, b) => a.localeCompare(b)),
        tags: tagCounts(),
        models: [...new Set(tasks.flatMap((t) => Object.keys(t.models)))].sort(),
        types: TASK_TYPES,
      },
      totals: r.totals,
      projects: r.projects,
      models: modelRoll.models,
      estimates: estimates(sel, { tokenMode, minTokens }),
      // folder paths stay server-side; the UI only needs the project name
      tasks: list.map(({ cwd, projectRoot, ...t }) => ({ ...t, task: t.task.slice(0, 120) })),
      taskCount: sel.length,
    };
  }

  // [{ name, projects }] over every project that has tasks, plus how many are untagged.
  function tagCounts() {
    const names = [...new Set(tasks.map((t) => t.project))];
    const counts = new Map();
    let untagged = 0;
    for (const n of names) {
      const pt = tags[n] || [];
      if (!pt.length) untagged++;
      for (const t of pt) { const k = t.toLowerCase(); const c = counts.get(k) || { name: t, projects: 0 }; c.projects++; counts.set(k, c); }
    }
    return { list: [...counts.values()].sort((a, b) => a.name.localeCompare(b.name)), untagged };
  }

  function setTags(project, list) {
    const clean = normalizeTags(list);
    if (!clean || typeof project !== 'string' || !tasks.some((t) => t.project === project)) return false;
    // reuse the casing already in use for a tag so COMPANY and company don't split
    const known = new Map(Object.values(tags).flat().map((t) => [t.toLowerCase(), t]));
    const cased = clean.map((t) => known.get(t.toLowerCase()) || t);
    try {
      tx(() => {
        db.prepare('DELETE FROM project_tags WHERE project = ?').run(project);
        cased.forEach((t, i) => db.prepare('INSERT INTO project_tags (project, tag, pos) VALUES (?, ?, ?)').run(project, t, i));
      });
    } catch (e) { console.error('[Usage] tag write failed:', e.message); return false; }
    if (cased.length) tags[project] = cased; else delete tags[project];
    return true;
  }

  function setLabel(id, type) {
    if (!TASK_TYPES.includes(type) && type !== null) return false;
    if (!tasks.some((t) => t.id === id)) return false; // only label tasks that exist
    try {
      if (type === null) db.prepare('DELETE FROM labels WHERE task_id = ?').run(id);
      else db.prepare('INSERT INTO labels (task_id, type) VALUES (?, ?) ON CONFLICT(task_id) DO UPDATE SET type = excluded.type').run(id, type);
    } catch (e) { console.error('[Usage] label write failed:', e.message); return false; }
    if (type === null) delete labels[id]; else labels[id] = type;
    rebuild();
    return true;
  }

  return { refresh, refreshIfStale, query, setLabel, setTags, status: () => ({ ...scan, tasks: tasks.length, archived: [...sigs.values()].filter((x) => !x.present).length }), close: () => db.close(), dbFile, _tasks: () => tasks };
}

module.exports = {
  createUsageStore, resolveProject, classify, normalizeTags, UNTAGGED, buildTasks, estimates, rollup, stats, filterTasks,
  parseClaudeFile, parseCodexFile, TASK_TYPES,
};
