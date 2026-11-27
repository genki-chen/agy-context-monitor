'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { normalizeWorkspacePath, listSessionCandidates, trackSession } = require('../src/core/session-tracker');
const { readConversationDb, readConversationSummaries, databaseStamp } = require('../src/core/database');
const { message, tempData } = require('./fixtures');

const at = Date.UTC(2026, 10, 1);
const touch = (filename, ms) => fs.utimesSync(filename, new Date(ms), new Date(ms));
const asUri = filename => pathToFileURL(filename).href;
const running = 'CASCADE_RUN_STATUS_RUNNING';

test('selects exact paths before child paths and normalizes URI escapes and symlinks', t => {
  const data = tempData(t);
  const workspace = path.join(data.directory, 'my workspace+#');
  const child = path.join(workspace, 'sub');
  const unrelated = workspace + '-other';
  const link = path.join(data.directory, 'link');
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(unrelated);
  fs.symlinkSync(workspace, link, 'dir');
  const summaries = data.summaries();
  for (const [id, folder, age] of [['exact', workspace, 1], ['related', child, 20], ['other', unrelated, 50]]) {
    const file = data.conversation(id);
    summaries.insert(id, { workspaces: [asUri(folder) + '/'], time: new Date(at + age).toISOString() });
    touch(file.filename, at + age);
  }
  assert.equal(normalizeWorkspacePath(asUri(link) + '/'), workspace);
  assert.equal(normalizeWorkspacePath('file:///invalid%zz'), null);
  const options = { workspaceFolders: [{ uri: { scheme: 'vscode-remote', fsPath: link } }] };
  const selection = trackSession(data.directory, options);
  assert.equal(selection.session.conversationId, 'exact');
  assert.equal(selection.session.matchKind, 'exact');
  const catalog = listSessionCandidates(data.directory, options);
  assert.deepEqual(catalog.workspace.map(session => [session.conversationId, session.matchKind]),
    [['exact', 'exact'], ['related', 'related']]);
  assert.deepEqual(catalog.other.map(session => session.conversationId), ['other']);
});

test('observes live WAL updates, keeps cache keys current, and reads orphan workspace metadata', t => {
  const data = tempData(t);
  const workspace = path.join(data.directory, 'workspace');
  fs.mkdirSync(workspace);
  const uri = asUri(workspace);
  const orphan = data.conversation('orphan', { uri, source: 'CHAT', wal: true });
  const known = data.conversation('known');
  const summaries = data.summaries({ wal: true });
  const beforeSummary = readConversationSummaries(data.directory);
  summaries.insert('known', { workspaces: [uri], time: new Date(at + 10000).toISOString() });
  const afterSummary = readConversationSummaries(data.directory);
  assert.notEqual(beforeSummary.stamp, afterSummary.stamp);
  assert.equal(afterSummary.summaries[0].conversation_id, 'known');

  orphan.addGeneration(1);
  orphan.db.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(0, message([1, 4], [3, 1]));
  touch(orphan.filename, at);
  touch(orphan.filename + '-wal', at + 15000);
  touch(known.filename, at + 5000);
  const selected = trackSession(data.directory, { workspaceFolders: [workspace] }).session;
  assert.equal(selected.conversationId, 'orphan');
  assert.equal(selected.matchKind, 'exact');
  assert.equal(selected.activityMs, at + 15000);
  assert(fs.statSync(orphan.filename + '-wal').size > 0);
  const before = readConversationDb(data.directory, 'orphan');
  assert.equal(before.status, 'ok');
  assert.equal(before.immutable, false);
  assert.equal(before.workspaceUri, uri);
  assert.equal(before.source, 'CHAT');
  assert.equal(before.generations[0].providerInputTokens, 48200);
  assert.deepEqual(before.executions, [{ index: 0, terminationReason: 4, stepIndex: 1 }]);
  assert(before.times.get(1).createdMs > 0);
  assert.equal(before.stamp, databaseStamp(orphan.filename));
  assert.strictEqual(readConversationDb(data.directory, 'orphan'), before);
  orphan.addCheckpoint(2, 900);
  const after = readConversationDb(data.directory, 'orphan');
  assert.notEqual(after.stamp, before.stamp);
  assert.deepEqual(after.checkpointSteps, [2]);
  assert.deepEqual(after.checkpoints, [{ stepIndex: 2, summaryTokens: 900 }]);
  assert.equal(after.stamp.split('|')[0], before.stamp.split('|')[0]);
});

test('ranks near-time running sessions, accepts summary timestamp units, and filters subagents', t => {
  const data = tempData(t);
  const uri = asUri(data.directory);
  const summaries = data.summaries();
  for (const [id, offset, status, depth] of [
    ['running', 10000, running, 0], ['idle', 10600, 'CASCADE_RUN_STATUS_IDLE', 0], ['sub', 30000, running, 1],
  ]) {
    const conversation = data.conversation(id);
    touch(conversation.filename, at);
    summaries.insert(id, { workspaces: [uri], time: BigInt(at + offset) * 1000000n, status, depth });
  }
  const options = { workspaceFolders: [data.directory] };
  assert.equal(trackSession(data.directory, options).session.conversationId, 'running');
  const included = trackSession(data.directory, { ...options, includeSubagents: true }).session;
  assert.equal(included.conversationId, 'sub');
  assert.equal(included.activityMs, at + 30000);
  summaries.db.prepare("UPDATE conversation_summaries SET last_modified_time='2026-11-01T00:00:16Z' WHERE conversation_id='idle'").run();
  assert.equal(trackSession(data.directory, options).session.conversationId, 'idle');
});

test('waits or falls back globally and respects a pinned session until removal', t => {
  const data = tempData(t);
  const old = data.conversation('old');
  const fresh = data.conversation('fresh');
  touch(old.filename, at);
  touch(fresh.filename, at + 5000);
  const unrelated = path.join(data.directory, 'somewhere-else');
  const base = { workspaceFolders: [unrelated] };
  const fallback = trackSession(data.directory, base).session;
  assert.equal(fallback.conversationId, 'fresh');
  assert.equal(fallback.matchKind, 'global-fallback');
  assert.equal(trackSession(data.directory).session.conversationId, 'fresh');
  assert.equal(trackSession(data.directory, { ...base, fallbackToGlobal: false }).status, 'waiting');
  assert.equal(trackSession(data.directory, { ...base, pinnedId: 'old' }).session.matchKind, 'pinned');
  old.close();
  fs.unlinkSync(old.filename);
  assert.equal(trackSession(data.directory, { ...base, pinnedId: 'old' }).status, 'pinned-missing');
  assert.equal(trackSession(data.directory, base).session.conversationId, 'fresh');
  assert.equal(readConversationDb(data.directory, '../../outside').status, 'missing');
});

function loadWith(filename, overrides) {
  const absolute = require.resolve(filename);
  const localRequire = createRequire(absolute);
  const mod = { exports: {} };
  const run = vm.compileFunction(fs.readFileSync(absolute, 'utf8'), ['require', 'module'], { filename: absolute });
  run(id => overrides.has(id) ? overrides.get(id)() : localRequire(id), mod);
  return mod.exports;
}

test('returns sqlite-unavailable when the host lacks built-in SQLite', () => {
  const db = loadWith('../src/core/database', new Map([['node:sqlite', () => {
    throw new Error('No such built-in module: node:sqlite');
  }]]));
  const tracker = loadWith('../src/core/session-tracker', new Map([['./database', () => db]]));
  assert.equal(db.readConversationDb('.', 'any').status, 'sqlite-unavailable');
  assert.equal(db.readConversationSummaries('.').status, 'sqlite-unavailable');
  assert.equal(tracker.trackSession('.').status, 'sqlite-unavailable');
});

test('retries locks at query time and limits immutable fallback to read-only mounts', t => {
  const data = tempData(t);
  const { filename } = data.summaries();
  let calls = [];
  let closed = 0;
  const openDatabase = (faults, mountError) => {
    calls = [];
    closed = 0;
    const mockFs = { ...fs, accessSync() { throw Object.assign(new Error(mountError), { code: mountError }); } };
    const DatabaseSync = class {
      constructor(name, options) {
        calls.push(name);
        assert.deepEqual(options, { readOnly: true });
        this.errcode = faults.shift();
      }
      exec(sql) { assert.match(sql, /PRAGMA query_only=ON; PRAGMA busy_timeout=1000;|BEGIN/); }
      prepare() {
        if (this.errcode) throw Object.assign(new Error('example SQLite error'), { errcode: this.errcode });
        return { setReadBigInts() {}, all: () => [] };
      }
      close() { closed++; }
    };
    return loadWith('../src/core/database', new Map([
      ['node:sqlite', () => ({ DatabaseSync })],
      ['node:fs', () => mockFs],
    ])).readConversationSummaries(data.directory);
  };
  assert.equal(openDatabase([5, 6], 'EACCES').status, 'ok');
  assert.deepEqual(calls, [filename, filename, filename]);
  assert.equal(closed, 3);
  assert.equal(openDatabase([5, 5, 5], 'EROFS').status, 'locked');
  assert.deepEqual(calls, [filename, filename, filename]);
  assert.equal(openDatabase([14], 'EACCES').status, 'database-error');
  assert.deepEqual(calls, [filename]);
  assert.equal(openDatabase([14], 'EROFS').immutable, true);
  assert.deepEqual(calls, [filename, asUri(filename) + '?mode=ro&immutable=1']);
});
