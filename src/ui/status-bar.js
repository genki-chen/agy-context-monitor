'use strict';

const MODE_LABELS = {
  exact: '工作区自动追踪',
  related: '工作区自动追踪（父子目录）',
  'global-fallback': '全局回退',
  pinned: '手动锁定',
};
const STATUS_LABELS = {
  waiting: '等待 Antigravity 会话',
  'pinned-missing': '锁定的会话已删除或移动。可恢复自动追踪。',
  'sqlite-unavailable': '当前 VS Code 扩展宿主缺少 node:sqlite，请升级至 VS Code 1.101 及以上版本（内置 Node 22+）。',
  locked: '会话数据库暂时被锁定，正在重试。',
  missing: '会话数据库暂不可用，正在重试。',
  'database-error': '无法读取 Antigravity 会话数据库。',
  'activation-error': '无法刷新 Antigravity 会话。',
};

const number = new Intl.NumberFormat();

function compactTokens(tokens) {
  if (!Number.isFinite(tokens)) return '—';
  if (tokens < 1000) return String(tokens);
  const divisor = tokens >= 1e6 ? 1e6 : 1000;
  return String(Number((tokens / divisor).toFixed(1))) + (divisor === 1e6 ? 'M' : 'k');
}

const asPercent = value => value == null ? '—' : value.toFixed(1) + '%';
const asNumber = value => value == null ? '—' : number.format(value);
const asUsd = value => value == null ? '—' : '$' + value.toFixed(4);

function oneLine(value) {
  return String(value ?? '').replace(/[\r\n\t\u2028\u2029]+/g, ' ').trim();
}

function labelText(value) {
  return oneLine(value).replace(/\$\(/g, '$ (');
}

function makeTooltip(vscode, state) {
  const tooltip = new vscode.MarkdownString();
  tooltip.isTrusted = true;
  const line = (label, value) => {
    tooltip.appendMarkdown('**' + label + '** ');
    tooltip.appendText(oneLine(value));
    tooltip.appendMarkdown('  \n');
  };
  const { status, session, report } = state;
  if (session) {
    line('会话', (session.title ? session.title + ' · ' : '') + session.conversationId);
    line('追踪', MODE_LABELS[session.matchKind]);
  }
  if (status !== 'ok') line('状态', STATUS_LABELS[status] ?? STATUS_LABELS.waiting);
  if (state.immutable) line('数据库', '只读挂载快照，可能缺少尚在 WAL 中的更新。');
  if (report) {
    if (report.model) line('模型', report.model);
    const { context, latestCache, cumulativeCache, performance } = report;
    if (context) {
      let used = asNumber(context.usedTokens) + ' / ' + asNumber(context.maxTokens) + ' · ' +
        asPercent(context.usedPercent);
      if (context.compacted) used += '（压缩后估算）';
      else if (context.source !== 'provider-usage') used += '（本地估算）';
      line('上下文', used);
      if (context.categories.length) line('分类估算', context.categories.map(group =>
        group.label + ' ' + compactTokens(group.tokens)).join(' · '));
    } else {
      line('上下文', '等待模型请求数据');
    }
    line('缓存命中率', '最近 ' + asPercent(latestCache?.hitPercent) + ' · 累计 ' +
      asPercent(cumulativeCache.hitPercent));
    if (latestCache?.assumedWindowMs) {
      line('缓存观察', state.observationExpired ? '5 分钟本地观察窗口已结束' : '5 分钟本地观察窗口内');
    }
    line('性能', asNumber(performance.latestTtftMs) + ' ms TTFT · ' +
      asNumber(performance.latestTps) + ' tok/s');
    const costSuffix = report.subagentCost
      ? '（含 ' + report.subagentCost.subagentCount + ' 个子代理）' : '';
    line('估算费用', asUsd(report.estimatedCostUsd) + costSuffix);
  }
  tooltip.appendMarkdown('\n[打开详情](command:agyMonitor.showDetails) · ' +
    '[用量概览](command:agyMonitor.showOverview) · [切换会话](command:agyMonitor.selectSession) · [刷新](command:agyMonitor.refresh)');
  if (session?.matchKind === 'pinned' || status === 'pinned-missing') {
    tooltip.appendMarkdown(' · [恢复自动追踪](command:agyMonitor.resetAutoTrack)');
  }
  return tooltip;
}

function createStatusBar(vscode, config) {
  const alignment = config.statusBarAlignment === 'left'
    ? vscode.StatusBarAlignment.Left : vscode.StatusBarAlignment.Right;
  const item = vscode.window.createStatusBarItem('agyMonitor.status', alignment, 100);
  item.name = 'Antigravity Context & Cache Monitor';
  item.command = 'agyMonitor.' + config.statusBarClickAction;
  item.show();
  return {
    update(state) {
      const icon = state.session?.matchKind === 'pinned' || state.status === 'pinned-missing' ? '$(pin)' : '$(pulse)';
      const report = state.report;
      const context = report?.context;
      if (context) {
        const usage = (context.compacted ? '~' : '') + compactTokens(context.usedTokens) +
          '/' + compactTokens(context.maxTokens);
        const percent = context.usedPercent == null ? '' : ' (' + asPercent(context.usedPercent) + ')';
        item.text = icon + ' ' + labelText(report.shortModel) + ' ' + usage + percent +
          ' · Cache ' + asPercent(report.latestCache?.hitPercent);
      } else {
        const status = state.status === 'ok' ? '等待模型请求' : state.status === 'pinned-missing'
          ? '锁定会话不可用' : state.status === 'sqlite-unavailable' ? '缺少 SQLite'
            : ['waiting', 'missing', 'locked'].includes(state.status) ? '等待会话' : '读取失败';
        item.text = icon + ' Antigravity · ' + status;
        if (report?.latestCache) item.text += ' · Cache ' + asPercent(report.latestCache.hitPercent);
      }
      const utilization = context?.maxTokens ? context.usedTokens / context.maxTokens * 100 : null;
      item.backgroundColor = utilization == null ? undefined : utilization >= config.criticalThresholdPercent
        ? new vscode.ThemeColor('statusBarItem.errorBackground') : utilization >= config.warnThresholdPercent
          ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined;
      item.tooltip = makeTooltip(vscode, state);
    },
    dispose() { item.dispose(); },
  };
}

module.exports = { createStatusBar, MODE_LABELS, STATUS_LABELS, labelText };
