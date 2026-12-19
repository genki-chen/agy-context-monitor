'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { normalizeWorkspacePath, listSessionCandidates, trackSession,
  findSubagentConversations } = require('../src/core/session-tracker');
const { readConversationDb, readConversationIdentity, readConversationSummaries,
  databaseStamp, databaseFiles } = require('../src/core/database');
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
  touch(summaries.filename, Date.now() + 1000);
  assert.equal(trackSession(data.directory, options).session.conversationId, 'idle');
});

test('filters database-only subagents and summary parent IDs, including historical rows with no workspace URI', t => {
  const data = tempData(t);
  const parent = '18f6ae43-38f9-43a9-b36c-b19052de16a8';
  const trajectory = 'c844172c-d4f1-41f1-8c13-e44c71b6a77b';
  data.conversation(parent, { uri: asUri(data.directory) });
  const child = data.conversation('child');
  child.addParentReference(1, [1, trajectory], [6, parent]);
  child.addParentReference(2, [1, parent]);
  const legacy = data.conversation('legacy');
  legacy.addParentReference(1, [1, parent]);
  const incomplete = data.conversation('incomplete');
  incomplete.addParentReference(1, [6, 'incomplete']);
  data.conversation('summary-only');
  data.conversation('summary-and-reference').addParentReference(1, [6, parent]);
  const summaries = data.summaries();
  summaries.insert(parent, { workspaces: [asUri(data.directory)] });
  summaries.insert('summary-only', { parent });
  summaries.insert('summary-and-reference', { workspaces: [asUri(data.directory)] });

  const options = { workspaceFolders: [data.directory] };
  assert.deepEqual(listSessionCandidates(data.directory, options).candidates.map(session => session.conversationId), [parent]);
  const catalog = listSessionCandidates(data.directory, { ...options, includeSubagents: true });
  assert.equal(catalog.candidates.length, 6);
  const children = catalog.candidates.filter(session => session.isSubagent);
  assert.equal(children.length, 5);
  assert.equal(children.find(session => session.conversationId === 'child').parentConversationId, parent);
  assert.equal(children.find(session => session.conversationId === 'incomplete').parentConversationId, null);
  assert.equal(readConversationIdentity(data.directory, 'child').parentReferenceCount, 2);
  assert.equal(readConversationIdentity(data.directory, 'legacy').parentConversationId, parent);
});

test('keeps forked sessions visible as top-level sessions while still filtering subagents', t => {
  const data = tempData(t);
  const parent = '586cc7c6-e5d8-427f-b463-4f021350a23d';
  const parentTrajectory = 'd09056e6-c13b-4147-993f-06e597e587eb';
  const forked = 'e3ccead4-727d-4ed1-b644-0d2307a7b31c';
  const subagent = '11111111-2222-3333-4444-555555555555';
  const uri = asUri(data.directory);

  const parentDb = data.conversation(parent, { uri });
  const forkedDb = data.conversation(forked, { uri });
  forkedDb.addParentReference(0, [1, parentTrajectory], [2, 271], [3, 4], [4, 15], [5, 2], [6, parent]);
  const subagentDb = data.conversation(subagent, { uri });
  subagentDb.addParentReference(0, [1, parentTrajectory], [2, 10], [5, 1], [6, parent]);

  touch(parentDb.filename, at);
  touch(forkedDb.filename, at + 10000);
  touch(subagentDb.filename, at + 20000);

  const summaries = data.summaries();
  summaries.insert(parent, { title: 'Parent', workspaces: [uri], time: new Date(at).toISOString() });
  summaries.insert(forked, { title: 'Forked', workspaces: [uri], time: new Date(at + 10000).toISOString() });
  summaries.insert(subagent, { title: 'Subagent', workspaces: [uri], time: new Date(at + 20000).toISOString() });

  const options = { workspaceFolders: [data.directory] };
  const catalog = listSessionCandidates(data.directory, options);
  assert.deepEqual(catalog.candidates.map(session => session.conversationId), [forked, parent]);
  assert.equal(catalog.candidates[0].isSubagent, false);
  assert.equal(catalog.candidates[0].parentConversationId, null);
  assert.equal(catalog.candidates[0].forkedFromConversationId, parent);

  const selected = trackSession(data.directory, options).session;
  assert.equal(selected.conversationId, forked);
  assert.equal(selected.isSubagent, false);

  const identity = readConversationIdentity(data.directory, forked);
  assert.equal(identity.hasParentReference, false);
  assert.equal(identity.hasForkReference, true);
  assert.equal(identity.forkedFromConversationId, parent);
  assert.equal(identity.parentReferenceCount, 1);

  const withSubagents = listSessionCandidates(data.directory, { ...options, includeSubagents: true });
  assert.deepEqual(withSubagents.candidates.map(session => session.conversationId), [subagent, forked, parent]);
  assert.equal(withSubagents.candidates[0].isSubagent, true);
  assert.equal(withSubagents.candidates[0].parentConversationId, parent);
});

test('resolves side-question (/btw) titles from parent raw_summary and falls back cleanly', t => {
  const data = tempData(t);
  const parent = 'f8f86198-fe90-4dea-98e3-10bfe5e146f5';
  const parentTrajectory = 'a515a513-e658-4246-a246-89da198d3119';
  const titledBtw = '66ecc398-a71d-4d7f-9bec-af2dd7d4e957';
  const untitledBtw = '77ecc398-a71d-4d7f-9bec-af2dd7d4e957';
  const uri = asUri(data.directory);

  const parentDb = data.conversation(parent, { uri, trajectoryType: '4' });
  const titledDb = data.conversation(titledBtw, { uri, trajectoryType: '22', source: '22' });
  titledDb.addParentReference(0, [1, parentTrajectory], [2, 1144], [3, 4], [4, 23], [5, 2], [6, parent]);
  const untitledDb = data.conversation(untitledBtw, { trajectoryType: '22', source: '22' });
  untitledDb.addParentReference(0, [1, parentTrajectory], [2, 1150], [3, 4], [4, 23], [5, 2], [6, parent]);

  touch(parentDb.filename, at);
  touch(titledDb.filename, at + 20000);
  touch(untitledDb.filename, at + 10000);

  const rawSummary = message(
    [1, 'Local-Remote Hybrid Training Setup'],
    [15, message(
      [1, 'Local-Remote Hybrid Training Setup'],
      [17, titledBtw],
      [17, untitledBtw],
      [18, message([1, titledBtw], [2, 'Multi-GPU Model Training On RTX 3090'])],
    )],
  );
  const summaries = data.summaries();
  summaries.insert(parent, {
    title: 'Local-Remote Hybrid Training Setup', workspaces: [uri],
    time: new Date(at).toISOString(), rawSummary,
  });

  const options = { workspaceFolders: [data.directory] };
  const catalog = listSessionCandidates(data.directory, options);
  assert.deepEqual(catalog.candidates.map(session => session.conversationId), [titledBtw, untitledBtw, parent]);
  assert.equal(catalog.candidates[0].title, 'Multi-GPU Model Training On RTX 3090');
  assert.equal(catalog.candidates[0].preview, 'BTW · Local-Remote Hybrid Training Setup');
  assert.equal(catalog.candidates[0].isSideQuestion, true);
  assert.equal(catalog.candidates[0].isSubagent, false);
  assert.equal(catalog.candidates[1].title, 'Local-Remote Hybrid Training Setup (BTW)');
  assert.equal(catalog.candidates[1].isSideQuestion, true);
  assert.equal(catalog.candidates[1].matchKind, 'exact');
  assert.equal(catalog.candidates[2].isSideQuestion, false);

  const pinned = trackSession(data.directory, { ...options, pinnedId: titledBtw }).session;
  assert.equal(pinned.title, 'Multi-GPU Model Training On RTX 3090');
  assert.equal(pinned.isSideQuestion, true);
});

test('idle scans leave WAL files untouched and ignore empty WAL timestamps', t => {
  const data = tempData(t);
  const { filename, close } = data.conversation('old idle #', { wal: true });
  const summaries = data.summaries({ wal: true });
  close();
  summaries.close();
  touch(filename, at);
  const wal = filename + '-wal';
  assert.equal(fs.existsSync(wal), false);
  const stamp = databaseStamp(filename);
  assert.equal(listSessionCandidates(data.directory).candidates[0].activityMs, at);
  assert.equal(readConversationDb(data.directory, 'old idle #').immutable, false);
  assert.equal(fs.existsSync(wal), false);
  assert.equal(fs.existsSync(summaries.filename + '-wal'), false);

  fs.writeFileSync(wal, '');
  touch(wal, at + 30000);
  assert.deepEqual(databaseFiles(filename), { exists: true, walSize: 0, activityMs: at, stamp });
  const newer = data.conversation('newer');
  touch(newer.filename, at + 10000);
  assert.equal(trackSession(data.directory).session.conversationId, 'newer');
  assert.equal(fs.statSync(wal).mtimeMs, at + 30000);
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

test('findSubagentConversations collects summary-linked, nested, and parent-reference subagents without forks', t => {
  const data = tempData(t);
  const parent = '2f60c97f-8ae0-4bbd-8b5b-85bffa6196ce';
  const swarmWorker = 'f2e325f0-f01f-4d9e-9587-d4af2fbb704f';
  const nestedHelper = '1b95b762-d6af-4e66-a038-387096ed679f';
  const refSubagent = '5bb702f3-2c09-42a3-9e20-26dcc6d3c524';
  const forked = 'e3ccead4-727d-4ed1-b644-0d2307a7b31c';

  data.conversation(parent);
  data.conversation(swarmWorker);
  data.conversation(nestedHelper);
  data.conversation(refSubagent).addParentReference(0, [1, parent], [5, 1]);
  data.conversation(forked).addParentReference(0, [5, 2], [6, parent]);

  const summaries = data.summaries();
  summaries.insert(parent, { title: 'Swarm Coordinator' });
  summaries.insert(swarmWorker, { parent: parent, depth: 1 });
  summaries.insert(nestedHelper, { parent: swarmWorker, depth: 2 });

  const found = findSubagentConversations(data.directory, parent);
  assert.deepEqual(
    found.map(item => item.conversationId).sort(),
    [nestedHelper, refSubagent, swarmWorker].sort(),
  );
  assert.equal(findSubagentConversations(data.directory, forked).length, 0);
});

test('discovers and filters workflow subagents linked via raw_summary or trajectory_metadata_blob', t => {
  const data = tempData(t);
  const parent = '2f60c97f-8ae0-4bbd-8b5b-85bffa6196ce';
  const wfSummaryChild = 'f311789a-a5c6-4b4f-a4ea-0b86d17d15bd';
  const wfBlobChild = '3839d854-d459-44a5-b2b3-08a3448ddef4';
  const normalSelf = '57c230d5-1bc8-4564-886c-27180e42b4d7';

  data.conversation(parent);
  data.conversation(wfSummaryChild);
  const blobOnly = data.conversation(wfBlobChild);
  blobOnly.db.prepare('INSERT INTO trajectory_metadata_blob VALUES (1, ?)').run(message(
    [6, parent],
    [12, message([3, 1], [1, message([1, parent], [2, 122], [4, 'Critic & Synthesizer'])])],
  ));
  const normalConv = data.conversation(normalSelf);
  normalConv.db.prepare('INSERT INTO trajectory_metadata_blob VALUES (1, ?)').run(message([6, normalSelf]));

  const summaries = data.summaries();
  summaries.insert(parent, { title: 'Workflow Parent', rawSummary: message([17, message([6, parent])]) });
  summaries.insert(wfSummaryChild, {
    title: '',
    parent: '',
    depth: 0,
    rawSummary: message([17, message(
      [6, parent],
      [12, message([3, 1], [1, message([1, parent], [2, 122], [4, 'Critic & Synthesizer'])])],
    )]),
  });
  summaries.insert(normalSelf, { title: 'Normal Session', rawSummary: message([17, message([6, normalSelf])]) });

  const found = findSubagentConversations(data.directory, parent);
  assert.deepEqual(
    found.map(item => item.conversationId).sort(),
    [wfBlobChild, wfSummaryChild].sort(),
  );

  const visible = listSessionCandidates(data.directory, { includeSubagents: false });
  assert.deepEqual(
    visible.candidates.map(session => session.conversationId).sort(),
    [normalSelf, parent].sort(),
  );

  const all = listSessionCandidates(data.directory, { includeSubagents: true });
  assert.deepEqual(
    all.candidates.map(session => session.conversationId).sort(),
    [normalSelf, parent, wfBlobChild, wfSummaryChild].sort(),
  );
  const summaryChildEntry = all.candidates.find(session => session.conversationId === wfSummaryChild);
  assert.equal(summaryChildEntry.isSubagent, true);
  assert.equal(summaryChildEntry.parentConversationId, parent);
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
    ])).readConversationSummaries(data.directory, { preferImmutableWhenIdle: false });
  };
  assert.equal(openDatabase([5, 6], 'EACCES').status, 'ok');
  assert.deepEqual(calls, [filename, filename, filename]);
  assert.equal(closed, 3);
  assert.equal(openDatabase([5, 5, 5], 'EROFS').status, 'locked');
  assert.deepEqual(calls, [filename, filename, filename]);
  assert.equal(openDatabase([14], 'EACCES').status, 'database-error');
  assert.deepEqual(calls, [filename]);
  assert.equal(openDatabase([14], 'EROFS').immutable, false);
  assert.deepEqual(calls, [filename, asUri(filename) + '?mode=ro&immutable=1']);
  fs.writeFileSync(filename + '-wal', 'pending');
  assert.equal(openDatabase([14], 'EROFS').immutable, true);
  assert.deepEqual(calls, [filename, asUri(filename) + '?mode=ro&immutable=1']);
});

test('retries an idle snapshot through normal SQLite when the WAL appears or the snapshot fails', t => {
  const data = tempData(t);
  for (const changeWal of [true, false]) {
    const id = changeWal ? 'write-race' : 'snapshot-error';
    const { filename } = data.conversation(id);
    const calls = [];
    const DatabaseSync = class {
      constructor(name) {
        calls.push(name);
        if (name === filename) return;
        if (changeWal) fs.writeFileSync(filename + '-wal', 'pending');
        else throw new Error('snapshot failed');
      }
      exec() {}
      prepare() { return { all: () => [] }; }
      close() {}
    };
    const db = loadWith('../src/core/database', new Map([['node:sqlite', () => ({ DatabaseSync })]]));
    const identity = db.readConversationIdentity(data.directory, id);
    assert.equal(identity.status, 'ok');
    assert.equal(identity.immutable, false);
    assert.equal(identity.stamp, databaseStamp(filename));
    assert.deepEqual(calls, [asUri(filename) + '?mode=ro&immutable=1', filename]);
  }
});
