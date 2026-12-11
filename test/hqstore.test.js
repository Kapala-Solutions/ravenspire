const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openHqStore, CSV_HEADER } = require('../hqstore');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rs-hq-'));

test('imports the old flat files once, then parks them as a backup', () => {
  const d = tmp();
  const legacy = path.join(d, 'app'); fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'sessions.json'), JSON.stringify([{ sessionId: 's1', state: 'idle', archived: false }, { sessionId: 's2', state: 'working' }]));
  fs.writeFileSync(path.join(legacy, 'sessions-history.jsonl'),
    JSON.stringify({ sessionId: 'a', archivedAt: '2026-01-01T00:00:00.000Z', task: 'old' }) + '\n' +
    JSON.stringify({ sessionId: 'a', archivedAt: '2026-01-02T00:00:00.000Z', task: 'new' }) + '\n' +
    'not json\n');
  fs.writeFileSync(path.join(legacy, 'responses.jsonl'),
    JSON.stringify({ sessionId: 'a', respondedAt: '2026-01-01T00:00:00.000Z', waitedMs: 1 }) + '\n' +
    JSON.stringify({ sessionId: 'b', respondedAt: '2026-01-02T00:00:00.000Z', waitedMs: 2 }) + '\n');
  fs.writeFileSync(path.join(legacy, 'history.csv'), CSV_HEADER + '2026-01-01T00:00:00.000Z,3,1,0,12345,1.5000,20.25\n');

  const dataDir = path.join(d, 'data');
  const s = openHqStore({ dataDir, legacyDir: legacy });
  assert.deepStrictEqual(s.loadSessions().map((x) => x.sessionId).sort(), ['s1', 's2']);
  const arch = s.listArchive();
  assert.strictEqual(arch.length, 1);
  assert.strictEqual(arch[0].task, 'new'); // newest snapshot wins
  assert.deepStrictEqual(s.recentResponses().map((r) => r.sessionId), ['b', 'a']); // newest first
  assert.strictEqual(s.historyCsv(), CSV_HEADER + '2026-01-01T00:00:00.000Z,3,1,0,12345,1.5000,20.25\n');
  // originals moved out of the (web-served) app folder
  assert.ok(!fs.existsSync(path.join(legacy, 'sessions.json')));
  assert.ok(fs.existsSync(path.join(dataDir, 'legacy-flatfiles', 'sessions.json')));
  s.close();

  // reopening must not import again, even if a file reappears
  fs.writeFileSync(path.join(legacy, 'responses.jsonl'), JSON.stringify({ sessionId: 'z', respondedAt: 'x' }) + '\n');
  const again = openHqStore({ dataDir, legacyDir: legacy });
  assert.strictEqual(again.recentResponses().length, 2);
  again.close();
});

test('live sessions write through, update, and delete', () => {
  const d = tmp();
  const s = openHqStore({ dataDir: d, legacyDir: path.join(d, 'none') });
  const map = new Map([['a', { sessionId: 'a', n: 1 }], ['b', { sessionId: 'b', n: 1 }]]);
  s.saveSessions(map);
  map.get('a').n = 2; map.delete('b');
  s.saveSessions(map);
  s.close();
  const r = openHqStore({ dataDir: d, legacyDir: path.join(d, 'none') });
  assert.deepStrictEqual(r.loadSessions(), [{ sessionId: 'a', n: 2 }]);
  r.addMetric({ ts: 't1', sessions: 1, active: 1, waiting: 0, tokens: 5, apiCost: 0.12345, laborCost: 3.456 });
  assert.strictEqual(r.historyCsv(), CSV_HEADER + 't1,1,1,0,5,0.1235,3.46\n');
  r.archiveSession({ sessionId: 'a', archivedAt: '2026-02-01', task: 'x' });
  r.archiveSession({ sessionId: 'a', archivedAt: '2026-01-01', task: 'older' }); // older snapshot must not clobber
  assert.strictEqual(r.listArchive()[0].task, 'x');
  r.close();
});

test('a fresh install with no old files stays importable later', () => {
  const d = tmp();
  const legacy = path.join(d, 'app'); fs.mkdirSync(legacy);
  const s = openHqStore({ dataDir: d, legacyDir: legacy });
  s.close();
  fs.writeFileSync(path.join(legacy, 'responses.jsonl'), JSON.stringify({ sessionId: 'late', respondedAt: 'x' }) + '\n');
  const s2 = openHqStore({ dataDir: d, legacyDir: legacy });
  assert.deepStrictEqual(s2.recentResponses().map((r) => r.sessionId), ['late']);
  s2.close();
});
