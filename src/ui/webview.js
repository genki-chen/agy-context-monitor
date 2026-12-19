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
    context: report ? {
      snapshot: report.context, model: report.model, models: report.modelContexts,
      compactionHint: report.compactionHint ?? null,
    } : null,
    cache: report ? { latest: report.latestCache, cumulative: report.cumulativeCache } : null,
    performance: report ? {
      ...report.performance, cost: report.estimatedCostUsd, costNote: report.costNote,
      pricedRequestCount: report.pricedRequestCount, subagentCost: report.subagentCost ?? null,
    } : null,
    requests: report?.recentRequests ?? [],
  };
}

function createDetailsPanel(vscode, requestOverview) {
  let panel;
  let state = viewData();
  let ready = false;
  let tab = 'session';
  let lastOverview;
  let subscriptions = [];

  function send(message) {
    if (panel && ready) {
      void Promise.resolve(panel.webview.postMessage(message)).catch(() => {});
    }
  }

  function post(patch) {
    send({ type: 'update', patch, now: Date.now() });
  }

  function overviewActive() {
    return Boolean(panel && ready && panel.visible !== false && tab === 'overview');
  }

  function selectTab(next) {
    tab = next;
    send({ type: 'tab', tab });
    if (overviewActive()) requestOverview();
  }

  function clear() {
    panel = undefined;
    ready = false;
    lastOverview = undefined;
    for (const subscription of subscriptions) subscription.dispose();
    subscriptions = [];
  }

  return {
    show(next = 'session') {
      tab = next;
      if (panel) {
        panel.reveal();
        selectTab(tab);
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
            lastOverview = undefined;
            send({ type: 'tab', tab });
            post(state);
            if (overviewActive()) requestOverview();
          } else if (message?.type === 'tab' && ['session', 'overview'].includes(message.tab)) {
            selectTab(message.tab);
          } else if (message?.type === 'overview' && overviewActive()) {
            requestOverview(message);
          } else if (ACTIONS.has(message?.type)) {
            void Promise.resolve(vscode.commands.executeCommand(ACTIONS.get(message.type))).catch(() => {});
          }
        }),
      ];
      if (panel.onDidChangeViewState) {
        subscriptions.push(panel.onDidChangeViewState(() => {
          if (overviewActive()) requestOverview();
        }));
      }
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
    get overviewActive() { return overviewActive(); },
    updateOverview({ range, ...report }, force = false) {
      if (!overviewActive()) return;
      const serialized = JSON.stringify(report);
      if (!force && serialized === lastOverview) return;
      lastOverview = serialized;
      send({ type: 'overview', report });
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
      --blue: var(--vscode-charts-blue, #4589ed);
      --good: var(--vscode-charts-green, #45865d);
      --bad: var(--vscode-charts-red, #cf4e50);
      --empty: color-mix(in srgb, currentColor 9%, transparent);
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
    button:focus-visible, select:focus-visible, input:focus-visible, .table:focus-visible, .heat-scroll:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
    }
    .notice { padding: 10px 12px; margin-bottom: 12px; border-left: 3px solid var(--fill); background: var(--track); }
    main { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
    .card { padding: 14px; border: 1px solid var(--line); border-radius: 6px; background: var(--vscode-sideBar-background, var(--track)); min-width: 0; }
    .wide { grid-column: 1 / -1; }
    .metric { font-size: 1.6em; font-weight: 600; line-height: 1.25; font-variant-numeric: tabular-nums; }
    .metric-line { display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 12px; }
    .context-heading { margin-bottom: 10px; }
    .context-heading h2 { margin: 0; }
    .compact-hint {
      display: inline-flex; align-items: center; gap: 7px;
      padding: 2px 9px; border-radius: 999px; font-size: .9em;
      border: 1px solid var(--line); background: var(--track); color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .compact-led {
      width: 9px; height: 9px; border-radius: 50%; flex: none;
      background: color-mix(in srgb, currentColor 28%, transparent);
    }
    .compact-hint.active {
      color: var(--vscode-editor-foreground);
      border-color: color-mix(in srgb, var(--tools) 60%, var(--line));
      background: color-mix(in srgb, var(--tools) 14%, var(--track));
    }
    .compact-hint.active .compact-led {
      background: var(--tools);
      box-shadow: 0 0 7px color-mix(in srgb, var(--tools) 85%, transparent);
    }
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
    .pill {
      display: inline-flex; gap: 3px; padding: 3px; border-radius: 999px;
      border: 1px solid var(--line); background: var(--track);
    }
    .pill button { border-radius: 999px; border-color: transparent; background: transparent; color: inherit; white-space: nowrap; }
    .pill button:hover { background: var(--vscode-list-hoverBackground, var(--empty)); }
    .pill button[aria-selected="true"], .pill button[aria-pressed="true"] {
      background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    }
    .tabs { margin-bottom: 18px; }
    #overview-view { grid-template-columns: minmax(0, 1fr); }
    .overview-toolbar, .card-heading { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
    .overview-toolbar { margin-bottom: 2px; }
    .overview-toolbar label { display: flex; align-items: center; gap: 8px; }
    .overview-toolbar > button { margin-inline-start: auto; }
    .overview-toolbar select, .overview-toolbar input {
      color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
      background: var(--vscode-input-background, var(--vscode-dropdown-background, var(--track)));
      border: 1px solid var(--vscode-input-border, var(--vscode-dropdown-border, var(--line)));
      border-radius: 6px; padding: 5px 8px; font: inherit;
    }
    .overview-custom { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
    .overview-custom button[aria-pressed="true"] {
      background: var(--vscode-button-background); color: var(--vscode-button-foreground);
    }
    .overview-card { border-radius: 12px; padding: clamp(12px, 2vw, 20px); }
    .overview-card h2 { margin: 0; }
    .card-heading { justify-content: space-between; margin-bottom: 14px; }
    .kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 176px), 1fr)); gap: 12px; }
    .kpi { display: flex; flex-direction: column; gap: 5px; }
    .kpi h2 { font-weight: 500; color: var(--muted); }
    .kpi .metric { font-size: clamp(1.85em, 3.4vw, 2.55em); }
    .kpi-details { margin-bottom: auto; }
    .good { color: var(--good); }
    .bad { color: var(--bad); }
    .spark { height: 36px; width: 100%; display: block; margin-top: 5px; }
    .spark-fill { stop-color: var(--blue); }
    .spark-line { stroke: var(--blue); }
    .heat-scroll { overflow: auto; }
    .heat-content { min-width: 370px; }
    .heat-grid { display: grid; grid-auto-flow: column; grid-template: repeat(7, auto) / repeat(53, minmax(0, 1fr)); gap: clamp(2px, 0.35vw, 4px); }
    .heat-cell { aspect-ratio: 1; min-width: 0; border-radius: clamp(1px, 0.32vw, 4px); background: var(--empty); }
    .heat-1 { background: color-mix(in srgb, var(--blue) 32%, transparent); }
    .heat-2 { background: color-mix(in srgb, var(--blue) 55%, transparent); }
    .heat-3 { background: color-mix(in srgb, var(--blue) 78%, transparent); }
    .heat-4 { background: var(--blue); }
    .heat-axis { display: flex; justify-content: space-between; margin-top: 7px; font-size: .85em; }
    .health-rows { display: grid; gap: 7px; }
    .health-row {
      display: grid; align-items: center; grid-template-columns: minmax(5em, 1fr) minmax(0, 3fr) 4.1em;
      gap: clamp(5px, 1.2vw, 16px); font-variant-numeric: tabular-nums;
    }
    .health-row > span:first-child { text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
    .health-row > span:last-child { text-align: end; }
    .health-track { display: grid; grid-template-columns: repeat(32, minmax(0, 1fr)); gap: clamp(1px, 0.3vw, 4px); }
    .health-slot { height: 15px; min-width: 0; border-radius: 3px; background: var(--empty); }
    .health-good { background: var(--good); }
    .health-error { background: var(--bad); }
    .health-recorded { background: color-mix(in srgb, var(--blue) 32%, transparent); }
    .distribution { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); align-items: center; gap: 14px 24px; }
    .rings { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; max-width: 400px; }
    .ring { position: relative; margin: 0; min-width: 0; }
    .ring svg { width: 100%; display: block; }
    .ring-track { stroke: var(--empty); }
    .ring-text { position: absolute; inset: 0; display: grid; place-content: center; text-align: center; pointer-events: none; }
    .ring-text strong { font-size: clamp(.9em, 2vw, 1.45em); font-variant-numeric: tabular-nums; }
    .chart-0 { --chart: var(--blue); }
    .chart-1 { --chart: var(--skills); }
    .chart-2 { --chart: var(--good); }
    .chart-3 { --chart: var(--tools); }
    .chart-4 { --chart: var(--bad); }
    .chart-5 { --chart: var(--vscode-charts-yellow, #bc9f40); }
    .ring-part { stroke: var(--chart); }
    .distribution .swatch { background: var(--chart); }
    .distribution th:not(:first-child), .distribution td:not(:first-child) { text-align: end; }
    @media (max-width: 760px) { .distribution { grid-template-columns: minmax(0, 1fr); } }
    @media (max-width: 650px) { main { grid-template-columns: minmax(0, 1fr); } }
  </style>
</head>
<body>
  <nav class="pill tabs" role="tablist" aria-label="Antigravity Monitor">
    <button id="tab-session" type="button" role="tab" aria-controls="session-view" aria-selected="true">当前会话</button>
    <button id="tab-overview" type="button" role="tab" aria-controls="overview-view" aria-selected="false" tabindex="-1">用量概览</button>
  </nav>
  <div id="session-view" role="tabpanel" aria-labelledby="tab-session">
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
      <div class="card-heading context-heading">
        <h2>上下文窗口</h2>
        <div id="compact-hint" class="compact-hint" role="status" hidden>
          <span class="compact-led" aria-hidden="true"></span>
          <span id="compact-hint-text"></span>
        </div>
      </div>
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
  </div>
  <main id="overview-view" role="tabpanel" aria-labelledby="tab-overview" hidden>
    <div class="overview-toolbar">
      <label>时间范围
        <select id="overview-preset">
          <option value="all">全部时间</option><option value="today">今日</option>
          <option value="24h">最近 24 小时</option><option value="yesterday">昨日</option>
          <option value="week">本周</option><option value="month">本月</option><option value="30d">最近 30 天</option>
          <option value="custom">自定义范围</option>
        </select>
      </label>
      <div id="overview-custom" class="overview-custom" hidden>
        <label>开始 <input id="overview-start" type="datetime-local"></label>
        <label>结束 <input id="overview-end" type="datetime-local" title="留空表示截至当前时间"></label>
        <button id="overview-end-now" type="button" aria-pressed="true" title="清空结束时间，实时统计到现在">至今</button>
      </div>
      <div class="pill" role="group" aria-label="作用域">
        <button type="button" data-scope="all" aria-pressed="true">全部会话</button>
        <button type="button" data-scope="workspace" aria-pressed="false">当前工作区</button>
      </div>
      <button id="overview-refresh" type="button">刷新</button>
    </div>
    <p class="notice" id="overview-notice" role="status">正在读取用量记录…</p>
    <div class="kpis">
      <section class="card overview-card kpi">
        <h2>请求次数</h2><p id="overview-requests" class="metric">—</p>
        <div class="kpi-details">
          <span id="overview-success" class="good"></span> <span id="overview-errors" class="bad"></span>
        </div>
        <div id="spark-requests"></div>
      </section>
      <section class="card overview-card kpi">
        <h2>累计 Token</h2><p id="overview-tokens" class="metric">—</p>
        <div class="kpi-details muted"><p id="overview-token-io"></p><p id="overview-cache"></p></div>
        <div id="spark-tokens"></div>
      </section>
      <section class="card overview-card kpi">
        <h2>估算费用</h2><p id="overview-cost" class="metric">—</p>
        <div class="kpi-details muted"><p id="overview-avg-cost"></p><p id="overview-priced"></p></div>
        <div id="spark-cost"></div>
      </section>
    </div>
    <section class="card overview-card">
      <div class="card-heading">
        <h2>用量热力图</h2>
        <div class="pill" role="group" aria-label="热力图指标">
          <button type="button" data-metric="tokens" aria-pressed="true">Token</button>
          <button type="button" data-metric="requests" aria-pressed="false">请求</button>
          <button type="button" data-metric="cost" aria-pressed="false">费用</button>
        </div>
      </div>
      <div class="heat-scroll" tabindex="0" role="region" aria-label="用量热力图">
        <div class="heat-content"><div class="heat-grid" id="heat-grid"></div><div class="heat-axis muted" id="heat-ticks"></div></div>
      </div>
    </section>
    <section class="card overview-card">
      <div class="card-heading"><h2>模型健康时间线</h2><span class="muted" id="overall-health"></span></div>
      <div class="health-rows" id="health-rows"></div>
    </section>
    <section class="card overview-card">
      <div class="card-heading"><h2>模型用量分布</h2></div>
      <div class="distribution">
        <div class="rings" id="overview-rings"></div>
        <div class="table" tabindex="0" role="region" aria-label="模型用量明细">
          <table aria-label="模型用量明细">
            <thead><tr><th scope="col">模型</th><th scope="col">Token</th><th scope="col">缓存命中率</th><th scope="col">估算费用</th></tr></thead>
            <tbody id="distribution-rows"></tbody>
          </table>
        </div>
      </div>
    </section>
  </main>
  <script nonce="${nonce}">(${runWebview.toString()})(${runOverview.toString()});</script>
</body>
</html>`;
}

function runWebview(runOverview) {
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
  const role = { execution: '执行', planner: '规划', compact: '压缩' };
  const categories = [
    ['system', 'System'], ['skills', 'Skills'], ['tools', 'Tools'],
    ['messages', 'Messages'], ['input', 'Input'], ['free', 'Free'],
  ];
  const anomalyLabels = { cleared: '缓存异常', dropped: '缓存骤降', missed: '连续未命中' };
  let state = {};
  let clockOffset = 0;
  const overview = runOverview(vscode);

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

  function renderContext({ snapshot, model, models, compactionHint }) {
    const known = snapshot?.usedPercent != null;
    const hint = byId('compact-hint');
    hide('compact-hint', !compactionHint);
    if (compactionHint) {
      const lit = compactionHint.shouldCompact;
      hint.className = lit ? 'compact-hint active' : 'compact-hint';
      text('compact-hint-text', (lit ? '建议压缩' : '暂无需压缩') + ' · 压缩 ' +
        usd(compactionHint.compactCostUsd) + (lit ? ' < ' : ' ≥ ') + '冷启动 ' + usd(compactionHint.coldStartCostUsd));
      const detail = '按 ' + compactionHint.assumedCacheHitPercent + '% 缓存命中 + ' +
        fmt(compactionHint.assumedOutputTokens) + ' 输出估算：压缩 ' + usd(compactionHint.compactCostUsd) +
        ' vs 下次 0% 缓存冷启动 ' + usd(compactionHint.coldStartCostUsd);
      const extra = lit
        ? '（预计省 ' + usd(compactionHint.savingsUsd) + '）'
        : compactionHint.breakevenTokens != null ? '（盈亏平衡约 ' + fmt(compactionHint.breakevenTokens) + ' tokens）' : '';
      hint.title = '当前上下文 ' + fmt(compactionHint.contextTokens) + ' tokens · ' + detail + extra;
    }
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
    const sub = value.subagentCost;
    const countsText = value.requestCount + ' 次请求 · ' + value.errorCount + ' 个错误 · ' + value.compactionCount + ' 次压缩';
    text('counts', sub
      ? countsText + ' · ' + sub.subagentCount + ' 个子代理（' + sub.requestCount + ' 次请求）'
      : countsText);
    const totalRequests = sub ? sub.totalRequestCount : value.requestCount;
    const breakdown = sub
      ? '含 ' + sub.subagentCount + ' 个子代理（主会话 ' + usd(sub.mainEstimatedCostUsd) + ' + 子代理 ' + usd(sub.estimatedCostUsd) + '），'
      : '';
    text('cost-note', breakdown + '已估价 ' + value.pricedRequestCount + ' / ' + totalRequests + ' 次请求。' + value.costNote);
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
    if (data?.type === 'tab') overview.selectTab(data.tab);
    if (data?.type === 'overview') overview.render(data.report);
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

function runOverview(vscode) {
  const byId = id => document.getElementById(id);
  const text = (id, value) => { byId(id).textContent = value; };
  const countFormat = new Intl.NumberFormat();
  const compactFormat = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 2 });
  const count = value => countFormat.format(value);
  const compact = value => compactFormat.format(value);
  const percent = value => value == null ? '—' : value.toFixed(1) + '%';
  const money = (value, digits = 2) => value == null ? '—' : '$' + value.toFixed(digits);
  const modelName = id => id === '__other__' ? '其他' : id || '未知模型';
  const metricLabels = { tokens: 'Token', requests: '请求', cost: '费用' };
  const tabs = ['session', 'overview'];
  const scopes = [...document.querySelectorAll('button[data-scope]')];
  const metrics = [...document.querySelectorAll('button[data-metric]')];
  const preset = byId('overview-preset');
  const customGroup = byId('overview-custom');
  const startInput = byId('overview-start');
  const endInput = byId('overview-end');
  const endNow = byId('overview-end-now');
  let scope = 'all';
  let metric = 'tokens';
  let report;

  function formatLocalDateTime(ms) {
    if (!Number.isFinite(ms)) return '';
    const date = new Date(ms);
    const pad = value => String(value).padStart(2, '0');
    return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
      'T' + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function parseLocalDateTime(value) {
    if (typeof value !== 'string') return null;
    const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!match) return null;
    const [, y, mo, d, h, mi, s = '0'] = match;
    const date = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
    if (date.getFullYear() !== Number(y) || date.getMonth() !== Number(mo) - 1 || date.getDate() !== Number(d)) {
      return null;
    }
    const ms = +date;
    return Number.isFinite(ms) ? ms : null;
  }

  function syncEndNow() {
    endNow.setAttribute('aria-pressed', String(!endInput.value));
  }

  function element(tag, value, className) {
    const node = document.createElement(tag);
    if (value != null) node.textContent = value;
    if (className) node.className = className;
    return node;
  }

  function svg(tag, attributes = {}) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
    return node;
  }

  function selectTab(tab) {
    for (const name of tabs) {
      const selected = name === tab;
      const button = byId('tab-' + name);
      button.setAttribute('aria-selected', String(selected));
      button.tabIndex = selected ? 0 : -1;
      byId(name + '-view').hidden = !selected;
    }
  }

  function spark(key, points) {
    const values = points.map(point => point[key]);
    const max = Math.max(1e-12, ...values);
    const coordinates = values.map((value, index) => [index * 160 / (values.length - 1), 33 - 29 * value / max]);
    let line = 'M' + coordinates[0].join(' ');
    for (let index = 1; index < coordinates.length; index++) {
      const [lastX, lastY] = coordinates[index - 1];
      const [x, y] = coordinates[index];
      const mid = (lastX + x) / 2;
      line += ' C' + [mid, lastY, mid, y, x, y].join(' ');
    }
    const gradientId = 'spark-fill-' + key;
    const gradient = svg('linearGradient', { id: gradientId, x1: 0, x2: 0, y1: 0, y2: '100%' });
    gradient.append(svg('stop', { class: 'spark-fill', offset: 0, 'stop-opacity': .28 }),
      svg('stop', { class: 'spark-fill', offset: 1, 'stop-opacity': 0 }));
    const defs = svg('defs');
    defs.append(gradient);
    const chart = svg('svg', { class: 'spark', viewBox: '0 0 160 36', preserveAspectRatio: 'none',
      role: 'img', 'aria-label': metricLabels[key] + '趋势' });
    chart.append(defs, svg('path', { d: line + ' L160 36 H0 Z', fill: 'url(#' + gradientId + ')' }),
      svg('path', { class: 'spark-line', d: line, fill: 'none', 'stroke-width': 1.5,
        'vector-effect': 'non-scaling-stroke', 'stroke-linecap': 'round' }));
    byId('spark-' + key).replaceChildren(chart);
  }

  function renderHeatmap(heatmap) {
    const max = Math.max(0, ...heatmap.cells.map(cell => cell[metric]));
    const cells = document.createDocumentFragment();
    for (const cell of heatmap.cells) {
      const value = cell[metric];
      const level = value > 0 ? Math.max(1, Math.min(4, Math.ceil(value / max * 4))) : 0;
      const block = element('span', null, 'heat-cell heat-' + level);
      block.title = cell.label + ' · ' + metricLabels[metric] + ' ' + (metric === 'cost' ? money(value, 4) : count(value));
      cells.append(block);
    }
    byId('heat-grid').replaceChildren(cells);
    byId('heat-ticks').replaceChildren(...heatmap.ticks.map(tick => element('span', tick)));
  }

  function renderHealth(value) {
    text('overall-health', value.overallSuccessPercent == null ? '' : percent(value.overallSuccessPercent) + ' 成功');
    const rows = document.createDocumentFragment();
    for (const model of value.healthTimeline) {
      const name = element('span', modelName(model.id));
      name.title = name.textContent;
      const track = element('div', null, 'health-track');
      for (const bucket of model.buckets) {
        const status = bucket.errors ? 'error' : bucket.good ? 'good' : bucket.total ? 'recorded' : 'empty';
        const block = element('span', null, 'health-slot health-' + status);
        block.title = bucket.total ? bucket.good + '/' + bucket.total + ' 成功' : '无请求';
        track.append(block);
      }
      const row = element('div', null, 'health-row');
      row.append(name, track, element('span', percent(model.successPercent)));
      rows.append(row);
    }
    if (!value.healthTimeline.length) rows.append(element('p', '此时间范围内暂无请求', 'muted'));
    byId('health-rows').replaceChildren(rows);
  }

  function ring(key, total, entries) {
    const label = key === 'cost' ? '费用 (USD)' : 'Token';
    const format = key === 'cost' ? money : compact;
    const circle = { cx: 60, cy: 60, r: 47, fill: 'none', 'stroke-width': 13 };
    const chart = svg('svg', { viewBox: '0 0 120 120', role: 'img', 'aria-label': '各模型' + label + '占比' });
    chart.append(svg('circle', { ...circle, class: 'ring-track' }));
    const circumference = 2 * Math.PI * circle.r;
    let offset = 0;
    entries.forEach((entry, index) => {
      if (!(entry[key] > 0 && total > 0)) return;
      const share = entry[key] / total;
      const length = share * circumference;
      const segment = svg('circle', {
        ...circle, class: 'ring-part chart-' + index, transform: 'rotate(-90 60 60)',
        'stroke-dasharray': length + ' ' + Math.max(0, circumference - length), 'stroke-dashoffset': -offset,
      });
      const title = svg('title');
      title.textContent = modelName(entry.id) + ' · ' + format(entry[key]) + ' (' + percent(share * 100) + ')';
      segment.append(title);
      chart.append(segment);
      offset += length;
    });
    const caption = element('figcaption', null, 'ring-text');
    caption.append(element('strong', format(total)), element('span', label, 'muted'));
    const figure = element('figure', null, 'ring');
    figure.append(chart, caption);
    return figure;
  }

  function renderDistribution(value) {
    const entries = value.distribution;
    byId('overview-rings').replaceChildren(ring('tokens', value.totalTokens, entries), ring('cost', value.totalCostUsd, entries));
    const rows = document.createDocumentFragment();
    entries.forEach((entry, index) => {
      const row = element('tr', null, 'chart-' + index);
      const cell = row.insertCell();
      const swatch = element('span', null, 'swatch');
      swatch.setAttribute('aria-hidden', 'true');
      cell.append(swatch, modelName(entry.id));
      row.insertCell().textContent = count(entry.tokens);
      row.insertCell().textContent = percent(entry.cacheHitPercent);
      row.insertCell().textContent = money(entry.cost, 4);
      rows.append(row);
    });
    if (!entries.length) {
      const row = element('tr');
      const cell = row.insertCell();
      cell.colSpan = 4;
      cell.textContent = '暂无模型用量';
      rows.append(row);
    }
    byId('distribution-rows').replaceChildren(rows);
  }

  function render(value) {
    report = value;
    preset.value = value.preset;
    scope = value.scope;
    const isCustom = value.preset === 'custom';
    customGroup.hidden = !isCustom;
    if (value.customRange) {
      if (document.activeElement !== startInput) startInput.value = formatLocalDateTime(value.customRange.startMs);
      if (document.activeElement !== endInput) endInput.value = formatLocalDateTime(value.customRange.endMs);
    } else if (isCustom) {
      if (document.activeElement !== startInput) startInput.value = '';
      if (document.activeElement !== endInput) endInput.value = '';
    }
    syncEndNow();
    for (const button of scopes) button.setAttribute('aria-pressed', String(button.dataset.scope === scope));
    const notice = [
      value.invalidRange ? '自定义开始时间晚于结束时间，请调整时间范围。' : '',
      value.immutableWarning ? '部分用量来自只读挂载快照，可能缺少 WAL 中的更新。' : '',
      value.readError ? '部分本地用量记录无法读取。' : '',
    ].filter(Boolean).join(' ');
    text('overview-notice', notice);
    byId('overview-notice').hidden = !notice;
    text('overview-requests', count(value.requestCount));
    text('overview-success', '● ' + count(value.successCount) + ' 成功');
    text('overview-errors', '● ' + count(value.errorCount) + ' 错误');
    text('overview-tokens', compact(value.totalTokens));
    text('overview-token-io', compact(value.inputTokens) + ' 输入 / ' + compact(value.outputTokens) + ' 输出');
    text('overview-cache', '缓存命中 ' + percent(value.cacheHitPercent) + ' (' + compact(value.cacheReadTokens) + ')');
    text('overview-cost', money(value.totalCostUsd));
    text('overview-avg-cost', '单次均价 ' + money(value.avgCostPerPricedRequest));
    text('overview-priced', '已估价 ' + count(value.pricedRequestCount) + ' / ' + count(value.requestCount) + ' 次请求');
    for (const key of Object.keys(metricLabels)) spark(key, value.points);
    renderHeatmap(value.heatmap);
    renderHealth(value);
    renderDistribution(value);
  }

  for (const [index, tab] of tabs.entries()) {
    const button = byId('tab-' + tab);
    const open = next => vscode.postMessage({ type: 'tab', tab: next });
    button.addEventListener('click', () => open(tab));
    button.addEventListener('keydown', event => {
      const next = { ArrowLeft: 1 - index, ArrowRight: 1 - index, Home: 0, End: 1 }[event.key];
      if (next == null) return;
      event.preventDefault();
      open(tabs[next]);
      byId('tab-' + tabs[next]).focus();
    });
  }
  const request = () => {
    const message = { type: 'overview', preset: preset.value, scope };
    if (preset.value === 'custom') {
      message.customStartMs = parseLocalDateTime(startInput.value);
      message.customEndMs = parseLocalDateTime(endInput.value);
    }
    vscode.postMessage(message);
  };
  preset.addEventListener('change', () => {
    const isCustom = preset.value === 'custom';
    customGroup.hidden = !isCustom;
    if (isCustom && !startInput.value && !endInput.value) {
      const today = new Date();
      today.setHours(0, 0, 0, 0);
      startInput.value = formatLocalDateTime(+today);
    }
    syncEndNow();
    request();
  });
  startInput.addEventListener('change', () => { if (preset.value === 'custom') request(); });
  endInput.addEventListener('change', () => { syncEndNow(); if (preset.value === 'custom') request(); });
  endNow.addEventListener('click', () => {
    endInput.value = '';
    syncEndNow();
    if (preset.value === 'custom') request();
  });
  byId('overview-refresh').addEventListener('click', request);
  for (const button of scopes) {
    button.addEventListener('click', () => { scope = button.dataset.scope; request(); });
  }
  for (const button of metrics) {
    button.addEventListener('click', () => {
      metric = button.dataset.metric;
      for (const control of metrics) control.setAttribute('aria-pressed', String(control === button));
      if (report) renderHeatmap(report.heatmap);
    });
  }
  return { selectTab, render };
}

module.exports = { createDetailsPanel };
