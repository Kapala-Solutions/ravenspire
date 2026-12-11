const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const U = require('../usage');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'rs-usage-'));
const jl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const asst = (ts, id, model, u, cwd = 'C:\\w\\Proj') => ({
  type: 'assistant', timestamp: ts, cwd,
  message: { id, role: 'assistant', model, usage: { input_tokens: u[0], output_tokens: u[1], cache_creation_input_tokens: u[2], cache_read_input_tokens: u[3] }, content: [] },
});

test('classify picks sensible task types', () => {
  assert.strictEqual(U.classify('fix the login crash'), 'bug');
  assert.strictEqual(U.classify('add a tokenomics view'), 'feature');
  assert.strictEqual(U.classify('refactor the parser'), 'refactor');
  assert.strictEqual(U.classify('update the README'), 'docs');
  assert.strictEqual(U.classify('why is this slow'), 'research');
  assert.strictEqual(U.classify(''), 'other');
});

test('stats computes median, mean and p80', () => {
  const s = U.stats([10, 20, 30, 40, 100]);
  assert.strictEqual(s.median, 30);
  assert.strictEqual(s.mean, 40);
  assert.strictEqual(s.p80, 52); // 40 + 0.2 * (100 - 40)
  assert.deepStrictEqual(U.stats([]), { median: 0, mean: 0, p80: 0, min: 0, max: 0 });
});

test('resolveProject: orca worktree, subfolder, plain folder', () => {
  assert.strictEqual(U.resolveProject('C:\\Users\\x\\orca\\workspaces\\LRS_Website\\feat-a').name, 'LRS_Website');
  assert.strictEqual(U.resolveProject('C:/Users/x/orca/workspaces/LRS_Website/feat-a/src').name, 'LRS_Website');
  const d = tmp();
  fs.mkdirSync(path.join(d, 'myrepo', '.git'), { recursive: true });
  fs.mkdirSync(path.join(d, 'myrepo', 'src', 'deep'), { recursive: true });
  assert.strictEqual(U.resolveProject(path.join(d, 'myrepo', 'src', 'deep')).name, 'myrepo');
  fs.mkdirSync(path.join(d, 'plain'), { recursive: true });
  assert.strictEqual(U.resolveProject(path.join(d, 'plain')).name, 'plain');
});

test('resolveProject: git worktree pointer resolves to the main repo', () => {
  const d = tmp();
  const main = path.join(d, 'mainrepo');
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'wt1'), { recursive: true });
  const wt = path.join(d, 'elsewhere', 'wt1');
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), 'gitdir: ' + path.join(main, '.git', 'worktrees', 'wt1') + '\n');
  assert.strictEqual(U.resolveProject(wt).name, 'mainrepo');
});

test('parseClaudeFile: per-model tokens, streaming dedupe (max), prompt, active time', async () => {
  const f = path.join(tmp(), 's1.jsonl');
  fs.writeFileSync(f, jl([
    { type: 'user', timestamp: '2026-01-01T00:00:00.000Z', cwd: 'C:\\w\\Proj', message: { role: 'user', content: '<system-reminder>x</system-reminder>' } },
    { type: 'user', timestamp: '2026-01-01T00:00:01.000Z', cwd: 'C:\\w\\Proj', message: { role: 'user', content: 'add a thing' } },
    asst('2026-01-01T00:00:02.000Z', 'm1', 'claude-opus-4-1', [10, 5, 100, 1000]),
    asst('2026-01-01T00:00:03.000Z', 'm1', 'claude-opus-4-1', [10, 50, 100, 1000]), // streaming repeat, larger output
    asst('2026-01-01T00:00:04.000Z', 'm2', 'claude-sonnet-4-5', [20, 10, 0, 500]),
    asst('2026-01-01T00:00:05.000Z', 'm3', '<synthetic>', [99, 99, 99, 99]),
    asst('2026-01-01T01:00:00.000Z', 'm4', 'claude-sonnet-4-5', [1, 1, 0, 0]), // after a long idle gap
  ]));
  const r = await U.parseClaudeFile(f, 's1', false);
  assert.strictEqual(r.cwd, 'C:\\w\\Proj');
  assert.strictEqual(r.firstPrompt, 'add a thing');
  assert.deepStrictEqual(r.byModel['claude-opus-4-1'], { input: 10, output: 50, cacheCreation: 100, cacheRead: 1000, reasoning: 0 });
  assert.strictEqual(r.byModel['claude-sonnet-4-5'].input, 21);
  assert.ok(!r.byModel['<synthetic>']);
  assert.strictEqual(r.activeMs, 5000); // five 1s gaps; the 1h idle gap is excluded
});

test('parseCodexFile: deltas go to the active model, reasoning tracked separately', async () => {
  const f = path.join(tmp(), 'rollout-x.jsonl');
  const tc = (ts, tot) => ({ timestamp: ts, type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: tot } } });
  fs.writeFileSync(f, jl([
    { timestamp: '2026-02-01T00:00:00.000Z', type: 'session_meta', payload: { session_id: 'abc', cwd: 'C:\\w\\CodexProj' } },
    { timestamp: '2026-02-01T00:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<injected>' }, { type: 'input_text', text: 'fix the bug' }] } },
    { timestamp: '2026-02-01T00:00:02.000Z', type: 'turn_context', payload: { model: 'gpt-a', cwd: 'C:\\w\\CodexProj' } },
    tc('2026-02-01T00:00:03.000Z', { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 40, total_tokens: 1100 }),
    { timestamp: '2026-02-01T00:00:04.000Z', type: 'turn_context', payload: { model: 'gpt-b' } },
    tc('2026-02-01T00:00:05.000Z', { input_tokens: 3000, cached_input_tokens: 2000, cache_write_input_tokens: 0, output_tokens: 300, reasoning_output_tokens: 100, total_tokens: 3300 }),
  ]));
  const r = await U.parseCodexFile(f);
  assert.strictEqual(r.sessionId, 'abc');
  assert.strictEqual(r.cwd, 'C:\\w\\CodexProj');
  assert.strictEqual(r.firstPrompt, 'fix the bug');
  assert.deepStrictEqual(r.byModel['gpt-a'], { input: 400, output: 100, cacheCreation: 0, cacheRead: 600, reasoning: 40 });
  assert.deepStrictEqual(r.byModel['gpt-b'], { input: 600, output: 200, cacheCreation: 0, cacheRead: 1400, reasoning: 60 });
  const total = Object.values(r.byModel).reduce((s, b) => s + b.input + b.output + b.cacheRead + b.cacheCreation, 0);
  assert.strictEqual(total, 3300); // matches Codex's own total_tokens
});

test('store: folds subagent tokens in, groups by project, rolls up and estimates', async () => {
  const d = tmp();
  const proj = path.join(d, 'claude', 'enc-proj');
  fs.mkdirSync(path.join(proj, 'sess1', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'sess1.jsonl'), jl([
    { type: 'user', timestamp: '2026-03-01T00:00:00.000Z', cwd: 'C:\\w\\Alpha', message: { role: 'user', content: 'add search' } },
    asst('2026-03-01T00:01:00.000Z', 'a', 'claude-opus-4-1', [1000, 1000, 0, 0], 'C:\\w\\Alpha'),
  ]));
  fs.writeFileSync(path.join(proj, 'sess1', 'subagents', 'agent-1.jsonl'), jl([
    asst('2026-03-01T00:00:30.000Z', 'b', 'claude-haiku-4-5', [500, 500, 0, 0], 'C:\\w\\Alpha'),
  ]));
  fs.writeFileSync(path.join(proj, 'sess2.jsonl'), jl([
    { type: 'user', timestamp: '2026-03-02T00:00:00.000Z', cwd: 'C:\\w\\Beta', message: { role: 'user', content: 'fix crash' } },
    asst('2026-03-02T00:01:00.000Z', 'c', 'claude-sonnet-4-5', [2000, 2000, 0, 0], 'C:\\w\\Beta'),
  ]));
  const store = U.createUsageStore({ claudeDir: path.join(d, 'claude'), codexDirs: [], dbFile: path.join(d, 'u.db') });
  await store.refresh();
  const q = store.query({ minTokens: 1 });
  assert.strictEqual(q.taskCount, 2);
  const alpha = q.projects.find((p) => p.name === 'Alpha');
  assert.strictEqual(alpha.tokens.total, 3000); // opus 2000 + subagent haiku 1000
  assert.deepStrictEqual(Object.keys(alpha.models).sort(), ['claude-haiku-4-5', 'claude-opus-4-1']);
  assert.ok(q.estimates.rows.find((r) => r.project === 'Alpha' && r.type === 'feature' && r.n === 1));
  assert.ok(q.estimates.rows.find((r) => r.project === 'Beta' && r.type === 'bug' && r.n === 1));
  assert.strictEqual(store.query({ minTokens: 5000 }).estimates.rows.length, 0);
  assert.strictEqual(store.query({}).estimates.minTokens, 50000); // default noise floor // below the noise floor
  // user label override
  const id = q.tasks.find((t) => t.project === 'Beta').id;
  assert.ok(!store.setLabel('claude:does-not-exist', 'feature')); // unknown ids are rejected
  assert.ok(!store.setLabel(id, 'nonsense'));
  assert.ok(q.tasks.every((t) => !('cwd' in t) && !('projectRoot' in t))); // folder paths stay server-side
  assert.ok(store.setLabel(id, 'feature'));
  assert.strictEqual(store.query({ minTokens: 1 }).tasks.find((t) => t.id === id).type, 'feature');
  // a second store reuses the on-disk cache without re-parsing
  const again = U.createUsageStore({ claudeDir: path.join(d, 'claude'), codexDirs: [], dbFile: path.join(d, 'u.db') });
  assert.strictEqual(again.status().tasks, 2);
});

test('store keeps its cache and labels in the data dir, not the app folder', async () => {
  const d = tmp();
  const dataDir = path.join(d, 'data');
  fs.mkdirSync(path.join(d, 'claude', 'p'), { recursive: true });
  fs.writeFileSync(path.join(d, 'claude', 'p', 's.jsonl'), jl([
    { type: 'user', timestamp: '2026-04-01T00:00:00.000Z', cwd: 'C:\w\Gamma', message: { role: 'user', content: 'add x' } },
    asst('2026-04-01T00:01:00.000Z', 'g', 'claude-opus-4-1', [100, 100, 0, 0], 'C:\w\Gamma'),
  ]));
  const store = U.createUsageStore({ claudeDir: path.join(d, 'claude'), codexDirs: [], dataDir });
  await store.refresh();
  assert.ok(fs.existsSync(path.join(dataDir, 'ravenspire.db')));
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'usage-cache.json')));
});

test('project tags: normalize, persist, filter, untagged, shared casing', async () => {
  const d = tmp();
  const proj = path.join(d, 'claude', 'p');
  fs.mkdirSync(proj, { recursive: true });
  const mk = (file, cwd, id) => fs.writeFileSync(path.join(proj, file), jl([
    { type: 'user', timestamp: '2026-05-01T00:00:00.000Z', cwd, message: { role: 'user', content: 'add thing' } },
    asst('2026-05-01T00:01:00.000Z', id, 'claude-opus-4-1', [1000, 1000, 0, 0], cwd),
  ]));
  mk('a.jsonl', 'C:\\w\\Acme', 'a'); mk('b.jsonl', 'C:\\w\\Hobby', 'b'); mk('c.jsonl', 'C:\\w\\Other', 'c');
  const opts = { claudeDir: path.join(d, 'claude'), codexDirs: [], dataDir: path.join(d, 'data') };
  const store = U.createUsageStore(opts);
  await store.refresh();

  assert.ok(!store.setTags('NoSuchProject', ['X'])); // only real projects
  assert.ok(!store.setTags('Acme', 'COMPANY'));      // must be a list
  assert.ok(!store.setTags('Acme', [1]));
  assert.ok(store.setTags('Acme', ['  COMPANY ', 'company', 'CLIENT']));
  assert.ok(store.setTags('Hobby', ['personal']));
  assert.ok(store.setTags('Other', ['Company'])); // reuses the casing already in use
  const q = store.query({ minTokens: 1 });
  assert.deepStrictEqual(q.projects.find((p) => p.name === 'Acme').tags, ['COMPANY', 'CLIENT']);
  assert.deepStrictEqual(q.projects.find((p) => p.name === 'Other').tags, ['COMPANY']);
  assert.deepStrictEqual(q.filterOptions.tags.list.map((t) => [t.name, t.projects]), [['CLIENT', 1], ['COMPANY', 2], ['personal', 1]]);

  const names = (qq) => store.query({ minTokens: 1, ...qq }).projects.map((p) => p.name).sort();
  assert.deepStrictEqual(names({ tag: 'COMPANY' }), ['Acme', 'Other']);
  assert.deepStrictEqual(names({ tag: 'company' }), ['Acme', 'Other']); // case-insensitive match
  assert.deepStrictEqual(names({ tag: 'personal' }), ['Hobby']);
  assert.strictEqual(store.query({ minTokens: 1, tag: 'COMPANY' }).taskCount, 2); // tiles/estimates follow the filter
  assert.ok(store.setTags('Other', []));
  assert.deepStrictEqual(names({ tag: U.UNTAGGED }), ['Other']);
  assert.strictEqual(store.query({}).filterOptions.tags.untagged, 1);

  // persisted: a fresh store sees the same tags
  const again = U.createUsageStore(opts);
  assert.deepStrictEqual(again.query({ minTokens: 1, tag: 'personal' }).projects.map((p) => p.name), ['Hobby']);
  assert.ok(fs.existsSync(path.join(d, 'data', 'ravenspire.db')));
});

test('sqlite: sessions stay after their transcript is deleted, and survive a restart', async () => {
  const d = tmp();
  const proj = path.join(d, 'claude', 'enc-x');
  fs.mkdirSync(proj, { recursive: true });
  const f = path.join(proj, 's1.jsonl');
  fs.writeFileSync(f, jl([
    { type: 'user', timestamp: '2026-05-01T00:00:00.000Z', cwd: 'C:\\w\\Keep', message: { role: 'user', content: 'add thing' } },
    asst('2026-05-01T00:01:00.000Z', 'k', 'claude-opus-4-1', [700, 300, 0, 0], 'C:\\w\\Keep'),
  ]));
  const opts = { claudeDir: path.join(d, 'claude'), codexDirs: [], dbFile: path.join(d, 'u.db') };
  const a = U.createUsageStore(opts);
  await a.refresh();
  assert.strictEqual(a.query({ minTokens: 1 }).totals.tokens.total, 1000);
  a.close();
  fs.unlinkSync(f); // Claude cleaned up the transcript
  const b = U.createUsageStore(opts);
  await b.refresh();
  assert.strictEqual(b.query({ minTokens: 1 }).totals.tokens.total, 1000); // still counted
  assert.strictEqual(b.status().archived, 1);
  assert.deepStrictEqual(Object.keys(b.query({ minTokens: 1 }).tasks[0].models), ['claude-opus-4-1']);
  b.close();
});

test('sqlite: one-time import of the old JSON cache, labels and tags', async () => {
  const d = tmp();
  const proj = path.join(d, 'claude', 'enc-y');
  fs.mkdirSync(proj, { recursive: true });
  const f = path.join(proj, 's2.jsonl');
  fs.writeFileSync(f, jl([
    { type: 'user', timestamp: '2026-05-02T00:00:00.000Z', cwd: 'C:\\w\\Old', message: { role: 'user', content: 'tidy' } },
    asst('2026-05-02T00:01:00.000Z', 'o', 'claude-opus-4-1', [10, 10, 0, 0], 'C:\\w\\Old'),
  ]));
  // a legacy cache entry for a transcript that no longer exists on disk
  const gone = path.join(d, 'claude', 'enc-y', 'gone.jsonl');
  const rec = { source: 'claude', sessionId: 'gone', sub: false, cwd: 'C:\\w\\Old', start: 1, end: 2, activeMs: 1, firstPrompt: 'old work', messages: 1,
    byModel: { 'claude-opus-4-1': { input: 5000, output: 0, cacheCreation: 0, cacheRead: 0, reasoning: 0 } } };
  fs.writeFileSync(path.join(d, 'c.json'), JSON.stringify({ version: 2, files: { [gone]: { mtimeMs: 1, size: 1, rec } } }));
  fs.writeFileSync(path.join(d, 'l.json'), JSON.stringify({ 'claude:gone': 'bug' }));
  fs.writeFileSync(path.join(d, 't.json'), JSON.stringify({ Old: ['LEGACY'] }));
  const opts = { claudeDir: path.join(d, 'claude'), codexDirs: [], dbFile: path.join(d, 'u.db'), cacheFile: path.join(d, 'c.json'), labelsFile: path.join(d, 'l.json'), tagsFile: path.join(d, 't.json') };
  const s = U.createUsageStore(opts);
  await s.refresh();
  const q = s.query({ minTokens: 1 });
  assert.strictEqual(q.taskCount, 2);
  assert.strictEqual(q.tasks.find((t) => t.id === 'claude:gone').type, 'bug');
  assert.deepStrictEqual(q.projects.find((p) => p.name === 'Old').tags, ['LEGACY']);
  s.close();
  fs.writeFileSync(path.join(d, 'l.json'), '{}'); // a second open must not re-import
  const s2 = U.createUsageStore(opts);
  assert.strictEqual(s2.query({ minTokens: 1 }).tasks.find((t) => t.id === 'claude:gone').type, 'bug');
  s2.close();
});
