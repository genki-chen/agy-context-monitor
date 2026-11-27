'use strict';

const { randomBytes } = require('node:crypto');
const { MODE_LABELS, STATUS_LABELS } = require('./status-bar');

const ACTIONS = new Map([
  ['selectSession', 'agyMonitor.selectSession'],
  ['resetAutoTrack', 'agyMonitor.resetAutoTrack'],
  ['refresh', 'agyMonitor.refresh'],
]);

function viewData(state) {
  const report = state?.report;
  const session = state?.session;
  return {
    notice: [
      state?.status !== 'ok' ? STATUS_LABELS[state?.status] ?? STATUS_LABELS.waiting : '',
      state?.immutable ? '当前使用只读挂载快照，可能缺少尚在 WAL 中的更新。' : '',
    ].filter(Boolean).join(' '),
    session: session ? {
      title: session.title, conversationId: session.conversationId, status: session.status,
      mode: MODE_LABELS[session.matchKind], activityMs: session.activityMs,
      workspaceUris: session.workspaceUris, source: report?.session.source ?? null,
    } : null,
    context: report ? { snapshot: report.context, model: report.model, models: report.modelContexts } : null,
    cache: report ? { latest: report.latestCache, cumulative: report.cumulativeCache } : null,
    performance: report ? {
      ...report.performance, cost: report.estimatedCostUsd, costNote: report.costNote,
      pricedRequestCount: report.pricedRequestCount,
    } : null,
    requests: report?.recentRequests ?? [],
  };
}

function createDetailsPanel(vscode) {
  let panel;
  let state = viewData();
  let ready = false;
  let subscriptions = [];

  function post(patch) {
    if (panel && ready) {
      void Promise.resolve(panel.webview.postMessage({ type: 'update', patch, now: Date.now() })).catch(() => {});
    }
  }

  function clear() {
    panel = undefined;
    ready = false;
    for (const subscription of subscriptions) subscription.dispose();
    subscriptions = [];
  }

  return {
    show() {
      if (panel) {
        panel.reveal();
        post(state);
        return;
      }
      panel = vscode.window.createWebviewPanel('agyMonitor.details', 'Antigravity Context & Cache',
        vscode.ViewColumn.Beside, { enableScripts: true, localResourceRoots: [] });
      subscriptions = [
        panel.onDidDispose(clear),
        panel.webview.onDidReceiveMessage(message => {
          if (message?.type === 'ready') {
            ready = true;
            post(state);
          } else if (ACTIONS.has(message?.type)) {
            void Promise.resolve(vscode.commands.executeCommand(ACTIONS.get(message.type))).catch(() => {});
          }
        }),
      ];
      panel.webview.html = webviewHtml(randomBytes(18).toString('base64url'));
    },
    update(value) {
      const next = viewData(value);
      if (ready) {
        const patch = Object.fromEntries(Object.entries(next).filter(([key, value]) =>
          JSON.stringify(state[key]) !== JSON.stringify(value)));
        if (Object.keys(patch).length) post(patch);
      }
      state = next;
    },
    dispose() {
      panel?.dispose();
      clear();
    },
  };
}

function webviewHtml(nonce) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
  <title>Antigravity Context &amp; Cache</title>
  <style nonce="${nonce}">
    :root {
      color-scheme: light dark;
      --line: var(--vscode-widget-border, var(--vscode-editorWidget-border, transparent));
      --muted: var(--vscode-descriptionForeground, var(--vscode-editor-foreground));
      --fill: var(--vscode-progressBar-background);
      --track: var(--vscode-editorWidget-background);
      --system: var(--vscode-charts-blue, #4474cc);
      --skills: var(--vscode-charts-purple, #9069c2);
      --tools: var(--vscode-charts-orange, #c88430);
      --messages: var(--vscode-charts-green, #40885b);
      --free: var(--vscode-scrollbarSlider-background, #7776);
    }
    * { box-sizing: border-box; }
    [hidden] { display: none !important; }
    body {
      margin: 0 auto;
      max-width: 1240px;
      padding: clamp(14px, 3vw, 34px);
      color: var(--vscode-editor-foreground);
      background: var(--vscode-editor-background);
      font: var(--vscode-font-size, 13px)/1.5 var(--vscode-font-family, sans-serif);
    }
    header { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px 24px; flex-wrap: wrap; margin-bottom: 16px; }
    h1, h2, p { margin: 0; }
    h1 { font-size: 1.65em; line-height: 1.25; overflow-wrap: anywhere; }
    h2 { font-size: 1.12em; margin-bottom: 10px; }
    .muted { color: var(--muted); }
    .meta { margin-top: 6px; overflow-wrap: anywhere; }
    nav, .legend, .stats { display: flex; flex-wrap: wrap; gap: 8px 16px; }
    nav { gap: 6px; }
    button {
      border: 1px solid var(--vscode-button-border, transparent);
      border-radius: 3px; padding: 4px 10px; font: inherit; cursor: pointer;
      background: var(--vscode-button-secondaryBackground);
      color: var(--vscode-button-secondaryForeground);
    }
    button:hover { background: var(--vscode-button-secondaryHoverBackground); }
    button:focus-visible, .table:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
    .notice { padding: 10px 12px; margin-bottom: 12px; border-left: 3px solid var(--fill); background: var(--track); }
    main { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .card { padding: 14px; border: 1px solid var(--line); border-radius: 6px; background: var(--vscode-sideBar-background, var(--track)); min-width: 0; }
    .wide { grid-column: 1 / -1; }
    .metric { font-size: 1.6em; font-weight: 600; line-height: 1.25; font-variant-numeric: tabular-nums; }
    .metric-line { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; }
    progress { display: block; width: 100%; height: 7px; margin: 10px 0; appearance: none; border: none; border-radius: 8px; overflow: hidden; background: var(--free); color: var(--fill); }
    progress::-webkit-progress-bar { background: var(--free); }
    progress::-webkit-progress-value { background: var(--fill); }
    .stack { display: flex; height: 12px; border-radius: 4px; overflow: hidden; background: var(--free); margin-top: 12px; }
    .stack > span { min-width: 0; }
    .system { background: var(--system); }
    .skills { background: var(--skills); }
    .tools { background: var(--tools); }
    .messages { background: var(--messages); }
    .input { background: var(--fill); }
    .free { background: var(--free); }
    .legend { list-style: none; margin: 7px 0 0; padding: 0; color: var(--muted); }
    .swatch { display: inline-block; width: 9px; height: 9px; margin-right: 5px; border-radius: 2px; }
    .models { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--line); }
    .model { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px 14px; padding: 3px 0; }
    .model > span:first-child { overflow-wrap: anywhere; }
    .stats { margin-bottom: 10px; }
    .stats > div { flex: 1 1 120px; min-width: 0; }
    .table { overflow: auto; }
    table { border-collapse: collapse; width: 100%; font-variant-numeric: tabular-nums; white-space: nowrap; }
    th, td { padding: 6px 9px; text-align: left; border-bottom: 1px solid var(--line); }
    th:first-child, td:first-child { padding-left: 0; }
    th { color: var(--muted); font-weight: 600; }
    tbody tr:last-child td { border-bottom: none; }
    .anomaly { color: var(--vscode-editorWarning-foreground); }
    .error { color: var(--vscode-errorForeground); }
    @media (max-width: 650px) { main { grid-template-columns: minmax(0, 1fr); } }
  </style>
</head>
<body>
  <header>
    <div>
      <h1 id="title">Antigravity Context &amp; Cache</h1>
      <p class="meta muted" id="session-meta" hidden></p>
      <p class="meta muted" id="session-path" hidden></p>
    </div>
    <nav aria-label="会话操作">
      <button type="button" data-action="selectSession">切换会话</button>
      <button type="button" data-action="resetAutoTrack">恢复自动追踪</button>
      <button type="button" data-action="refresh">立即刷新</button>
    </nav>
  </header>
  <p id="notice" class="notice" role="status">等待 Antigravity 会话</p>
  <main id="report" hidden>
    <section class="card wide">
      <h2>上下文窗口</h2>
      <div class="metric-line"><span id="context-metric" class="metric"></span><span id="context-source" class="muted"></span></div>
      <progress id="context-progress" max="100" aria-label="上下文窗口占用率" hidden></progress>
      <div class="stack" id="context-stack" aria-hidden="true" hidden></div>
      <ul class="legend" id="context-legend" aria-label="上下文分类估算"></ul>
      <div class="models" id="models" aria-label="各模型上下文占用率" hidden></div>
    </section>
    <section class="card">
      <h2>Prompt 缓存</h2>
      <div class="stats">
        <div><div class="muted">最近请求</div><div id="cache-latest" class="metric"></div></div>
        <div><div class="muted">会话累计</div><div id="cache-total" class="metric"></div></div>
      </div>
      <p id="cache-tokens" class="muted"></p>
      <p id="cache-window" class="muted"></p>
    </section>
    <section class="card">
      <h2>性能与成本</h2>
      <div class="stats">
        <div><div class="muted">TTFT（最近 / 平均）</div><div id="ttft"></div></div>
        <div><div class="muted">吞吐（最近 / 平均）</div><div id="tps"></div></div>
        <div><div class="muted">估算费用</div><div id="cost"></div></div>
      </div>
      <p id="counts" class="muted"></p>
      <p id="cost-note" class="muted"></p>
    </section>
    <section class="card wide">
      <h2>最近 25 次请求</h2>
      <p id="requests-empty" class="muted">暂无请求记录</p>
      <div class="table" id="request-table" tabindex="0" role="region" aria-label="请求明细" hidden>
        <table aria-label="最近请求">
          <thead><tr><th scope="col">时间</th><th scope="col">模型</th><th scope="col">输入</th><th scope="col">缓存读取</th><th scope="col">输出</th><th scope="col">命中率</th><th scope="col">TTFT</th><th scope="col">tok/s</th><th scope="col">估算费用</th><th scope="col">状态</th></tr></thead>
          <tbody id="request-rows"></tbody>
        </table>
      </div>
    </section>
  </main>
  <script nonce="${nonce}">(${runWebview.toString()})();</script>
</body>
</html>`;
}

function runWebview() {
  const vscode = acquireVsCodeApi();
  const byId = id => document.getElementById(id);
  // Dynamic values are inserted as text nodes or DOM properties, never as markup.
  const text = (id, value) => { byId(id).textContent = value; };
  const hide = (id, hidden) => { byId(id).hidden = hidden; };
  const number = new Intl.NumberFormat();
  const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'medium' });
  const fmt = value => value == null ? '—' : number.format(value);
  const pct = value => value == null ? '—' : value.toFixed(1) + '%';
  const usd = value => value == null ? '—' : '$' + value.toFixed(4);
  const time = value => value > 0 ? date.format(value) : '—';
  const role = { execution: '执行', planner: '规划' };
  const categories = [
    ['system', 'System'], ['skills', 'Skills'], ['tools', 'Tools'],
    ['messages', 'Messages'], ['input', 'Input'], ['free', 'Free'],
  ];
  const anomalyLabels = { cleared: '缓存异常', dropped: '缓存骤降', missed: '连续未命中' };
  let state = {};
  let clockOffset = 0;

  function renderSession() {
    const session = state.session;
    text('title', session?.title || (session ? 'Antigravity 会话' : 'Antigravity Context & Cache'));
    text('notice', state.notice);
    hide('notice', !state.notice);
    hide('session-meta', !session);
    hide('session-path', !session?.workspaceUris?.length);
    if (!session) return;
    text('session-meta', [session.mode, session.conversationId, time(session.activityMs),
      session.status?.replace(/^CASCADE_RUN_STATUS_/, ''), session.source].filter(Boolean).join(' · '));
    text('session-path', session.workspaceUris?.join(' · ') ?? '');
  }

  function renderContext({ snapshot, model, models }) {
    const known = snapshot?.usedPercent != null;
    text('context-metric', snapshot ? (snapshot.compacted ? '~' : '') + fmt(snapshot.usedTokens) + ' / ' +
      fmt(snapshot.maxTokens) + (known ? ' · ' + pct(snapshot.usedPercent) : '') : '等待模型请求');
    text('context-source', [model, snapshot?.compacted ? '压缩后估算' :
      snapshot?.source === 'provider-usage' ? '模型请求用量' : snapshot ? '本地估算' : '',
    snapshot?.categories.some(category => category.estimated && category.kind !== 'free') ? '分类估算' : '']
      .filter(Boolean).join(' · '));
    hide('context-progress', !known);
    if (known) byId('context-progress').value = snapshot.usedPercent;
    const stack = byId('context-stack');
    const legend = byId('context-legend');
    stack.replaceChildren();
    legend.replaceChildren();
    const groups = snapshot?.categories ?? [];
    hide('context-stack', !groups.some(group => group.tokens > 0));
    for (const [kind, label] of categories) {
      const matching = groups.filter(group => group.kind === kind);
      if (!matching.length) continue;
      const tokens = matching.reduce((sum, group) => sum + group.tokens, 0);
      const segment = document.createElement('span');
      segment.className = kind;
      segment.style.flex = String(tokens) + ' 1 0%';
      segment.title = label + ' ' + fmt(tokens);
      stack.append(segment);
      const item = document.createElement('li');
      const swatch = document.createElement('span');
      swatch.className = 'swatch ' + kind;
      item.append(swatch, label + ' ' + fmt(tokens));
      legend.append(item);
    }
    const modelList = byId('models');
    modelList.replaceChildren();
    hide('models', !models?.hasOrchestrator && (models?.models.length ?? 0) <= 1);
    for (const entry of models?.models ?? []) {
      const row = document.createElement('div');
      const modelLabel = document.createElement(entry.isCurrent ? 'strong' : 'span');
      const usage = document.createElement('span');
      row.className = 'model';
      modelLabel.textContent = [entry.fullName, role[entry.role], entry.isCurrent ? '当前' : ''].filter(Boolean).join(' · ');
      usage.textContent = (entry.compacted ? '~' : '') + fmt(entry.usedTokens) + ' / ' +
        fmt(entry.maxTokens) + (entry.usedPercent == null ? '' : ' · ' + pct(entry.usedPercent));
      row.append(modelLabel, usage);
      modelList.append(row);
    }
  }

  function renderWindow() {
    const latest = state.cache?.latest;
    if (!latest) {
      text('cache-window', '等待有用量和时间记录的请求。');
      return;
    }
    if (latest.assumedWindowMs == null) {
      text('cache-window', '服务端缓存到期时间未知。');
      return;
    }
    const remainingMs = latest.lastRequestAtMs + latest.assumedWindowMs - (Date.now() + clockOffset);
    const seconds = Math.max(0, Math.min(Math.ceil(remainingMs / 1000), latest.assumedWindowMs / 1000));
    const remaining = seconds ? '剩余 ' + Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒' : '窗口已结束';
    text('cache-window', '5 分钟本地观察 · ' + remaining + ' · 服务端到期时间未知');
  }

  function renderCache({ latest, cumulative }) {
    text('cache-latest', pct(latest?.hitPercent));
    text('cache-total', pct(cumulative.hitPercent));
    text('cache-tokens', '累计缓存读取 ' + fmt(cumulative.cacheReadTokens) + ' / ' +
      fmt(cumulative.inputTokens + cumulative.cacheReadTokens) + ' 输入 Token · 总计 ' + fmt(cumulative.totalTokens));
    renderWindow();
  }

  function renderPerformance(value) {
    text('ttft', fmt(value.latestTtftMs) + ' / ' + fmt(value.averageTtftMs) + ' ms');
    text('tps', fmt(value.latestTps) + ' / ' + fmt(value.averageTps) + ' tok/s');
    text('cost', usd(value.cost));
    text('counts', value.requestCount + ' 次请求 · ' + value.errorCount + ' 个错误 · ' + value.compactionCount + ' 次压缩');
    text('cost-note', '已估价 ' + value.pricedRequestCount + ' / ' + value.requestCount + ' 次请求。' + value.costNote);
  }

  function renderRequests(requests) {
    hide('request-table', !requests.length);
    hide('requests-empty', Boolean(requests.length));
    const tbody = byId('request-rows');
    const rows = document.createDocumentFragment();
    for (const request of requests) {
      const row = document.createElement('tr');
      const anomaly = request.cacheAnomaly;
      const values = [
        time(request.timestampMs), [request.model, role[request.role]].filter(Boolean).join(' · ') || '—',
        fmt(request.inputTokens), fmt(request.cacheReadTokens), fmt(request.outputTokens),
        pct(request.cacheHitPercent), fmt(request.ttftMs), fmt(request.tps), usd(request.estimatedCostUsd),
      ];
      for (const value of values) row.insertCell().textContent = value;
      const status = row.insertCell();
      status.textContent = request.error ? '错误' : anomaly ? anomalyLabels[anomaly.kind] : '—';
      status.className = request.error ? 'error' : anomaly ? 'anomaly' : '';
      if (anomaly) status.title = pct(anomaly.prevHit) + ' → ' + pct(anomaly.curHit) + ' · ' +
        fmt(Math.round(anomaly.gapMs / 1000)) + ' 秒';
      if (request.error) status.title = request.error;
      rows.append(row);
    }
    tbody.replaceChildren(rows);
  }

  window.addEventListener('message', ({ data }) => {
    if (data?.type !== 'update' || !data.patch) return;
    const patch = data.patch;
    state = { ...state, ...patch };
    if (Number.isFinite(data.now)) clockOffset = data.now - Date.now();
    hide('report', !state.context);
    if ('session' in patch || 'notice' in patch) renderSession();
    if (patch.context) renderContext(patch.context);
    if (patch.cache) renderCache(patch.cache);
    if (patch.performance) renderPerformance(patch.performance);
    if (patch.requests) renderRequests(patch.requests);
  });
  for (const button of document.querySelectorAll('button[data-action]')) {
    button.addEventListener('click', () => vscode.postMessage({ type: button.dataset.action }));
  }
  window.setInterval(() => { if (state.cache) renderWindow(); }, 1000);
  vscode.postMessage({ type: 'ready' });
}

module.exports = { createDetailsPanel };
