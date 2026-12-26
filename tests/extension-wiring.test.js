'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { message, tempData } = require('./fixtures');
const overview = require('../src/core/overview');

function emitter() {
  const listeners = new Set();
  return {
    get count() { return listeners.size; },
    listen(listener) {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    fire(value) { for (const listener of [...listeners]) listener(value); },
  };
}

function mockVscode(settings, folderPath) {
  const commands = new Map();
  const statusBars = [];
  const panels = [];
  const windowMessages = [];
  const configuration = emitter();
  const folders = emitter();
  const vscode = {
    commands: {
      registerCommand(id, handler) {
        commands.set(id, handler);
        return { dispose: () => commands.delete(id) };
      },
      executeCommand(id) {
        const result = commands.get(id)?.();
        vscode.latestCommand = result;
        return result;
      },
    },
    workspace: {
      getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }),
      workspaceFolders: [{ uri: { scheme: 'vscode-remote', fsPath: folderPath } }],
      onDidChangeWorkspaceFolders: folders.listen,
      onDidChangeConfiguration: configuration.listen,
    },
    window: {
      createStatusBarItem(id, alignment) {
        const item = {
          id, alignment, renders: 0,
          set tooltip(value) { this.markdown = value; this.renders++; },
          get tooltip() { return this.markdown; },
          show() { this.visible = true; },
          dispose() { this.disposed = true; },
        };
        statusBars.push(item);
        return item;
      },
      createWebviewPanel(id, title, column, options) {
        const incoming = emitter();
        const closed = emitter();
        const viewState = emitter();
        const panel = {
          id, title, column, options, visible: true, reveals: 0, messages: [], incoming,
          webview: {
            onDidReceiveMessage: incoming.listen,
            postMessage: async message => { panel.messages.push(message); return true; },
          },
          onDidDispose: closed.listen,
          onDidChangeViewState: viewState.listen,
          setVisible(visible) { this.visible = visible; viewState.fire({ webviewPanel: this }); },
          reveal() { this.reveals++; if (!this.visible) this.setVisible(true); },
          dispose() { this.disposed = true; closed.fire(); },
        };
        panels.push(panel);
        return panel;
      },
      async showQuickPick(items) {
        vscode.pickItems = items;
        return items.find(item => item.conversationId === vscode.pickId);
      },
      async showWarningMessage(text) { windowMessages.push(text); },
      async showInformationMessage(text) { windowMessages.push(text); },
      async showErrorMessage(text) { windowMessages.push(text); },
    },
    MarkdownString: class {
      constructor() { this.value = ''; }
      appendText(text) { this.value += text.replace(/[\\\][()<>]/g, '\\$&'); }
      appendMarkdown(text) { this.value += text; }
    },
    ThemeColor: class { constructor(id) { this.id = id; } },
    QuickPickItemKind: { Separator: -1 },
    StatusBarAlignment: { Left: 1, Right: 2 },
    ViewColumn: { Beside: -2 },
    registered: commands, statusBars, panels, windowMessages, folders, configuration,
  };
  return vscode;
}

function loadExtension(vscode) {
  const filename = require.resolve('../src/extension');
  const load = Module._load;
  delete require.cache[filename];
  Module._load = function (request, ...args) {
    return request === 'vscode' ? vscode : load.call(this, request, ...args);
  };
  try {
    return require(filename);
  } finally {
    Module._load = load;
  }
}

function workspaceContext(saved = new Map(), globalSaved = new Map()) {
  const store = map => ({
    get: key => map.get(key),
    async update(key, value) {
      if (value === undefined) map.delete(key);
      else map.set(key, value);
    },
  });
  return {
    subscriptions: [],
    workspaceState: store(saved),
    globalState: store(globalSaved),
  };
}

function runClient(panel) {
  const elements = new Map();
  const getElementById = id => {
    if (!elements.has(id)) elements.set(id, node());
    return elements.get(id);
  };
  function node() {
    return {
      children: [], style: {}, events: {}, attributes: {},
      append(...children) {
        for (const child of children) this.children.push(...(child?.fragment ? child.children : [child]));
      },
      replaceChildren(...children) { this.children = []; this.append(...children); },
      insertCell() { const cell = node(); this.children.push(cell); return cell; },
      addEventListener(event, callback) { this.events[event] = callback; },
      setAttribute(name, value) { this.attributes[name] = value; },
      focus() { this.focused = true; },
    };
  }
  let receive;
  const groups = {
    action: ['selectSession', 'resetAutoTrack', 'refresh'],
    scope: ['all', 'workspace'],
    metric: ['tokens', 'requests', 'cost'],
  };
  const selectors = Object.fromEntries(Object.entries(groups).map(([group, values]) => [
    'button[data-' + group + ']', values.map(value => ({ ...node(), dataset: { [group]: value } })),
  ]));
  const sent = [];
  const script = panel.webview.html.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ postMessage: message => { sent.push(message); panel.incoming.fire(message); } }),
    document: {
      getElementById, createElement: node, createElementNS: node,
      createDocumentFragment: () => ({ ...node(), fragment: true }),
      querySelectorAll: selector => selectors[selector],
    },
    window: { addEventListener(_event, listener) { receive = listener; }, setInterval() {} },
  });
  return {
    sent,
    element: getElementById,
    render(message) { receive({ data: message }); },
    click(value, group = 'action') {
      selectors['button[data-' + group + ']'].find(button => button.dataset[group] === value).events.click();
    },
  };
}

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate() && Date.now() < deadline) await delay(20);
  assert(predicate(), 'expected change before the watcher or poll timeout');
}

test('declares the v0.2.9 release metadata and machine-scoped data directory', () => {
  const manifest = require('../package.json');
  assert.equal(manifest.version, '0.2.9');
  assert.equal(manifest.engines.vscode, '^1.101.0');
  assert.equal(manifest.author, 'genki-chen <genki_chen@aliyun.com>');
  assert.deepEqual(manifest.repository, {
    type: 'git',
    url: 'https://github.com/genki-chen/agy-context-monitor',
  });
  assert.deepEqual(manifest.bugs, { url: 'https://github.com/genki-chen/agy-context-monitor/issues' });
  assert.equal(Object.hasOwn(manifest, 'homepage'), false);
  assert.equal(manifest.contributes.configuration.properties['agyMonitor.appDataDir'].scope, 'machine');
});

test('expands appDataDir home paths with POSIX and Windows path semantics', () => {
  const { expandHomeDir } = loadExtension(mockVscode({}));
  for (const [pathApi, home] of [
    [path.posix, '/home/Test User'],
    [path.win32, 'C:\\Users\\Test User'],
  ]) {
    assert.equal(expandHomeDir('~', home, pathApi), home);
    const expected = pathApi.join(home, '.gemini', 'antigravity');
    assert.equal(expandHomeDir('~/.gemini/antigravity', home, pathApi), expected);
    assert.equal(expandHomeDir('~\\.gemini\\antigravity', home, pathApi), expected);
    const absolute = pathApi.join(home, 'App Data', 'antigravity');
    const relative = pathApi.join('App Data', 'antigravity');
    assert.equal(expandHomeDir(absolute, home, pathApi), absolute);
    assert.equal(expandHomeDir(relative, home, pathApi), relative);
  }
});

test('activates remotely, updates the Webview with safe text, and refreshes live WAL changes', async t => {
  const data = tempData(t);
  const primary = path.join(data.directory, 'primary');
  const secondary = path.join(data.directory, 'secondary');
  fs.mkdirSync(primary);
  fs.mkdirSync(secondary);
  const live = data.conversation('live', { wal: true });
  const other = data.conversation('other', { wal: true });
  live.addGeneration(1);
  other.addGeneration(1, { model: 'Gemini 4 Carbon' });
  const summaries = data.summaries();
  const hostileTitle = '</script><img src=x onerror=alert(1)>[bad](command:evil)';
  summaries.insert('live', { title: hostileTitle, workspaces: [pathToFileURL(primary).href] });
  summaries.insert('other', { workspaces: [pathToFileURL(secondary).href] });

  const settings = { appDataDir: data.directory, pollIntervalMs: 60000, warnThresholdPercent: 4 };
  const vscode = mockVscode(settings, primary);
  const extension = loadExtension(vscode);
  const context = workspaceContext();
  t.after(() => extension.deactivate());
  const watch = fs.watch;
  const closed = [];
  t.mock.method(fs, 'watch', (folder, callback) => {
    const watcher = watch(folder, callback);
    watcher.on('close', () => closed.push(folder));
    return watcher;
  });
  extension.activate(context);
  assert.equal(vscode.registered.size, 5);
  assert.equal(context.subscriptions.length, 1);
  const status = vscode.statusBars[0];
  assert(status.visible);
  assert.equal(status.command, 'agyMonitor.showDetails');
  assert.equal(status.text, '$(pulse) Neon 48.2k/1M (4.8%) · Cache 87.1%');
  assert.equal(status.backgroundColor.id, 'statusBarItem.warningBackground');
  assert.equal(status.tooltip.isTrusted, true);
  assert.match(status.tooltip.value, /\[打开详情\]\(command:agyMonitor.showDetails\)/);
  assert.doesNotMatch(status.tooltip.value, /\[bad\]\(command:evil\)/);

  const initialRenders = status.renders;
  vscode.folders.fire({});
  assert.equal(status.renders, initialRenders);
  await vscode.commands.executeCommand(status.command);
  const panel = vscode.panels[0];
  assert.deepEqual(panel.options, { enableScripts: true, localResourceRoots: [] });
  assert.match(panel.webview.html, /default-src 'none'/);
  assert.doesNotMatch(panel.webview.html, /unsafe-inline|unsafe-eval/);
  const [, nonce] = panel.webview.html.match(/<script nonce="([^"]+)">/);
  assert(panel.webview.html.includes("script-src 'nonce-" + nonce + "'"));
  assert(panel.webview.html.includes('<style nonce="' + nonce + '">'));
  assert(!panel.webview.html.includes(hostileTitle));
  const client = runClient(panel);
  client.render(panel.messages.at(-1));
  assert.equal(client.element('title').textContent, hostileTitle);
  assert.deepEqual(client.element('title').children, []);
  assert.equal(client.element('context-progress').value, 4.8);
  assert.equal(client.element('compact-hint').hidden, false);
  assert.equal(client.element('compact-hint').className, 'compact-hint active');
  assert.match(client.element('compact-hint-text').textContent, /^建议压缩/);
  assert.match(client.element('cache-window').textContent, /5 分钟本地观察/);
  await vscode.commands.executeCommand(status.command);
  assert.equal(vscode.panels.length, 1);
  assert.equal(panel.reveals, 1);

  live.addGeneration(2, { input: 970000, cache: 20000 });
  await waitFor(() => status.text.includes('99.0%'));
  assert.equal(status.backgroundColor.id, 'statusBarItem.errorBackground');
  assert(panel.messages.at(-1).patch.context);
  assert(!Object.hasOwn(panel.messages.at(-1).patch, 'notice'));
  live.addCheckpoint(3, 800, { input: 100, cache: 900, output: 800 });
  await waitFor(() => status.text.includes('~'));
  assert.match(status.tooltip.value, /压缩后估算/);
  assert.equal(panel.messages.at(-1).patch.context.snapshot.source, 'compacted-estimate');
  client.render(panel.messages.at(-1));
  assert.match(client.element('context-source').textContent, /压缩后估算/);
  assert.equal(client.element('compact-hint').className, 'compact-hint');
  assert.match(client.element('compact-hint-text').textContent, /^暂无需压缩/);
  const [compactRow] = client.element('request-rows').children;
  assert.equal(compactRow.children[1].textContent, 'Gemini 4 Neon · 压缩');
  assert.equal(compactRow.children[6].textContent, '—');
  assert.equal(compactRow.children[7].textContent, '—');
  assert.match(client.element('counts').textContent, /^3 次请求/);

  vscode.pickId = 'other';
  client.click('selectSession');
  await vscode.latestCommand;
  assert(status.text.startsWith('$(pin) Carbon'));
  assert.equal(context.workspaceState.get('agyMonitor.pinnedConversationId'), 'other');
  assert.deepEqual(vscode.pickItems.filter(item => item.kind === -1).map(item => item.label), ['当前工作区', '其他会话']);
  assert.deepEqual(vscode.pickItems.filter(item => item.conversationId).map(item => item.conversationId), ['live', 'other']);
  client.click('refresh');
  await vscode.latestCommand;
  assert(status.text.startsWith('$(pin) Carbon'));

  other.close();
  fs.unlinkSync(other.filename);
  await waitFor(() => status.text.includes('锁定会话不可用'));
  assert.equal(vscode.windowMessages.length, 1);
  client.click('resetAutoTrack');
  await vscode.latestCommand;
  assert(status.text.startsWith('$(pulse) Neon'));
  assert.equal(context.workspaceState.get('agyMonitor.pinnedConversationId'), undefined);
  extension.deactivate();
  await waitFor(() => closed.length > 0);
  assert(status.disposed);
  assert(panel.disposed);
  assert.equal(panel.incoming.count, 0);
  assert.equal(vscode.registered.size, 0);
  assert.equal(vscode.folders.count, 0);
  assert.equal(vscode.configuration.count, 0);
  context.subscriptions[0].dispose();
});

test('restores the pinned ID, applies configuration changes, and reacts to workspace changes', async t => {
  const data = tempData(t);
  const primary = path.join(data.directory, 'primary');
  const secondary = path.join(data.directory, 'secondary');
  fs.mkdirSync(primary);
  fs.mkdirSync(secondary);
  data.conversation('first', { uri: pathToFileURL(primary).href }).addGeneration(1);
  data.conversation('saved', { uri: pathToFileURL(secondary).href })
    .addGeneration(1, { model: 'Gemini 4 Argon' });
  const settings = { appDataDir: data.directory, pollIntervalMs: 60000, fallbackToGlobal: false };
  const vscode = mockVscode(settings, primary);
  const extension = loadExtension(vscode);
  const context = workspaceContext(new Map([['agyMonitor.pinnedConversationId', 'saved']]));
  t.after(() => extension.deactivate());
  extension.activate(context);
  assert.match(vscode.statusBars[0].text, /^\$\(pin\) Argon/);
  t.mock.method(os, 'homedir', () => path.dirname(data.directory));
  settings.appDataDir = '~\\' + path.basename(data.directory);
  settings.statusBarAlignment = 'left';
  settings.statusBarClickAction = 'selectSession';
  vscode.configuration.fire({ affectsConfiguration: key => key === 'agyMonitor' });
  assert(vscode.statusBars[0].disposed);
  const status = vscode.statusBars[1];
  assert.equal(status.alignment, vscode.StatusBarAlignment.Left);
  assert.equal(status.command, 'agyMonitor.selectSession');
  await vscode.commands.executeCommand('agyMonitor.resetAutoTrack');
  assert.match(status.text, /^\$\(pulse\) Neon/);
  vscode.workspace.workspaceFolders = [{ uri: { scheme: 'vscode-remote', fsPath: secondary } }];
  vscode.folders.fire({});
  assert.match(status.text, /^\$\(pulse\) Argon/);
  vscode.workspace.workspaceFolders = [];
  vscode.folders.fire({});
  assert.match(status.text, /等待会话/);
});

test('polls for a new conversation when the directory watcher is unavailable', async t => {
  const data = tempData(t);
  const vscode = mockVscode({ appDataDir: data.directory, pollIntervalMs: 500 }, data.directory);
  t.mock.method(fs, 'watch', () => { throw new Error('watch unavailable'); });
  const extension = loadExtension(vscode);
  t.after(() => extension.deactivate());
  extension.activate(workspaceContext());
  const status = vscode.statusBars[0];
  assert.match(status.text, /等待会话/);
  data.conversation('new', { uri: pathToFileURL(data.directory).href }).addGeneration(1);
  await waitFor(() => status.text.includes('Neon'));
});

test('opens the overview command and lazily refreshes only the visible overview tab', async t => {
  const data = tempData(t);
  const at = Date.now() - 1000;
  const hostileModel = '<img/src=x>';
  const main = data.conversation('main', { uri: pathToFileURL(data.directory).href });
  main.addGeneration(1, { at, model: hostileModel, requestId: 'first' });
  const other = data.conversation('elsewhere');
  other.addGeneration(1, { at, requestId: 'second' });
  const child = data.conversation('child');
  child.addParentReference(1, [6, '8de76765-c88c-4fdc-83af-295e18533104']);
  const readOverview = t.mock.method(overview, 'buildOverviewReport');
  const settings = { appDataDir: data.directory, pollIntervalMs: 60000, includeSubagents: true };
  const vscode = mockVscode(settings, data.directory);
  const extension = loadExtension(vscode);
  t.after(() => extension.deactivate());
  extension.activate(workspaceContext());

  assert(vscode.registered.has('agyMonitor.showOverview'));
  assert.match(vscode.statusBars[0].tooltip.value, /\[用量概览\]\(command:agyMonitor.showOverview\)/);
  assert.equal(readOverview.mock.callCount(), 0);
  await vscode.commands.executeCommand('agyMonitor.showOverview');
  assert.equal(readOverview.mock.callCount(), 0);
  const panel = vscode.panels[0];
  const client = runClient(panel);
  let rendered = 0;
  function flush() {
    for (const message of panel.messages.slice(rendered)) client.render(message);
    rendered = panel.messages.length;
  }
  flush();
  assert.equal(readOverview.mock.callCount(), 1);
  assert.equal(client.element('session-view').hidden, true);
  assert.equal(client.element('overview-view').hidden, false);
  assert.equal(client.element('tab-overview').attributes['aria-selected'], 'true');
  assert.equal(client.element('overview-requests').textContent, '2');
  assert.equal(client.element('heat-grid').children.length, 371);
  assert.equal(client.element('heat-ticks').children.length, 5);
  assert.equal(client.element('overview-rings').children.length, 2);
  assert(client.element('spark-requests').children[0].children[2].attributes.d.includes(' C'));
  const healthRows = client.element('health-rows').children;
  assert(healthRows.some(row => row.children[0].textContent === hostileModel));
  assert(healthRows.every(row => row.children[1].children.length === 32));
  assert(!panel.webview.html.includes(hostileModel));

  const sent = client.sent.length;
  const title = client.element('heat-grid').children.find(cell => cell.className === 'heat-cell heat-4').title;
  assert.match(title, /Token/);
  client.click('requests', 'metric');
  assert.equal(client.sent.length, sent);
  assert(client.element('heat-grid').children.some(cell => /请求 2$/.test(cell.title)));

  client.element('overview-preset').value = '24h';
  client.element('overview-preset').events.change();
  flush();
  assert.equal(panel.messages.at(-1).report.preset, '24h');
  assert.equal(panel.messages.at(-1).report.heatmap.mode, 'slots');
  assert.equal(client.element('overview-custom').hidden, true);

  client.element('overview-preset').value = 'custom';
  client.element('overview-preset').events.change();
  flush();
  assert.equal(panel.messages.at(-1).report.preset, 'custom');
  assert.equal(client.element('overview-custom').hidden, false);
  assert.equal(client.element('overview-end-now').attributes['aria-pressed'], 'true');
  assert.match(client.element('overview-start').value, /^\d{4}-\d{2}-\d{2}T00:00$/);

  const fmtLocal = ms => {
    const d = new Date(ms);
    const pad = v => String(v).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  client.element('overview-start').value = fmtLocal(at - 120000);
  client.element('overview-end').value = fmtLocal(at - 60000);
  client.element('overview-end').events.change();
  flush();
  assert.equal(client.element('overview-end-now').attributes['aria-pressed'], 'false');
  assert.equal(client.element('overview-requests').textContent, '0');

  client.element('overview-start').value = fmtLocal(at + 120000);
  client.element('overview-start').events.change();
  flush();
  assert.equal(panel.messages.at(-1).report.invalidRange, true);
  assert.match(client.element('overview-notice').textContent, /开始时间晚于结束时间/);

  client.element('overview-start').value = fmtLocal(at - 120000);
  client.element('overview-end-now').events.click();
  flush();
  assert.equal(client.element('overview-end').value, '');
  assert.equal(client.element('overview-end-now').attributes['aria-pressed'], 'true');
  assert.equal(client.element('overview-requests').textContent, '2');

  client.element('overview-preset').value = '24h';
  client.element('overview-preset').events.change();
  flush();
  assert.equal(client.element('overview-custom').hidden, true);

  client.click('workspace', 'scope');
  flush();
  assert.equal(panel.messages.at(-1).report.scope, 'workspace');
  assert.equal(client.element('overview-requests').textContent, '1');

  const reportsBeforeManual = readOverview.mock.callCount();
  client.element('overview-refresh').events.click();
  assert.equal(readOverview.mock.callCount(), reportsBeforeManual + 1);

  // A change in a different session must reach the dashboard even when the tracked session is stable.
  other.addGeneration(2, { at: at + 2, requestId: 'third' });
  client.click('all', 'scope');
  flush();
  assert.equal(client.element('overview-requests').textContent, '3');
  other.addGeneration(3, { at: at + 3, requestId: 'fourth' });
  vscode.folders.fire({});
  flush();
  assert.equal(client.element('overview-requests').textContent, '4');

  panel.setVisible(false);
  const hidden = readOverview.mock.callCount();
  vscode.folders.fire({});
  assert.equal(readOverview.mock.callCount(), hidden);
  await vscode.commands.executeCommand('agyMonitor.showDetails');
  flush();
  assert.equal(vscode.panels.length, 1);
  assert.equal(readOverview.mock.callCount(), hidden);
  assert.equal(client.element('session-view').hidden, false);
  assert.equal(client.element('overview-view').hidden, true);
  vscode.folders.fire({});
  assert.equal(readOverview.mock.callCount(), hidden);
  client.element('tab-overview').events.click();
  flush();
  assert.equal(readOverview.mock.callCount(), hidden + 1);
  assert.equal(client.element('overview-view').hidden, false);
  client.element('tab-session').events.click();
  flush();
  assert.equal(client.element('overview-view').hidden, true);
  assert.equal(readOverview.mock.callCount(), hidden + 1);

  await vscode.commands.executeCommand('agyMonitor.selectSession');
  assert.match(vscode.pickItems.find(item => item.conversationId === 'child').label, /\[子代理\]$/);
});

test('displays side-question titles with BTW tag and restores saved overview custom range', async t => {
  const data = tempData(t);
  const parent = 'f8f86198-fe90-4dea-98e3-10bfe5e146f5';
  const sideQuestion = '66ecc398-a71d-4d7f-9bec-af2dd7d4e957';
  const uri = pathToFileURL(data.directory).href;
  const at = Date.now() - 1000;
  data.conversation(parent, { uri, trajectoryType: '4' }).addGeneration(1, { at: at - 5000, requestId: 'p1' });
  const btwDb = data.conversation(sideQuestion, { uri, trajectoryType: '22', source: '22' });
  btwDb.addParentReference(0, [5, 2], [6, parent]);
  btwDb.addGeneration(1, { at, requestId: 'b1' });
  const rawSummary = message(
    [1, 'Parent Title'],
    [15, message([17, sideQuestion], [18, message([1, sideQuestion], [2, 'Side Question Title'])])],
  );
  data.summaries().insert(parent, { title: 'Parent Title', workspaces: [uri], rawSummary });

  const savedRange = { startMs: at - 60000, endMs: null };
  const globalSaved = new Map([['agyMonitor.overviewCustomRange', savedRange]]);
  const vscode = mockVscode({ appDataDir: data.directory, pollIntervalMs: 60000 }, data.directory);
  const extension = loadExtension(vscode);
  t.after(() => extension.deactivate());
  extension.activate(workspaceContext(new Map(), globalSaved));

  await vscode.commands.executeCommand('agyMonitor.selectSession');
  const btwItem = vscode.pickItems.find(item => item.conversationId === sideQuestion);
  assert.equal(btwItem.label, 'Side Question Title [BTW]');
  assert.match(btwItem.detail, /BTW · Parent Title/);

  await vscode.commands.executeCommand('agyMonitor.showOverview');
  const panel = vscode.panels[0];
  const client = runClient(panel);
  for (const msg of panel.messages) client.render(msg);
  client.element('overview-preset').value = 'custom';
  client.element('overview-preset').events.change();
  client.render(panel.messages.at(-1));
  const report = panel.messages.at(-1).report;
  assert.equal(report.preset, 'custom');
  assert.equal(report.customRange.endMs, null);
  assert.equal(Math.floor(report.customRange.startMs / 60000), Math.floor(savedRange.startMs / 60000));
  assert.equal(client.element('overview-requests').textContent, '2');
});

test('includes subagent costs in the main session Performance & Cost card and status bar tooltip', async t => {
  const data = tempData(t);
  const parent = '2f60c97f-8ae0-4bbd-8b5b-85bffa6196ce';
  const worker = 'f2e325f0-f01f-4d9e-9587-d4af2fbb704f';
  const uri = pathToFileURL(data.directory).href;
  const at = Date.UTC(2026, 11, 20, 1, 0, 0);

  data.conversation(parent, { uri }).addGeneration(1, {
    at, requestId: 'main-1', model: 'Gemini Neon (High)', input: 100000, cache: 0, output: 1000,
  });
  data.conversation(worker, { uri }).addGeneration(1, {
    at: at + 1000, requestId: 'worker-1', model: 'Gemini Helium (High)', input: 100000, cache: 0, output: 2000,
  });
  const summaries = data.summaries();
  summaries.insert(parent, { title: 'Swarm Coordinator', workspaces: [uri] });
  summaries.insert(worker, { title: '', workspaces: [uri], parent, depth: 1 });

  const vscode = mockVscode({ appDataDir: data.directory, pollIntervalMs: 60000 }, data.directory);
  const extension = loadExtension(vscode);
  t.after(() => extension.deactivate());
  extension.activate(workspaceContext());

  const status = vscode.statusBars[0];
  assert.match(status.tooltip.value, /\$0\.4800（含 1 个子代理）/);

  await vscode.commands.executeCommand('agyMonitor.showDetails');
  const panel = vscode.panels[0];
  const client = runClient(panel);
  for (const msg of panel.messages) client.render(msg);

  assert.equal(client.element('cost').textContent, '$0.4800');
  assert.match(client.element('counts').textContent, /1 次请求 · 0 个错误 · 0 次压缩 · 1 个子代理（1 次请求）/);
  assert.match(client.element('cost-note').textContent, /含 1 个子代理（主会话 \$0\.3150 \+ 子代理 \$0\.1650），已估价 2 \/ 2 次请求。/);
  assert.equal(client.element('request-rows').children.length, 1);
});
