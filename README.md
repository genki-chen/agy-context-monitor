# Antigravity Context & Cache Monitor

在 VS Code 状态栏查看 Antigravity 会话的上下文占用与 Prompt 缓存命中率，点击状态栏打开实时详情。扩展使用 Node 内置 SQLite 读取扩展宿主上的会话数据库，运行时无需安装 npm 依赖。定价计算使用内置离线基准。

## 安装

1. 在项目根目录运行 `python3 scripts/package-vsix.py`，生成 `dist/agy-context-monitor-0.2.0.vsix`。
2. 在要监控的 VS Code 窗口中运行 **Extensions: Install from VSIX...**，选择生成的文件。在 Remote SSH 窗口中安装时，确认该扩展显示在 **SSH: 主机名** 的扩展列表内。
3. 启动 Antigravity 会话。扩展默认从扩展宿主的 `~/.gemini/antigravity` 读取数据。可在远端设置中修改 `agyMonitor.appDataDir`。

VS Code 版本须满足扩展清单中的 `^1.85.0`，扩展宿主的 Node 还须提供 `node:sqlite`。已验证 Node 22.23.2 和 VS Code Server Node 24.22.1。宿主缺少 SQLite 时，状态栏会显示诊断。Remote SSH 下，监控和 Antigravity 数据都位于远端 Linux。

## 会话追踪

- 自动追踪先找与当前工作区精确匹配的会话，再找父子目录匹配。匹配组内按主库、非空 WAL 和摘要最近写入时间排序。相差一秒以内的候选优先选运行中的会话。
- 当前工作区没有匹配项时，默认追踪全局最新写入的会话，详情中显示「全局回退」。关闭 `agyMonitor.fallbackToGlobal` 可在无匹配项时等待。
- 通过命令 **Antigravity Monitor: Select / Pin Session** 锁定会话。锁定记录保存在对应的 VS Code 工作区中。会话库删除后可用 **Antigravity Monitor: Resume Auto-Track Latest in Workspace** 恢复自动追踪。
- 默认根据摘要和会话数据库中的父引用排除子代理。打开 `agyMonitor.includeSubagents` 后，可在会话选择器中看到标记为「[子代理]」的条目。摘要尚未写入时，扩展可从会话数据库补取工作区 URI。

## 用量概览

v0.2.0 在详情面板加入「用量概览」标签页。可从状态栏提示中的「用量概览」链接打开，也可运行 **Antigravity Monitor: Show Usage Overview & Heatmap**（`agyMonitor.showOverview`）。

- 默认显示全部时间和全部本地会话。可切换为今日、最近 24 小时、昨日、本周、本月或最近 30 天，也可限定当前工作区。工作区范围包含路径匹配的会话及其子代理。
- 三张趋势卡显示请求数、累计 Token 和估算费用。53 周热力图可即时切换 Token、请求和费用。全部时间按自然日展示 53 周，较短的筛选范围均分为 371 格。
- 模型健康时间线显示最多八个活跃模型的 32 槽请求状态。Token 与费用环图展示前五个模型及「其他」，并列出缓存命中率和估算费用。
- 全部时间的汇总包含缺少时间戳的请求。趋势图、热力图和健康时间槽使用有时间戳的记录。

## 指标口径

- **上下文**按同一次请求的未缓存输入加缓存读取计算已用量。容量来自该请求的上下文元数据。分类按本地记录比例分摊。若 checkpoint 晚于最后一条生成记录，状态栏的 `~` 和详情中的「压缩后估算」表示用量由 checkpoint 推算。
- **Prompt 缓存**命中率为缓存读取除以未缓存输入与缓存读取之和。Gemini、Claude 及 Orchestrator 的五分钟倒计时是从最后一条有效请求起算的本地观察窗口。服务端到期时间未知。
- **性能**展示首 Token 耗时（TTFT）与端到端吞吐（输出 Token 除以 TTFT 与流式耗时之和）。最近 25 条请求显示短间隔、同模型、输入量相近时检测到的缓存骤降。
- **费用**按随包附带的离线 API 基准价估算。估算覆盖有价目的请求，并在面板显示覆盖数。Antigravity 本地未持久化 `cache_write_tokens`，因此缓存写入费用未知。

## 设置

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| `agyMonitor.appDataDir` | `""` | 扩展宿主的数据目录。留空时取 `~/.gemini/antigravity` |
| `agyMonitor.pollIntervalMs` | `2000` | 文件监听的兜底轮询间隔，最小 500 毫秒 |
| `agyMonitor.fallbackToGlobal` | `true` | 无工作区匹配时全局回退 |
| `agyMonitor.includeSubagents` | `false` | 在自动追踪和会话选择器中包含子代理 |
| `agyMonitor.statusBarClickAction` | `"showDetails"` | 打开详情或选择 `"selectSession"` 以打开会话选择器 |
| `agyMonitor.statusBarAlignment` | `"right"` | 状态栏位置，可设为 `"left"` |
| `agyMonitor.warnThresholdPercent` | `75` | 上下文警告阈值 |
| `agyMonitor.criticalThresholdPercent` | `90` | 上下文严重阈值 |

## 开发

```sh
node --test tests/*.test.js
python3 scripts/package-vsix.py
```

空闲会话库优先通过 SQLite 不可变模式读取，避免扫描时生成空 WAL。活跃会话通过普通只读模式读取 WAL。若只读挂载迫使扩展通过不可变快照读取带非空 WAL 的数据库，面板会提示可能缺少 WAL 更新。

许可见 [LICENSE](LICENSE)，参考实现署名见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
