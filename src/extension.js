'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vscode = require('vscode');
const { readConversationDb } = require('./core/database');
const { buildSessionReport } = require('./core/metrics');
const { listSessionCandidates, trackSession, findSubagentConversations } = require('./core/session-tracker');
const { PRESETS, buildOverviewReport } = require('./core/overview');
const { createStatusBar, STATUS_LABELS, labelText } = require('./ui/status-bar');
const { createDetailsPanel } = require('./ui/webview');

const PIN_KEY = 'agyMonitor.pinnedConversationId';
const CUSTOM_RANGE_KEY = 'agyMonitor.overviewCustomRange';
const RESUME_LABEL = '恢复工作区自动追踪';
let active;

function sanitizeTimestamp(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readSavedCustomRange(storage) {
  const saved = storage?.get(CUSTOM_RANGE_KEY);
  if (!saved || typeof saved !== 'object') return null;
  const startMs = sanitizeTimestamp(saved.startMs);
  const endMs = sanitizeTimestamp(saved.endMs);
  return startMs == null && endMs == null ? null : { startMs, endMs };
}

function expandHomeDir(rawPath, homeDir, pathApi = path) {
  const windowsPrefix = rawPath.startsWith('~\\');
  if (rawPath !== '~' && !rawPath.startsWith('~/') && !windowsPrefix) return rawPath;
  const home = homeDir ?? os.homedir();
  if (rawPath === '~') return home;
  const subpath = rawPath.slice(2);
  return pathApi.join(home, windowsPrefix ? subpath.replace(/\\/g, '/') : subpath);
}

function readConfig() {
  const settings = vscode.workspace.getConfiguration('agyMonitor');
  const value = settings.get('appDataDir', '');
  const configured = typeof value === 'string' ? value.trim() : '';
  const appDataDir = expandHomeDir(configured);
  const threshold = (key, fallback) => {
    const value = settings.get(key, fallback);
    return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : fallback;
  };
  const interval = settings.get('pollIntervalMs', 2000);
  return {
    appDataDir: path.resolve(appDataDir || path.join(os.homedir(), '.gemini', 'antigravity')),
    pollIntervalMs: Number.isFinite(interval) ? Math.max(500, Math.min(interval, 2147483647)) : 2000,
    fallbackToGlobal: settings.get('fallbackToGlobal', true),
    includeSubagents: settings.get('includeSubagents', false),
    statusBarClickAction: settings.get('statusBarClickAction') === 'selectSession' ? 'selectSession' : 'showDetails',
    statusBarAlignment: settings.get('statusBarAlignment') === 'left' ? 'left' : 'right',
    warnThresholdPercent: threshold('warnThresholdPercent', 75),
    criticalThresholdPercent: threshold('criticalThresholdPercent', 90),
  };
}

function activate(context) {
  active?.dispose();
  let config = readConfig();
  let pinnedId = context.workspaceState.get(PIN_KEY);
  let pinUpdates = Promise.resolve();
  let notifiedPin;
  let statusBar = createStatusBar(vscode, config);
  const overviewOptions = { preset: 'all', scope: 'all', customRange: readSavedCustomRange(context.globalState) };
  const details = createDetailsPanel(vscode, refreshOverview);
  const subscriptions = [];
  let watcher;
  let watchKey;
  let poll;
  let debounce;
  let disposed = false;
  let lastKey;
  let state;

  function stopWatching() {
    watcher?.close();
    watcher = undefined;
    watchKey = undefined;
  }

  function scheduleRefresh() {
    if (disposed) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => refresh(), 300);
  }

  function syncWatcher() {
    const directory = path.join(config.appDataDir, 'conversations');
    try {
      const stat = fs.statSync(directory);
      if (!stat.isDirectory()) {
        stopWatching();
        return;
      }
      const key = [directory, stat.dev, stat.ino].join(':');
      if (watchKey === key) return;
      stopWatching();
      const current = fs.watch(directory, scheduleRefresh);
      watcher = current;
      watchKey = key;
      current.on('error', () => {
        if (watcher === current) stopWatching();
      });
    } catch {
      stopWatching();
    }
  }

  function options() {
    return {
      workspaceFolders: vscode.workspace.workspaceFolders ?? [],
      fallbackToGlobal: config.fallbackToGlobal,
      includeSubagents: config.includeSubagents,
      pinnedId,
    };
  }

  function setPinned(id) {
    const next = pinUpdates.then(async () => {
      if (disposed) return;
      await context.workspaceState.update(PIN_KEY, id);
      if (disposed) return;
      pinnedId = id;
      notifiedPin = undefined;
      refresh(true);
    });
    pinUpdates = next.catch(() => {});
    return next;
  }

  function warnMissingPin() {
    const id = pinnedId;
    const dir = config.appDataDir;
    const key = JSON.stringify([dir, id]);
    if (notifiedPin === key) return;
    notifiedPin = key;
    void Promise.resolve(vscode.window.showWarningMessage(STATUS_LABELS['pinned-missing'], RESUME_LABEL))
      .then(choice => {
        if (!disposed && choice === RESUME_LABEL && pinnedId === id && config.appDataDir === dir) {
          return setPinned(undefined);
        }
      }).catch(() => {});
  }

  function observationExpired(report, now) {
    const observation = report?.latestCache;
    return Boolean(observation?.assumedWindowMs &&
      now >= observation.lastRequestAtMs + observation.assumedWindowMs);
  }

  function refreshOverview(message) {
    if (disposed || !details.overviewActive) return;
    if (PRESETS.includes(message?.preset)) overviewOptions.preset = message.preset;
    if (['all', 'workspace'].includes(message?.scope)) overviewOptions.scope = message.scope;
    if (message && ('customStartMs' in message || 'customEndMs' in message)) {
      const startMs = sanitizeTimestamp(message.customStartMs);
      const endMs = sanitizeTimestamp(message.customEndMs);
      overviewOptions.customRange = startMs == null && endMs == null ? null : { startMs, endMs };
      void Promise.resolve(context.globalState?.update(CUSTOM_RANGE_KEY, overviewOptions.customRange)).catch(() => {});
    }
    details.updateOverview(buildOverviewReport(config.appDataDir, {
      ...overviewOptions, workspaceFolders: vscode.workspace.workspaceFolders ?? [],
    }), Boolean(message));
  }

  function refresh(force = false) {
    if (disposed) return;
    try {
      syncWatcher();
      const selected = trackSession(config.appDataDir, options());
      const session = selected.session;
      const db = session ? readConversationDb(config.appDataDir, session.conversationId) : null;
      const status = db?.status ?? selected.status;
      if (status === 'pinned-missing') warnMissingPin();
      else if (status === 'ok') notifiedPin = undefined;

      const subagentRefs = db?.status === 'ok' && session
        ? findSubagentConversations(config.appDataDir, session.conversationId) : [];
      const now = Date.now();
      const key = JSON.stringify([
        config.appDataDir, status, pinnedId, session, db?.stamp, db?.immutable,
        subagentRefs.map(sub => [sub.conversationId, sub.stamp]),
      ]);
      if (!force && key === lastKey) {
        const expired = observationExpired(state.report, now);
        if (state.observationExpired !== expired) {
          state = { ...state, observationExpired: expired };
          statusBar.update(state);
        }
        return;
      }
      const subagents = [];
      for (const sub of subagentRefs) {
        const subDb = readConversationDb(config.appDataDir, sub.conversationId);
        if (subDb.status === 'ok') {
          subagents.push({ conversationId: sub.conversationId, agentName: sub.agentName, dbData: subDb });
        }
      }
      const report = db?.status === 'ok' ? buildSessionReport(db, session, now, { subagents }) : null;
      state = { status, session, report, immutable: db?.immutable, observationExpired: observationExpired(report, now) };
      statusBar.update(state);
      details.update(state);
      lastKey = key;
    } catch {
      const key = 'activation-error';
      if (force || lastKey !== key) {
        state = { status: key, session: null, report: null };
        statusBar.update(state);
        details.update(state);
        lastKey = key;
      }
    } finally {
      refreshOverview();
    }
  }

  async function selectSession() {
    const catalog = listSessionCandidates(config.appDataDir, options());
    if (!catalog.candidates.length && !pinnedId) {
      await vscode.window.showInformationMessage(STATUS_LABELS[catalog.status] ?? STATUS_LABELS.waiting);
      return;
    }
    const items = [{ label: '$(pulse) ' + RESUME_LABEL, auto: true }];
    const activity = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' });
    for (const [label, sessions] of [['当前工作区', catalog.workspace], ['其他会话', catalog.other]]) {
      if (!sessions.length) continue;
      items.push({ label, kind: vscode.QuickPickItemKind.Separator });
      for (const session of sessions) {
        const pinned = session.conversationId === pinnedId;
        items.push({
          label: (pinned ? '$(pin) ' : '') + labelText(session.title || session.conversationId) +
            (session.isSubagent ? ' [子代理]' : session.isSideQuestion ? ' [BTW]' : ''),
          description: labelText(session.conversationId) + ' · ' + activity.format(session.activityMs),
          detail: [labelText(session.workspaceUris.join(' · ')), labelText(session.preview)].filter(Boolean).join(' · '),
          conversationId: session.conversationId,
        });
      }
    }
    const chosen = await vscode.window.showQuickPick(items, {
      title: 'Antigravity 会话', placeHolder: '选择会话并锁定追踪',
      matchOnDescription: true, matchOnDetail: true,
    });
    if (chosen?.auto || chosen?.conversationId) await setPinned(chosen.conversationId);
  }

  function register(name, run) {
    subscriptions.push(vscode.commands.registerCommand('agyMonitor.' + name, async () => {
      if (disposed) return;
      try {
        await run();
      } catch {
        await vscode.window.showErrorMessage('Antigravity Monitor 操作失败。');
      }
    }));
  }

  register('showDetails', () => { details.show('session'); refresh(); });
  register('showOverview', () => details.show('overview'));
  register('selectSession', selectSession);
  register('resetAutoTrack', () => setPinned(undefined));
  register('refresh', () => refresh(true));
  subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders(() => refresh()),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (!event.affectsConfiguration('agyMonitor')) return;
      config = readConfig();
      statusBar.dispose();
      statusBar = createStatusBar(vscode, config);
      clearInterval(poll);
      poll = setInterval(() => refresh(), config.pollIntervalMs);
      refresh(true);
    }),
  );
  poll = setInterval(() => refresh(), config.pollIntervalMs);
  active = {
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(debounce);
      clearInterval(poll);
      stopWatching();
      statusBar.dispose();
      details.dispose();
      for (const subscription of subscriptions) subscription.dispose();
    },
  };
  context.subscriptions.push(active);
  refresh(true);
}

function deactivate() {
  active?.dispose();
  active = undefined;
}

module.exports = { activate, deactivate, expandHomeDir };
