'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Module = require('node:module');
const { setTimeout: delay } = require('node:timers/promises');
const { pathToFileURL } = require('node:url');
const { tempData } = require('./fixtures');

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
        const panel = {
          id, title, column, options, reveals: 0, messages: [], incoming,
          webview: {
            onDidReceiveMessage: incoming.listen,
            postMessage: async message => { panel.messages.push(message); return true; },
          },
          onDidDispose: closed.listen,
          reveal() { this.reveals++; },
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

function workspaceContext(saved = new Map()) {
  return {
    subscriptions: [],
    workspaceState: {
      get: key => saved.get(key),
      async update(key, value) {
        if (value === undefined) saved.delete(key);
        else saved.set(key, value);
      },
    },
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
      children: [], style: {},
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      insertCell() { const cell = node(); this.children.push(cell); return cell; },
    };
  }
  let receive;
  const controls = ['selectSession', 'resetAutoTrack', 'refresh'].map(action => ({
    dataset: { action },
    addEventListener(_event, callback) { this.click = callback; },
  }));
  const script = panel.webview.html.match(/<script nonce="[^"]+">([\s\S]+)<\/script>/)[1];
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ postMessage: message => panel.incoming.fire(message) }),
    document: { getElementById, createElement: node, createDocumentFragment: node, querySelectorAll: () => controls },
    window: { addEventListener(_event, listener) { receive = listener; }, setInterval() {} },
  });
  return {
    element: getElementById,
    render(message) { receive({ data: message }); },
    click(action) { controls.find(button => button.dataset.action === action).click(); },
  };
}

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate() && Date.now() < deadline) await delay(20);
  assert(predicate(), 'expected change before the watcher or poll timeout');
}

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
  assert.equal(vscode.registered.size, 4);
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
  assert.match(client.element('cache-window').textContent, /5 分钟本地观察/);
  await vscode.commands.executeCommand(status.command);
  assert.equal(vscode.panels.length, 1);
  assert.equal(panel.reveals, 1);

  live.addGeneration(2, { input: 970000, cache: 20000 });
  await waitFor(() => status.text.includes('99.0%'));
  assert.equal(status.backgroundColor.id, 'statusBarItem.errorBackground');
  assert(panel.messages.at(-1).patch.context);
  assert(!Object.hasOwn(panel.messages.at(-1).patch, 'notice'));
  live.addCheckpoint(3, 800);
  await waitFor(() => status.text.includes('~'));
  assert.match(status.tooltip.value, /压缩后估算/);
  assert.equal(panel.messages.at(-1).patch.context.snapshot.source, 'compacted-estimate');
  client.render(panel.messages.at(-1));
  assert.match(client.element('context-source').textContent, /压缩后估算/);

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
