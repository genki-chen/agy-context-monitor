'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { fields, first, nested, string, milliseconds, packedVarints } = require('./protobuf');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  // Hosts without SQLite can still activate and show a diagnostic.
}

const MAX_CACHE_ENTRIES = 64;
const PARENT_REFERENCE_TYPE_FORK = 2;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const conversationCache = new Map();
const identityCache = new Map();
const summaryCache = new Map();
const retrySignal = new Int32Array(new SharedArrayBuffer(4));

function statFile(filename) {
  try {
    const stat = fs.statSync(filename);
    return stat.isFile() ? stat : null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function databaseFiles(filename) {
  const db = statFile(filename);
  const wal = statFile(filename + '-wal');
  const walSize = wal?.size ?? 0;
  return {
    exists: Boolean(db),
    walSize,
    activityMs: Math.max(db?.mtimeMs ?? 0, walSize > 0 ? wal.mtimeMs : 0),
    stamp: (db ? db.mtimeMs + ':' + db.size : '') + '|' + (walSize > 0 ? wal.mtimeMs + ':' + walSize : '0'),
  };
}

function databaseStamp(filename) {
  return databaseFiles(filename).stamp;
}

function conversationPath(appDataDir, conversationId) {
  if (typeof conversationId !== 'string' || !conversationId ||
      /[/\\\0]/.test(conversationId) || ['.', '..'].includes(conversationId)) return null;
  return path.join(appDataDir, 'conversations', conversationId + '.db');
}

function listConversationFiles(appDataDir) {
  const directory = path.resolve(appDataDir, 'conversations');
  const names = fs.readdirSync(directory).filter(name => name.endsWith('.db'));
  const present = new Set(names);
  for (const filename of identityCache.keys()) {
    if (path.dirname(filename) !== directory || !present.has(path.basename(filename))) identityCache.delete(filename);
  }
  return names;
}

function decodeUsage(usage) {
  return {
    inputTokens: first(usage, 2, 0),
    cacheReadTokens: first(usage, 5, 0),
    outputTokens: first(usage, 3, 0),
    thinkingTokens: first(usage, 9, 0),
    responseTokens: first(usage, 10, 0),
    providerRequestId: string(usage, 7),
  };
}

// Field numbers follow the agy-max database reader and Antigravity descriptors.
function decodeGeneration(bytes) {
  const generation = fields(bytes);
  const chat = nested(generation, 1);
  const planExecute = nested(nested(generation, 3), 60);
  const usage = nested(chat, 4);
  const context = nested(nested(chat, 9), 10);
  const breakdown = nested(context, 3);
  const modelEnum = first(chat, 3, 0) || null;
  const executionModelEnum = first(planExecute, 1, 0) || null;
  const tokenUsage = decodeUsage(usage);
  const requestEntry = (chat.get(20) ?? []).map(fields)
    .find(entry => string(entry, 1) === 'request_id');
  const maxTokens = first(context, 4, 0);
  return {
    executionId: string(generation, 4),
    error: string(generation, 5),
    stepIndices: (generation.get(2) ?? []).flatMap(value =>
      typeof value === 'number' ? [value] : packedVarints(value)),
    modelName: string(chat, 21) || string(chat, 19),
    modelEnum,
    executionModelEnum,
    role: executionModelEnum ? (modelEnum === executionModelEnum ? 'execution' : 'planner') : '',
    providerInputTokens: usage.has(2) || usage.has(5) ? tokenUsage.inputTokens + tokenUsage.cacheReadTokens : null,
    ...tokenUsage,
    requestId: requestEntry ? string(requestEntry, 2) : '',
    retries: first(chat, 14, 0),
    retryErrors: (chat.get(17) ?? []).map(bytes => string(fields(bytes), 3)).filter(Boolean),
    ttftMs: milliseconds(first(chat, 11)),
    streamingMs: milliseconds(first(chat, 12)),
    context: maxTokens > 0 ? {
      usedTokens: first(context, 1, 0),
      maxTokens,
      categories: (breakdown.get(1) ?? []).map((bytes, index) => {
        const group = fields(bytes);
        return {
          key: 'group-' + index,
          label: string(group, 1),
          tokens: first(group, 4, 0),
          children: (group.get(5) ?? []).map(bytes => {
            const child = fields(bytes);
            return { label: string(child, 1), tokens: first(child, 3, 0) };
          }),
          tone: 'active',
        };
      }),
    } : null,
  };
}

function sqliteError(error, primaryCodes, names) {
  return primaryCodes.includes(error?.errcode & 0xff) ||
    names.some(name => error?.code === name || error?.code?.startsWith(name + '_'));
}

function isLockError(error) {
  return sqliteError(error, [5, 6], ['SQLITE_BUSY', 'SQLITE_LOCKED']);
}

function isReadOnlyMount(filename) {
  try {
    fs.accessSync(path.dirname(fs.realpathSync(filename)), fs.constants.W_OK);
    return false;
  } catch (error) {
    return error.code === 'EROFS';
  }
}

function readOnce(filename, read) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');
    db.exec('BEGIN');
    return read(db);
  } finally {
    db.close();
  }
}

function readWithRetry(filename, files, read, preferImmutableWhenIdle) {
  const uri = pathToFileURL(filename).href + '?mode=ro&immutable=1';
  if (preferImmutableWhenIdle && !files.walSize) {
    try {
      const value = readOnce(uri, read);
      const current = databaseFiles(filename);
      if (!current.exists) return { status: 'missing', stamp: current.stamp };
      if (current.stamp === files.stamp) {
        return { status: 'ok', stamp: files.stamp, immutable: false, ...value };
      }
      files = current;
    } catch {
      // A writer can start while the immutable snapshot is being read.
    }
  }
  const { stamp } = files;
  for (const delay of [0, 15, 35]) {
    if (delay) Atomics.wait(retrySignal, 0, 0, delay);
    try {
      return { status: 'ok', stamp, immutable: false, ...readOnce(filename, read) };
    } catch (error) {
      if (isLockError(error)) continue;
      if (sqliteError(error, [8, 14], ['SQLITE_READONLY', 'SQLITE_CANTOPEN']) && isReadOnlyMount(filename)) {
        try {
          const immutable = databaseFiles(filename).walSize > 0;
          return { status: 'ok', stamp, immutable, ...readOnce(uri, read) };
        } catch (immutableError) {
          return { status: 'database-error', stamp, error: immutableError.message };
        }
      }
      return { status: 'database-error', stamp, error: error.message };
    }
  }
  return { status: 'locked', stamp };
}

function cachedRead(cache, filename, read, { preferImmutableWhenIdle = false } = {}) {
  if (!DatabaseSync) return { status: 'sqlite-unavailable' };
  if (!filename) return { status: 'missing' };
  let files;
  try {
    files = databaseFiles(filename);
  } catch (error) {
    return { status: 'database-error', error: error.message };
  }
  const previous = cache.get(filename);
  cache.delete(filename);
  if (!files.exists) return { status: 'missing', stamp: files.stamp };
  const value = previous?.stamp === files.stamp
    ? previous : readWithRetry(filename, files, read, preferImmutableWhenIdle);
  if (value.status === 'ok') {
    cache.set(filename, value);
    if (cache !== identityCache && cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value);
  }
  return value;
}

function tableNames(db) {
  return new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
    .map(row => row.name));
}

function decodedRows(rows, decode) {
  const result = [];
  for (const row of rows) {
    try {
      result.push({ index: row.idx, ...decode(row.data) });
    } catch {
      // Keep the other rows when a protobuf record is incomplete.
    }
  }
  return result;
}

function extractUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value) ? value : null;
}

function extractMetadataParent(meta, selfId) {
  if (!meta) return null;
  const direct = extractUuid(string(meta, 5)) || extractUuid(string(nested(nested(meta, 12), 1), 1));
  if (direct && direct !== selfId) return direct;
  const root = extractUuid(string(meta, 6));
  return root && root !== selfId ? root : null;
}

function readIdentity(db, tables, selfId = null) {
  let workspaceUri = '';
  let metadataParentId = null;
  if (tables.has('trajectory_metadata_blob')) {
    const row = db.prepare('SELECT data FROM trajectory_metadata_blob LIMIT 1').get();
    try {
      const top = fields(row?.data);
      const workspace = nested(top, 1);
      workspaceUri = [string(workspace, 1), string(workspace, 3), string(top, 7)]
        .find(uri => uri.startsWith('file://')) ?? '';
      metadataParentId = extractMetadataParent(top, selfId);
    } catch {
      // Metadata may be incomplete while a conversation is starting.
    }
  }
  const trajectory = tables.has('trajectory_meta')
    ? db.prepare('SELECT * FROM trajectory_meta LIMIT 1').get() : null;
  let parentReferenceCount = 0;
  let subagentParentReferenceCount = 0;
  let parentConversationId = null;
  let forkedFromConversationId = null;
  if (tables.has('parent_references')) {
    const rows = db.prepare('SELECT data FROM parent_references ORDER BY idx').all();
    parentReferenceCount = rows.length;
    for (const row of rows) {
      let referenceType = 0;
      let conversationId = null;
      try {
        const reference = fields(row?.data);
        referenceType = first(reference, 5, 0);
        // Field 6 identifies the conversation when field 1 carries a trajectory ID.
        conversationId = extractUuid(string(reference, 6)) || extractUuid(string(reference, 1));
      } catch {
        // The row still identifies a subagent when its payload is incomplete.
      }
      if (referenceType === PARENT_REFERENCE_TYPE_FORK) {
        if (!forkedFromConversationId && conversationId) forkedFromConversationId = conversationId;
      } else {
        subagentParentReferenceCount++;
        if (!parentConversationId && conversationId) parentConversationId = conversationId;
      }
    }
  }
  if (!parentConversationId && metadataParentId) parentConversationId = metadataParentId;
  return {
    workspaceUri,
    source: trajectory?.source ?? null,
    trajectoryType: trajectory?.trajectory_type ?? null,
    hasParentReference: subagentParentReferenceCount > 0 || Boolean(metadataParentId),
    hasForkReference: parentReferenceCount > subagentParentReferenceCount,
    parentReferenceCount,
    parentConversationId,
    forkedFromConversationId,
  };
}

function readSteps(db, tables) {
  const times = new Map();
  const checkpoints = [];
  const checkpointRequests = [];
  const stepRequests = [];
  if (tables.has('steps')) {
    const hasType = db.prepare('PRAGMA table_info(steps)').all()
      .some(column => column.name === 'step_type');
    const query = hasType
      ? 'SELECT idx, step_type, metadata FROM steps ORDER BY idx'
      : 'SELECT idx, metadata FROM steps ORDER BY idx';
    for (const row of db.prepare(query).iterate()) {
      const isCheckpoint = row.step_type === 23;
      let summaryTokens = 0;
      let request;
      try {
        const metadata = fields(row.metadata);
        if (isCheckpoint || metadata.has(9) || metadata.has(28)) {
          const usage = metadata.has(9) ? nested(metadata, 9) : nested(nested(metadata, 28), 2);
          const tokens = decodeUsage(usage);
          if (isCheckpoint) summaryTokens = tokens.responseTokens || tokens.outputTokens;
          const providerRequestId = tokens.providerRequestId || string(metadata, 35);
          // A summary length alone also occurs on checkpoints without request usage.
          // Non-checkpoint step fallbacks require a providerRequestId so they only recover
          // requests missing from gen_metadata without risking double-counting.
          if ((tokens.inputTokens > 0 || tokens.cacheReadTokens > 0 || tokens.outputTokens > 0) &&
              (isCheckpoint || providerRequestId)) {
            request = {
              ...tokens,
              providerRequestId,
              stepIndex: row.idx,
              stepType: row.step_type ?? null,
              modelEnum: first(usage, 1, 0) || null,
            };
          }
        }
        times.set(row.idx, {
          createdMs: milliseconds(first(metadata, 1)),
          viewableMs: milliseconds(first(metadata, 6)),
          finishedMs: milliseconds(first(metadata, 7)),
          completedMs: milliseconds(first(metadata, 8)),
          startedMs: milliseconds(first(metadata, 32)),
        });
      } catch {
        // Preserve the checkpoint index even when its usage or timing is absent.
      }
      if (isCheckpoint) checkpoints.push({ stepIndex: row.idx, summaryTokens });
      if (request) {
        const time = times.get(row.idx);
        const start = time?.startedMs ?? time?.createdMs;
        const end = time?.completedMs ?? time?.finishedMs;
        (isCheckpoint ? checkpointRequests : stepRequests).push({
          ...request,
          timestampMs: time?.createdMs ?? start ?? null,
          // These timestamps measure the whole step; no TTFT or streaming split is recorded.
          durationMs: start > 0 && end > start ? end - start : null,
        });
      }
    }
  }
  return {
    times, checkpoints, checkpointRequests, stepRequests,
    checkpointSteps: checkpoints.map(checkpoint => checkpoint.stepIndex),
  };
}

function readConversationDb(appDataDir, conversationId, options = { preferImmutableWhenIdle: true }) {
  return cachedRead(conversationCache, conversationPath(appDataDir, conversationId), db => {
    const tables = tableNames(db);
    const generations = tables.has('gen_metadata')
      ? decodedRows(db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').iterate(),
        decodeGeneration) : [];
    const executions = tables.has('executor_metadata')
      ? decodedRows(db.prepare('SELECT idx, data FROM executor_metadata ORDER BY idx').iterate(), bytes => {
        const metadata = fields(bytes);
        return { terminationReason: first(metadata, 1, 0), stepIndex: first(metadata, 3, -1) };
      }) : [];
    return { generations, executions, ...readSteps(db, tables), ...readIdentity(db, tables, conversationId) };
  }, options);
}

function readConversationIdentity(appDataDir, conversationId) {
  return cachedRead(identityCache, conversationPath(path.resolve(appDataDir), conversationId),
    db => readIdentity(db, tableNames(db), conversationId), { preferImmutableWhenIdle: true });
}

function extractSideQuestions(summaries) {
  const result = new Map();
  for (const summary of summaries) {
    if (!(summary?.raw_summary instanceof Uint8Array) || !summary.raw_summary.length) continue;
    try {
      const top = fields(summary.raw_summary);
      const parentInfo = {
        parentConversationId: summary.conversation_id || null,
        parentTitle: summary.title || '',
        workspaceUris: summary.workspace_uris || '',
      };
      for (const rawMeta of top.get(15) ?? []) {
        if (!(rawMeta instanceof Uint8Array)) continue;
        const meta = fields(rawMeta);
        for (const rawId of meta.get(17) ?? []) {
          const id = rawId instanceof Uint8Array ? Buffer.from(rawId).toString('utf8') : '';
          if (id && !result.has(id)) result.set(id, { title: '', ...parentInfo });
        }
        for (const rawEntry of meta.get(18) ?? []) {
          if (!(rawEntry instanceof Uint8Array)) continue;
          const entry = fields(rawEntry);
          const id = string(entry, 1);
          const title = string(entry, 2);
          if (!id) continue;
          const existing = result.get(id);
          if (!existing || (title && !existing.title)) {
            result.set(id, { title, ...parentInfo });
          }
        }
      }
    } catch {
      // Ignore malformed raw_summary payloads.
    }
  }
  return result;
}

function extractSummaryParents(summaries) {
  const result = new Map();
  for (const summary of summaries) {
    const selfId = summary?.conversation_id;
    if (!selfId) continue;
    const columnParent = extractUuid(summary.parent_conversation_id);
    if (columnParent && columnParent !== selfId) {
      result.set(selfId, columnParent);
      continue;
    }
    if (!(summary?.raw_summary instanceof Uint8Array) || !summary.raw_summary.length) continue;
    try {
      const parentId = extractMetadataParent(nested(fields(summary.raw_summary), 17), selfId);
      if (parentId) result.set(selfId, parentId);
    } catch {
      // Ignore malformed raw_summary payloads.
    }
  }
  return result;
}

function readConversationSummaries(appDataDir, options = { preferImmutableWhenIdle: true }) {
  return cachedRead(summaryCache, path.join(appDataDir, 'conversation_summaries.db'), db => {
    const query = db.prepare('SELECT * FROM conversation_summaries');
    query.setReadBigInts(true);
    const summaries = query.all();
    return {
      summaries,
      sideQuestions: extractSideQuestions(summaries),
      summaryParents: extractSummaryParents(summaries),
    };
  }, options);
}

module.exports = {
  sqliteAvailable: Boolean(DatabaseSync), databaseStamp, databaseFiles, conversationPath, listConversationFiles,
  decodeGeneration, readConversationDb, readConversationIdentity, readConversationSummaries,
};
