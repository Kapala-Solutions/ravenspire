// hqstore.js — durable storage for the live app, in the same local SQLite file as
// Tokenomics (~/.ravenspire/ravenspire.db). Replaces four flat files:
//   sessions.json          -> live_sessions   (current session cards, survive restarts)
//   sessions-history.jsonl -> session_archive (one durable snapshot per finished session)
//   responses.jsonl        -> responses       (wait -> response log)
//   history.csv            -> metrics         (aggregate time series)
// The flat files are imported once and left in place as a backup. Writes are
// transactional; the data lives outside the app folder, which the static server
// exposes in full.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const CSV_HEADER = 'timestamp,sessions,active,waiting,tokens,api_cost_usd,labor_cost_usd\n';

function openHqStore(opts = {}) {
  const dataDir = opts.dataDir || process.env.RAVENSPIRE_DATA || path.join(os.homedir(), '.ravenspire');
  const dbFile = opts.dbFile || path.join(dataDir, 'ravenspire.db');
  const legacyDir = opts.legacyDir || __dirname; // where the old flat files were written

  try { fs.mkdirSync(path.dirname(dbFile), { recursive: true }); } catch { /* open will report */ }
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS live_sessions (session_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS session_archive (session_id TEXT PRIMARY KEY, archived_at TEXT, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS responses (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, responded_at TEXT, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, sessions INTEGER, active INTEGER, waiting INTEGER,
      tokens INTEGER, api_cost REAL, labor_cost REAL
    );
  `);

  const tx = (fn) => {
    db.exec('BEGIN');
    try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { try { db.exec('ROLLBACK'); } catch { /* already gone */ } throw e; }
  };
  const q = {
    upsertLive: db.prepare('INSERT INTO live_sessions (session_id, data) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET data = excluded.data'),
    delLive: db.prepare('DELETE FROM live_sessions WHERE session_id = ?'),
    upsertArchive: db.prepare(`INSERT INTO session_archive (session_id, archived_at, data) VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET archived_at = excluded.archived_at, data = excluded.data
      WHERE excluded.archived_at >= COALESCE(session_archive.archived_at, '')`),
    addResponse: db.prepare('INSERT INTO responses (session_id, responded_at, data) VALUES (?, ?, ?)'),
    addMetric: db.prepare('INSERT INTO metrics (ts, sessions, active, waiting, tokens, api_cost, labor_cost) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  };
  const lastJson = new Map(); // session_id -> JSON last written, so unchanged cards aren't rewritten

  // ---- one-time import of the flat files ----
  const metaGet = db.prepare('SELECT value FROM meta WHERE key = ?');
  if (!metaGet.get('imported_hq_files')) {
    const file = (n) => path.join(legacyDir, n);
    const lines = (n) => { try { return fs.readFileSync(file(n), 'utf8').split('\n'); } catch { return null; } };
    const counts = { sessions: 0, archive: 0, responses: 0, metrics: 0 };
    let any = false;
    tx(() => {
      try {
        const arr = JSON.parse(fs.readFileSync(file('sessions.json'), 'utf8'));
        any = true;
        for (const s of arr) if (s && s.sessionId) { q.upsertLive.run(s.sessionId, JSON.stringify(s)); counts.sessions++; }
      } catch { /* none or unreadable */ }
      const arch = lines('sessions-history.jsonl');
      if (arch) {
        any = true;
        for (const l of arch) {
          if (!l.trim()) continue;
          try { const r = JSON.parse(l); if (r.sessionId) { q.upsertArchive.run(r.sessionId, r.archivedAt || '', JSON.stringify(r)); counts.archive++; } } catch { /* skip malformed */ }
        }
      }
      const resp = lines('responses.jsonl');
      if (resp) {
        any = true;
        for (const l of resp) {
          if (!l.trim()) continue;
          try { const r = JSON.parse(l); q.addResponse.run(r.sessionId || null, r.respondedAt || null, JSON.stringify(r)); counts.responses++; } catch { /* skip malformed */ }
        }
      }
      const csv = lines('history.csv');
      if (csv) {
        any = true;
        for (const l of csv.slice(1)) {
          const f = l.trim().split(',');
          if (f.length < 7 || !f[0]) continue;
          const n = f.slice(1).map(Number);
          if (n.some((x) => Number.isNaN(x))) continue;
          q.addMetric.run(f[0], n[0], n[1], n[2], n[3], n[4], n[5]); counts.metrics++;
        }
      }
      // only mark done if there was something to import, so a fresh install can still adopt old files later
      if (any) db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run('imported_hq_files', new Date().toISOString() + ' ' + JSON.stringify(counts));
    });
    if (any) {
      console.log('[Store] Imported flat files into SQLite:', JSON.stringify(counts));
      // The static server exposes the whole app folder, so don't leave the old data there:
      // park the originals next to the database as a backup.
      const bak = path.join(path.dirname(dbFile), 'legacy-flatfiles');
      try {
        if (path.resolve(legacyDir) !== path.resolve(bak)) {
          fs.mkdirSync(bak, { recursive: true });
          for (const n of ['sessions.json', 'sessions-history.jsonl', 'responses.jsonl', 'history.csv']) {
            if (fs.existsSync(file(n))) fs.renameSync(file(n), path.join(bak, n));
          }
        }
      } catch (e) { console.error('[Store] could not move old flat files:', e.message); }
    }
  }

  return {
    dbFile,
    loadSessions() {
      const out = [];
      for (const r of db.prepare('SELECT session_id, data FROM live_sessions').all()) {
        try { out.push(JSON.parse(r.data)); lastJson.set(r.session_id, r.data); } catch { /* skip corrupt row */ }
      }
      return out;
    },
    // Write-through of the whole live set; only changed cards hit the disk.
    saveSessions(map) {
      tx(() => {
        for (const [id, s] of map) {
          const j = JSON.stringify(s);
          if (lastJson.get(id) !== j) { q.upsertLive.run(id, j); lastJson.set(id, j); }
        }
        for (const id of [...lastJson.keys()]) if (!map.has(id)) { q.delLive.run(id); lastJson.delete(id); }
      });
    },
    archiveSession(rec) { q.upsertArchive.run(rec.sessionId, rec.archivedAt || '', JSON.stringify(rec)); },
    listArchive() {
      const out = [];
      for (const r of db.prepare('SELECT data FROM session_archive').all()) { try { out.push(JSON.parse(r.data)); } catch { /* skip */ } }
      return out;
    },
    addResponse(rec) { q.addResponse.run(rec.sessionId || null, rec.respondedAt || null, JSON.stringify(rec)); },
    recentResponses(limit = 1000) {
      const out = [];
      for (const r of db.prepare('SELECT data FROM responses ORDER BY id DESC LIMIT ?').all(limit)) { try { out.push(JSON.parse(r.data)); } catch { /* skip */ } }
      return out;
    },
    addMetric(m) { q.addMetric.run(m.ts, m.sessions, m.active, m.waiting, m.tokens, m.apiCost, m.laborCost); },
    historyCsv() {
      const rows = db.prepare('SELECT ts, sessions, active, waiting, tokens, api_cost, labor_cost FROM metrics ORDER BY id').all();
      const out = [CSV_HEADER];
      for (const r of rows) out.push(`${r.ts},${r.sessions},${r.active},${r.waiting},${r.tokens},${Number(r.api_cost).toFixed(4)},${Number(r.labor_cost).toFixed(2)}\n`);
      return out.join('');
    },
    close() { db.close(); },
  };
}

module.exports = { openHqStore, CSV_HEADER };
