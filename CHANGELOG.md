# 更新记录 (Changelog)

## v0.9.3 (2026-12-30) — 尺度不变 RRF 融合 + 六项底层严谨性修复 + 插件内安全一键更新 + 架构大整理
- **跨模型尺度不变 RRF 融合（`lib/search.mjs`）**：
  - 移除无精排分支中未经归一化的原始余弦偏移，改为平衡 1:1 秩融合（`RRF_K = 25`）+ O(1) 纯词面候选向量回填 + 查询内相对裕度归一化（跨 `bge-m3` / `bge-small-zh` / `Qwen3` 等不同嵌入模型尺度不变）。
  - 在公开 AgentSoul Decathlon S2（10,000 题，Shared-BGE 512d 同轨盲测）中总证据覆盖率由 `63.92%` 提升至 **`66.77%`**（中文 `69.85%`、英文 `+10.95pp` 至 `54.45%`、`D02 语义转述 93.4%`、P50 `5.10ms`）；S1「回声湾」（`bge-m3 1024d`）依据找齐率同步升至 **`93.18%`（82/88）**。
- **六项底层严谨性修复**：
  - **ACT-R 清晰度接入排序（`lib/decay.mjs`）**：`activationScore()` 正式引入五档清晰度权重（`vivid 1.0 / clear 0.85 / fuzzy 0.65 / trace 0.35 / forgotten 0.1`），无损衰减与偏好改口降级真正影响排序。
  - **全写入口索引与敏感一致性（`lib/routes-next.mjs`）**：`POST /api/next/write` 补齐实时 `upsertFtsDoc()` 与 `isL4Text / isSensitiveText` 自动隔离。
  - **跨进程写变更感知（`lib/vec-index.mjs` & `lib/fts-index.mjs`）**：引入 SQLite `PRAGMA data_version` 轻量探测，当外部进程（如 Stdio MCP 直连模式）写入同一数据库时自动刷新内存向量矩阵与 FTS5 同步状态。
  - **离线做梦与自动提炼严谨化（`lib/dreamer.mjs` & `lib/automaton.mjs`）**：可选本地 LLM 反思未返回有效 `source_ids` 时直接丢弃绝不挂假证据；近重复小记融合保留 `winner.meta.mergedNotes` 留痕；清理死参数 `pairScoreFn`；待办自动结案收紧至排除否定/假设句并提高相似度与主题词门槛。
  - **凭证/密钥防线与无向量去重（`lib/privacy-l4.mjs` & `lib/retrieve.mjs`）**：新增 `isSecretCredentialText` 拦截 API Key / 私钥 / 密码 / 银行卡 / GB 校验位 18 位身份证号（与 L4 区分且零误杀）；无向量去重补齐数字模板折叠与字符二元组 Jaccard。
  - **Ollama 常驻保活与文档口径校准（`lib/embed-client.mjs` & `README.md`）**：原生 `/api/embed` 请求默认携带 `keep_alive: '60m'`（可经 `TIDESIGN_EMBED_KEEP_ALIVE` 配置）；全仓库口径校准为「多信号校准拒答门控 / 无业务词表硬编码」。
- **插件内每日自动检更新 + 安全一键更新（`lib/updater.mjs` / `lib/routes-ui.mjs` / `lib/client.js`）**：
  - 每 24h 最多静默扫描一次 GitHub Latest Release（3s 超时、断网静默、系统页提供开关）；
  - 一键更新前先完整备份旧插件目录、下载官方 Release zip 并强制校验 64 位 SHA-256、仅覆盖白名单插件代码文件（**绝不触碰 `~/.dsh/memory-galaxy/` 数据库与用户配置**），并附「复制给 AI 帮我升级」一键兜底指令。
- **架构大整理与全通用单轨化**：
  - 新增单一真相工具模块 `lib/utils.mjs`（统一 `TIDESIGN_VERSION` 与共享辅助函数），彻底消除跨 15 个文件的重复工具定义与零散版本号；
  - 将 766 行的 `lib/index.js` 拆分为 `lib/http-helpers.mjs`、`lib/routes-ui.mjs`、`lib/routes-next.mjs`、`lib/schedulers.mjs` 与 65 行极简入口；将 `lib/search.mjs` 602 行主检索拆分为「候选召回 / 精排打分 / 拒答门控」三阶段清晰管线；
  - 完善 `lib/runtime-config.mjs` 通用配置接口（支持可选 `owner.pronounName` 与 `persona.cores`），所有外接智能体与本地环境共享同一套零硬编码后端代码；
  - 新增 `test/p0-and-updater.test.mjs` 全面覆盖 P0 修复、跨进程同步、模块化接口与安全更新防线。
- 帅气的梳理了一遍代码，不解释😎

## v0.9.1 (2026-12-30) — 开源通用版 + 高帧率渲染 + 全页数据校准
- **开源通用版能力**：
  - 新增跨平台配置中心（`lib/runtime-config.mjs` + `tidesign.config.example.json`），支持自定义智能体名称、用户称呼、实体别名、嵌入服务与数据目录。
  - 新增零依赖标准 Stdio MCP 服务（`mcp/tidesign-mcp.mjs`），提供 5 项认知记忆工具，支持 HTTP 协同与直连 SQLite 双模式，一键接入 DSH / Claude Desktop / Cursor / Antigravity 等任意 MCP 智能体。
  - 新增无 DSH 独立运行启动器（`scripts/standalone.mjs`）、环境体检脚本（`scripts/doctor.mjs`）、Windows/macOS/Linux 一键安装脚本（`install.ps1` / `install.sh`）及隔离冒烟测试（`test/smoke.test.mjs`）。
- **高帧率 GPU 渲染优化**：精简高频列表、输入框与指标卡的冗余 `backdrop-filter` 层级，叠色磨砂改用预羽化多层渐变，WebGL 着色器采用高性能渲染并平滑节流。
- **全页数据校准与界面精简**：
  - 检索页切换为真实分层统计与 ACT-R 五档清晰度分布，展示精排耗时与精排分。
  - 注入历史增加「门控拦截」标识与清晰说明。
  - 系统页升级为六张实时状态卡（记忆库、实时同步、离线整理、向量与精排、常驻向量索引、运行与诊断），手动操作支持「离线整理」预览与确认执行。
  - 架构页结构与更新记录对齐当前实况，并在当前运行版本号旁标出绿点；指挥台热键设为 `Alt+K`。

## v0.9.0 (2026-12-29) — 离线做梦整理引擎 + 前端视觉升级
- 新增五阶段离线做梦整理引擎（`lib/dreamer.mjs`）：定时 Nightly 与夜间关机自动补跑 Catch-Up（启动缓冲 180s，距上次 ≥20h 自动补跑，活跃对话自动避让），全程无损（`purged = 0`）。
- 前端新增纯 `translate3d` 无闪推屏切页、记忆指挥台、星图↔检索双向定位、发光证据时间轴、记忆潮汐波形图、13 套内置质感主题、实时调色工坊与动态壁纸导入。

## v0.8.0 (2026-12-29) — 四路混合检索与本地交叉精排
- 四路无硬编码融合检索引擎：SQLite FTS5 + `Intl.Segmenter` BM25、常驻 Float32Array 向量矩阵 + WASM SIMD 点积、数据驱动实体别名图 + 1-hop 联想扩散、时间槽位与 ACT-R 激活度。
- 新增可选本地 0 显存 CPU ONNX 交叉精排与多信号校准拒答门控。
- 无损生命周期与规则 + 质心向量双层 L4 隐私防护；毫秒级直推写入与智能体主动记忆闭环。

## v0.7.0 (2026-12-28) — 双层记忆与证据溯源
- 记忆底层重构为原文层（`v7_episodes`）与派生层（`v7_notes` / `v7_threads`），所有派生记忆绑定原文证据链，支持 `GET /api/evidence` 溯源与 8 类语义标签。

## v0.6.0 (2026-12-24) — 3D 全息记忆星图与主题系统
- 新增 3D 全息记忆星图（五种星图形态、时间回溯、召回脉冲）、多套视觉主题、五页工作台与空库首启一键示例引导。
