'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function varint(value) {
  let remaining = BigInt.asUintN(64, BigInt(value));
  const bytes = [];
  while (remaining > 127n) {
    bytes.push(Number(remaining & 127n) | 128);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function wire(number, value) {
  if (typeof value === 'number' || typeof value === 'bigint') {
    return Buffer.concat([varint(number * 8), varint(value)]);
  }
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(number * 8 + 2), varint(bytes.length), bytes]);
}

const message = (...fieldValues) => Buffer.concat(fieldValues.map(([tag, value]) => wire(tag, value)));
const timestamp = ms => message([1, Math.floor(ms / 1000)], [2, Math.floor(ms % 1000 * 1e6)]);
const packed = (...values) => Buffer.concat(values.map(varint));

function generationBlob({
  model = 'Gemini 4 Neon', modelEnum = 77, executionModelEnum = 77, step = 1,
  input = 6200, cache = 42000, output = 200, capacity = 1000000,
  requestId = 'request-1', providerRequestId, estimatedUsed = 53000, error = '',
} = {}) {
  const system = message([1, 'System Prompt'], [4, 6000], [5, message([1, 'skills'], [3, 1000])]);
  const tools = message([1, 'Tool Definitions'], [4, 3000]);
  const messages = message([1, 'Chat Messages'], [4, 44000]);
  const context = message([1, estimatedUsed], [3, message([1, system], [1, tools], [1, messages])], [4, capacity]);
  const usage = [[2, input], [5, cache], [3, output], [9, 20], [10, output - 20]];
  if (providerRequestId) usage.push([7, providerRequestId]);
  const chat = message(
    [3, modelEnum], [4, message(...usage)],
    [9, message([10, context])], [11, timestamp(500)], [12, timestamp(1500)], [14, 1],
    [17, message([3, 'retry example'])], [19, 'fallback-name'],
    [20, message([1, 'request_id'], [2, requestId])], [21, model],
  );
  return message([1, chat], [2, packed(step)], [3, message([60, message([1, executionModelEnum])])],
    [4, 'exec'], [5, error]);
}

function tempData(test) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-context-monitor-'));
  fs.mkdirSync(path.join(directory, 'conversations'));
  const handles = new Set();
  test.after(() => {
    for (const db of handles) db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function database(filename) {
    const db = new DatabaseSync(filename);
    handles.add(db);
    return { filename, db, close() { if (handles.delete(db)) db.close(); } };
  }

  function conversation(id, { uri = '', source = 'EDITOR', trajectoryType = 'CASCADE', wal = false } = {}) {
    const handle = database(path.join(directory, 'conversations', id + '.db'));
    const { db } = handle;
    db.exec('CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB, size INTEGER); ' +
      'CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB); ' +
      'CREATE TABLE executor_metadata(idx INTEGER PRIMARY KEY, data BLOB); ' +
      'CREATE TABLE trajectory_metadata_blob(id INTEGER PRIMARY KEY, data BLOB); ' +
      'CREATE TABLE trajectory_meta(trajectory_id TEXT, cascade_id TEXT, trajectory_type TEXT, source TEXT);');
    db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run(id, id, trajectoryType, source);
    if (uri) db.prepare('INSERT INTO trajectory_metadata_blob VALUES (1, ?)').run(message([1, message([1, uri])]));
    if (wal) db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    return {
      ...handle,
      addGeneration(index, options = {}) {
        const step = options.step ?? index;
        const blob = generationBlob({ requestId: 'request-' + index, ...options, step });
        db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(step, 2, message([1, timestamp(options.at ?? Date.now())]));
        db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(index, blob, blob.length);
      },
      addCheckpoint(index, summaryTokens, {
        at = Date.now(), durationMs, modelEnum, input, cache, output, thinking, providerRequestId,
        nestedUsage = false,
      } = {}) {
        const usage = message(...[[1, modelEnum], [2, input], [3, output], [5, cache],
          [7, providerRequestId], [9, thinking], [10, summaryTokens]].filter(([, value]) => value != null));
        const timing = durationMs == null ? [] : [[32, timestamp(at)], [8, timestamp(at + durationMs)]];
        const usageField = nestedUsage ? [28, message([2, usage])] : [9, usage];
        db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(index, 23,
          message([1, timestamp(at)], ...timing, usageField));
      },
      addStepUsage(index, {
        stepType = 15, at = Date.now(), durationMs, modelEnum, input, cache, output, thinking, response,
        providerRequestId, nestedUsage = false,
      } = {}) {
        const usage = message(...[[1, modelEnum], [2, input], [3, output], [5, cache],
          [7, providerRequestId], [9, thinking], [10, response]].filter(([, value]) => value != null));
        const timing = durationMs == null ? [] : [[32, timestamp(at)], [8, timestamp(at + durationMs)]];
        const usageField = nestedUsage ? [28, message([2, usage])] : [9, usage];
        db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?)').run(index, stepType,
          message([1, timestamp(at)], ...timing, usageField));
      },
      addParentReference(index, ...fieldValues) {
        db.exec('CREATE TABLE IF NOT EXISTS parent_references(idx INTEGER PRIMARY KEY, data BLOB)');
        db.prepare('INSERT INTO parent_references VALUES (?, ?)').run(index, message(...fieldValues));
      },
    };
  }

  function summaries({ wal = false } = {}) {
    const handle = database(path.join(directory, 'conversation_summaries.db'));
    const { db } = handle;
    db.exec('CREATE TABLE conversation_summaries (' +
      'conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER, last_modified_time, ' +
      'workspace_uris TEXT, status TEXT, parent_conversation_id TEXT, nesting_depth INTEGER, last_user_input_time, raw_summary BLOB);');
    if (wal) db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    return {
      ...handle,
      insert(id, { title = id, preview = '', workspaces = [], time = '', status = 'CASCADE_RUN_STATUS_IDLE',
        parent = '', depth = 0, rawSummary = null } = {}) {
        db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(id, title, preview, 2, time, JSON.stringify(workspaces), status, parent, depth, time, rawSummary);
      },
    };
  }

  return { directory, conversation, summaries };
}

module.exports = { message, timestamp, varint, generationBlob, tempData };
