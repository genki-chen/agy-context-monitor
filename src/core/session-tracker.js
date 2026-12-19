'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { sqliteAvailable, conversationPath, databaseFiles, listConversationFiles,
  readConversationSummaries, readConversationIdentity } = require('./database');

const RUNNING = 'CASCADE_RUN_STATUS_RUNNING';
const CLOSE_ACTIVITY_MS = 1000;
const TRAJECTORY_TYPE_SIDE_QUESTION = 22;

function normalizeWorkspacePath(value) {
  const uri = value?.uri ?? value;
  let filename = uri;
  if (typeof uri === 'object' && uri) {
    if (uri.scheme && !['file', 'vscode-remote'].includes(uri.scheme)) return null;
    filename = uri.fsPath;
  }
  if (typeof filename !== 'string' || !filename.trim() || filename.includes('\0')) return null;
  try {
    if (/^file:/i.test(filename)) filename = fileURLToPath(filename);
    else if (/^\w[\w+.-]*:\/\//.test(filename)) return null;
    const absolute = path.resolve(filename);
    try {
      return fs.realpathSync(absolute);
    } catch {
      return absolute;
    }
  } catch {
    return null;
  }
}

function workspaceUris(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function timestampMs(value) {
  if (typeof value === 'string' && value.trim().startsWith('{')) {
    try {
      const { seconds, nanos } = JSON.parse(value);
      const parsed = Number(seconds) * 1000 + Number(nanos ?? 0) / 1e6;
      return Number.isFinite(new Date(parsed).getTime()) ? parsed : 0;
    } catch {
      return 0;
    }
  }
  if (value == null || value === '') return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    if (numeric <= 0) return 0;
    if (numeric >= 1e17) return numeric / 1e6;
    if (numeric >= 1e14) return numeric / 1e3;
    return numeric < 1e11 ? numeric * 1000 : numeric;
  }
  return typeof value === 'string' ? Date.parse(value) || 0 : 0;
}

function matchWorkspace(uris, workspacePaths) {
  const candidatePaths = uris.map(normalizeWorkspacePath).filter(Boolean);
  let matched = 'none';
  for (const candidate of candidatePaths) {
    for (const workspace of workspacePaths) {
      if (candidate === workspace) return 'exact';
      if (isChild(candidate, workspace) || isChild(workspace, candidate)) matched = 'related';
    }
  }
  return matched;
}

function isChild(child, parent) {
  const relative = path.relative(parent, child);
  return relative && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function candidate(appDataDir, id, summary, summaries, workspacePaths, includeSubagents) {
  const filename = conversationPath(appDataDir, id);
  if (!filename) return null;
  const files = databaseFiles(filename);
  if (!files.exists) return null;
  const nestingDepth = Math.max(0, Number(summary?.nesting_depth) || 0);
  const summaryParentId = summary?.parent_conversation_id || summaries?.summaryParents?.get(id) || null;
  const summarySubagent = nestingDepth > 0 || Boolean(summaryParentId);
  if (!includeSubagents && summarySubagent) return null;
  const uris = workspaceUris(summary?.workspace_uris).filter(uri => typeof uri === 'string' && uri);
  const identity = readConversationIdentity(appDataDir, id);
  const sideQuestion = summaries?.sideQuestions?.get(id) ?? null;
  const isSideQuestion = Boolean(sideQuestion || Number(identity.trajectoryType) === TRAJECTORY_TYPE_SIDE_QUESTION);
  const parentSummary = isSideQuestion
    ? summaries?.byId?.get(sideQuestion?.parentConversationId || identity.forkedFromConversationId) ?? null
    : null;
  const parentTitle = sideQuestion?.parentTitle || parentSummary?.title || '';
  if (!uris.length && identity.workspaceUri) uris.push(identity.workspaceUri);
  if (!uris.length && sideQuestion?.workspaceUris) {
    uris.push(...workspaceUris(sideQuestion.workspaceUris).filter(uri => typeof uri === 'string' && uri));
  }
  if (!uris.length && parentSummary?.workspace_uris) {
    uris.push(...workspaceUris(parentSummary.workspace_uris).filter(uri => typeof uri === 'string' && uri));
  }
  const isSubagent = summarySubagent || Boolean(identity.hasParentReference) ||
    (!summary && /sub[_ -]?agent/i.test([identity.source, identity.trajectoryType].join(' ')));
  if (!includeSubagents && isSubagent) return null;
  const title = summary?.title || sideQuestion?.title || (isSideQuestion && parentTitle ? parentTitle + ' (BTW)' : '');
  const preview = summary?.preview || (isSideQuestion && parentTitle ? 'BTW · ' + parentTitle : '');
  return {
    conversationId: id, title, preview,
    status: summary?.status || '', stepCount: summary?.step_count == null ? null : Number(summary.step_count), nestingDepth,
    isSubagent, isSideQuestion, parentConversationId: summaryParentId || identity.parentConversationId || null,
    forkedFromConversationId: identity.forkedFromConversationId || sideQuestion?.parentConversationId || null,
    lastUserInputMs: timestampMs(summary?.last_user_input_time) || null,
    activityMs: Math.max(files.activityMs, timestampMs(summary?.last_modified_time)),
    workspaceUris: uris, matchKind: matchWorkspace(uris, workspacePaths),
  };
}

function recentFirst(candidates) {
  candidates.sort((a, b) => b.activityMs - a.activityMs || a.conversationId.localeCompare(b.conversationId));
  const sorted = [];
  for (let start = 0; start < candidates.length;) {
    let end = start + 1;
    while (end < candidates.length && candidates[start].activityMs - candidates[end].activityMs <= CLOSE_ACTIVITY_MS) end++;
    const group = candidates.slice(start, end);
    sorted.push(...group.filter(session => session.status === RUNNING),
      ...group.filter(session => session.status !== RUNNING));
    start = end;
  }
  return sorted;
}

function summarize(appDataDir) {
  const result = readConversationSummaries(appDataDir);
  return {
    byId: new Map((result.summaries ?? []).map(summary => [summary.conversation_id, summary])),
    sideQuestions: result.sideQuestions ?? new Map(),
    summaryParents: result.summaryParents ?? new Map(),
  };
}

function workspacePaths(folders) {
  return [...new Set(folders.map(normalizeWorkspacePath).filter(Boolean))];
}

function listSessionCandidates(appDataDir, { workspaceFolders = [], includeSubagents = false } = {}) {
  const empty = { candidates: [], workspace: [], other: [] };
  if (!sqliteAvailable) return { ...empty, status: 'sqlite-unavailable' };
  let names;
  try {
    names = listConversationFiles(appDataDir);
  } catch (error) {
    const missing = error.code === 'ENOENT' || error.code === 'ENOTDIR';
    return { ...empty, status: missing ? 'waiting' : 'database-error' };
  }
  const summaries = summarize(appDataDir);
  const folders = workspacePaths(workspaceFolders);
  const sessions = [];
  let unreadable = false;
  for (const name of names) {
    const id = name.slice(0, -3);
    try {
      const entry = candidate(appDataDir, id, summaries.byId.get(id), summaries, folders, includeSubagents);
      if (entry) sessions.push(entry);
    } catch {
      unreadable = true;
    }
  }
  const exact = recentFirst(sessions.filter(session => session.matchKind === 'exact'));
  const related = recentFirst(sessions.filter(session => session.matchKind === 'related'));
  const workspace = [...exact, ...related];
  const other = recentFirst(sessions.filter(session => session.matchKind === 'none'));
  return {
    status: sessions.length ? 'ok' : unreadable ? 'database-error' : 'waiting',
    candidates: [...workspace, ...other], workspace, other,
  };
}

function trackSession(appDataDir, { workspaceFolders = [], pinnedId, fallbackToGlobal = true,
  includeSubagents = false } = {}) {
  if (!sqliteAvailable) return { status: 'sqlite-unavailable', session: null };
  if (pinnedId) {
    try {
      const summaries = summarize(appDataDir);
      const session = candidate(appDataDir, pinnedId, summaries.byId.get(pinnedId), summaries,
        workspacePaths(workspaceFolders), includeSubagents);
      return session ? { status: 'ok', session: { ...session, matchKind: 'pinned' } }
        : { status: 'pinned-missing', session: null };
    } catch {
      return { status: 'database-error', session: null };
    }
  }
  const catalog = listSessionCandidates(appDataDir, { workspaceFolders, includeSubagents });
  if (catalog.status !== 'ok') return { status: catalog.status, session: null };
  if (catalog.workspace.length) return { status: 'ok', session: catalog.workspace[0] };
  if (!fallbackToGlobal || !catalog.other.length) return { status: 'waiting', session: null };
  return { status: 'ok', session: { ...catalog.other[0], matchKind: 'global-fallback' } };
}

function findSubagentConversations(appDataDir, parentConversationId) {
  if (!sqliteAvailable || !parentConversationId) return [];
  let names;
  try {
    names = listConversationFiles(appDataDir);
  } catch {
    return [];
  }
  const summaries = summarize(appDataDir);
  const present = new Set(names.map(name => name.slice(0, -3)));
  const childrenByParent = new Map();
  const addChild = (parentId, childId) => {
    if (!parentId || !childId || parentId === childId || !present.has(childId)) return;
    if (!childrenByParent.has(parentId)) childrenByParent.set(parentId, new Set());
    childrenByParent.get(parentId).add(childId);
  };
  for (const [id, summary] of summaries.byId) {
    const parentId = summary?.parent_conversation_id || summaries.summaryParents?.get(id);
    if (parentId) addChild(parentId, id);
  }
  for (const id of present) {
    if (summaries.byId.get(id)?.parent_conversation_id || summaries.summaryParents?.has(id)) continue;
    try {
      const identity = readConversationIdentity(appDataDir, id);
      if (identity.status === 'ok' && identity.parentConversationId) {
        addChild(identity.parentConversationId, id);
      }
    } catch {
      // Ignore unreadable sibling databases while discovering subagents.
    }
  }
  const visited = new Set([parentConversationId]);
  const queue = [parentConversationId];
  const subagents = [];
  while (queue.length) {
    const current = queue.shift();
    const children = [...(childrenByParent.get(current) ?? [])].sort();
    for (const childId of children) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      queue.push(childId);
      const filename = conversationPath(appDataDir, childId);
      const files = filename ? databaseFiles(filename) : null;
      if (!files?.exists) continue;
      const summary = summaries.byId.get(childId);
      subagents.push({
        conversationId: childId,
        agentName: summary?.agent_name || '',
        stamp: files.stamp,
      });
    }
  }
  return subagents;
}

module.exports = {
  normalizeWorkspacePath, listSessionCandidates, trackSession, findSubagentConversations,
  workspaceUris, workspacePaths, matchWorkspace,
};
