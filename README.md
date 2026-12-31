# 潮信 TideSign (`dsh-tidesign`)

![Version](https://img.shields.io/badge/version-v0.9.5-6366f1?style=flat-square)
![License](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)
![Node](https://img.shields.io/badge/Node.js-%E2%89%A522.5.0-339933?style=flat-square)
![Dependencies](https://img.shields.io/badge/runtime%20deps-0%20external-06b6d4?style=flat-square)
![VRAM](https://img.shields.io/badge/VRAM-0%20VRAM%20CPU%20Rerank-f59e0b?style=flat-square)
![MCP](https://img.shields.io/badge/MCP-5%20Stdio%20Tools-8b5cf6?style=flat-square)

> **本地优先的 AI 认知记忆引擎 + 3D 全息记忆星图 + 标准 MCP 工具箱**  
> **日常后台记忆引擎 0 显存占用 · ¥0 外部 LLM API 花销 · 0 外部依赖开箱即用**  
> 既可以作为 **DeepSeek Harness (DSH)** 桌面插件安装，也可以 **独立运行** 或通过 **标准 MCP** 接入任意 AI 智能体（Claude Desktop / Cursor / Antigravity / DSH / 自建 Agent）。  
> *说明：日常后台的记忆写入、检索、CPU 精排与离线做梦整理均不占用显卡显存；仅在前台打开浏览器查看 3D 星图与界面动效时会正常调用显卡进行 WebGL 渲染（切离页面自动暂停）。*

---

## ✨ 5 秒看懂「潮信」能做什么

- **🔒 100% 本地隐私优先**：所有记忆存在本机单一 SQLite 文件（`~/.dsh/memory-galaxy/tidesign-next.sqlite`），不上传云端；内置 L4 亲密隔离 + 密钥/Token/密码/银行卡/GB 校验位身份证防线 + 向量质心多层屏蔽；原文永久保留不物理删除。
- **🔄 插件内安全更新**：默认每 24 小时最多静默检查一次 GitHub Latest Release（3s 超时、断网静默、可随时关闭）；一键更新前自动备份旧插件代码并严格校验 64 位 SHA-256，**绝不触碰 `~/.dsh/memory-galaxy/` 数据库与配置**，并附「复制给 AI 帮我升级」兜底指令。
- **🚀 零外部依赖开箱即用**：只需 **Node.js ≥ 22.5**（使用内置 `node:sqlite`），不用装数据库、不用买 API Key，下载就能跑；需要更强语义理解时，可渐进式接入本地 Ollama 向量或 0 显存 CPU 精排。
- **🌌 3D 记忆星图 + 五页工作台**：
  - **星图**：次世代 WebGL2 丝绸星澜 3D 星图（216 KB，235+ FPS，4-Mip HDR Bloom），支持 **汐澜天穹 / 织梦星环（莫比乌斯）/ 主题星海 / 时光长河** 四大形态与 A/B 双态呼吸/锁定、时间轴火花线回溯、实时召回脉冲、ACT-R 清晰度透视与 **11 项设置本地自动缓存**
  - **检索**：混合检索、高亮命中、证据原文时间轴溯源、注入效果实时预览
  - **注入历史**：按天回看每一轮实际给 AI 注入了哪些记忆、耗时与门控拦截状态
  - **系统**：记忆库、实时同步、离线整理、向量与精排、常驻向量索引、脱敏诊断包、版本与安全更新卡片
  - **架构**：实时管线、模块结构树、更新记录（绿点标识当前版本）
  - **主题工坊**：13 套内置质感主题（含浅色与昼夜模式）、实时调色滑杆、自定义插画/立绘与动态壁纸导入，全局 `Alt+K` 记忆指挥台
- **🧠 五阶段离线「做梦整理」**：支持定时（Nightly）或关机错过后开机自动补跑（Catch-Up，≥20h），自动完成近重复无损融合、偏好变更检测、会话切分摘要与清晰度分层（ACT-R，原文永不删）。
- **🔌 内置标准 MCP 记忆服务**：自带 5 个智能体记忆工具（回忆 / 情景回放 / 写入原文 / 沉淀小记待办 / 结案待办），支持直连本地 SQLite，**甚至不需要常驻后台进程**即可让任意 MCP 智能体拥有长期记忆。

---

## 🤖 最省心的装法：直接把本仓库甩给你的 AI！

如果你不想自己敲命令，直接复制下面这段话发给你的 AI 助手（DSH / Claude / Cursor / Antigravity 等）：

> 请阅读这个仓库的 `INSTALL-FOR-AI.md`（https://github.com/xingchenpu1029-sketch/dsh-tidesign ），帮我在本机安装并配置好「潮信（dsh-tidesign）」。
> - 如果我装了 DeepSeek Harness (DSH)，帮我装成 DSH 插件；
> - 顺便帮我把它的 MCP 记忆工具接上，我的智能体叫「【填你的 AI 名字】」，称呼我为「【填你的称呼】」；
> - 装完帮我跑一遍 `doctor.mjs` 和冒烟测试确认没问题。

仓库里专门准备了给 AI 看的机读安装手册 [**INSTALL-FOR-AI.md**](./INSTALL-FOR-AI.md)，它会自动检测你的系统与路径、提前备份原配置、安全挂载且绝不破坏你原有的其他插件。

---

## 🛠️ 自己动手：三种使用方式（任选其一或全开）

> **前置要求**：已安装 **Node.js ≥ 22.5.0**（推荐 Node 22 LTS 或 Node 24，终端执行 `node -v` 查看）。

先获取代码：

```bash
git clone https://github.com/xingchenpu1029-sketch/dsh-tidesign.git
cd dsh-tidesign
```

### 方式一：安装为 DeepSeek Harness (DSH) 插件（推荐 DSH 用户）

**Windows（PowerShell）**：
```powershell
powershell -ExecutionPolicy Bypass -File .\install.ps1
```

**macOS / Linux**：
```bash
chmod +x ./install.sh && ./install.sh
```

安装脚本会自动：
1. 自动备份你原有的 `~/.dsh/profiles/desktop/package.json`；
2. 把插件干净地安装并登记到 DSH（**绝不改动你原有的任何其他插件**）；
3. 自动运行环境自检。

重启 DeepSeek Harness 后，在左侧栏点 **「潮信」** 即可打开！

### 方式二：给任意支持 MCP 的智能体接上长期记忆

无论你用 **DSH、Claude Desktop、Cursor、Antigravity 还是自建 Agent**，把下面这段配置加进你的 MCP 配置文件即可（把路径换成你本机 `dsh-tidesign` 的绝对路径）：

```json
{
  "mcpServers": {
    "tidesign": {
      "command": "node",
      "args": ["/绝对路径/到/dsh-tidesign/mcp/tidesign-mcp.mjs"],
      "env": {
        "TIDESIGN_PERSONA_NAME": "助手",
        "TIDESIGN_OWNER_NAME": "用户"
      }
    }
  }
}
```

你的智能体会立刻获得 5 个记忆工具：

| 工具名 | 作用 |
| :--- | :--- |
| `tidesign_memory_recall` | 按当前对话检索相关长期记忆（自动带拒答门控，不瞎凑数） |
| `tidesign_memory_context` | 按某条记忆 ID 回放前后若干轮完整对话情景 |
| `tidesign_memory_ingest` | 将重要对话原文实时写入记忆库（幂等去重 + 自动隐私隔离） |
| `tidesign_memory_write` | 由智能体主动沉淀结构化长期小记（`note`）或约定待办（`thread`） |
| `tidesign_memory_resolve` | 约定完成后关闭或改期待办（`done` / `cancelled` / `rescheduled`） |

> 💡 **运行分层与离线边界说明**：
> - **DSH 插件模式**：提供左侧栏五页 Web 工作台 + 3D 星图 + 本地 HTTP API；对话自动注入由宿主桥接或 MCP 接入层按需调用 `/api/next/recall` 完成，记忆引擎本身不擅自改写宿主会话。
> - **Stdio MCP 双模式**：若 DSH 或独立版 HTTP 在线则自动协同，否则无缝直连本地 SQLite WAL；结合 SQLite `PRAGMA data_version` 跨进程变更感知，多进程读写实时同步，无需常驻守护进程即可离线运行。

### 方式三：5 秒零门槛独立体验（不装 DSH 也能玩！）

```bash
npm start
# 等价于：node scripts/standalone.mjs
```

打开浏览器访问 **`http://127.0.0.1:18790/`**（纯离线可直接打开 `http://127.0.0.1:18790/tidesign/static/vector.html`）：
1. 首次空库会自动弹出引导卡，点击 **「一键写入 5 条示例记忆」**（纯虚构的「阳台薄荷换盆」测试数据）；
2. 去 **「检索」** 页搜 `薄荷要换盆吗`，再点 **「预览注入」**，就能看到每轮会给 AI 拼装出什么记忆块；
3. 切回 **「星图」** 拖动体验 3D 记忆星系，或按 `Alt+K` 呼出记忆指挥台，点右上角 `✦` 逛逛 13 套主题与调色工坊！

---

## 📈 三档渐进式增强（全可选，按需升级）

| 档位 | 需要额外装什么 | 获得的能力 |
| :--- | :--- | :--- |
| **Tier 1 · 开箱即用（默认）** | **无（0 依赖）** | SQLite FTS5 中文分词 BM25 + 实体别名图谱 + ACT-R 清晰度 + 3D 星图 + 五页 UI + 5 个 MCP 工具 |
| **Tier 2 · 语义理解（推荐）** | 本地 [Ollama](https://ollama.com/) 执行 `ollama pull bge-m3`（或配置任意 OpenAI 兼容 `/v1/embeddings` API） | 解锁 1024 维常驻 Float32 向量矩阵（WASM SIMD 毫秒全库扫描）、语义跨词召回、近重复自动融合与 L4 向量防线 |
| **Tier 3 · 0 显存交叉精排（进阶）** | 见 [`optional/reranker/README.md`](./optional/reranker/README.md) | 本地 CPU ONNX Cross-Encoder 精排（默认 `mmarco-mMiniLMv2-L12-H384-v1`，约 ~90ms），大幅提升大记忆库精准度与无关提问拒答率，且 **0 显存占用** |

> 只要你本机运行着 Ollama（默认 `http://127.0.0.1:11434`）并拉取了 `bge-m3`，潮信会**自动发现并启用语义向量**，无需额外改代码！

---

## ⚙️ 个性化配置（给你的智能体起名字 / 指定路径）

复制模板到你的数据目录（默认 `~/.dsh/memory-galaxy/tidesign.config.json`）：

```bash
# Windows PowerShell
Copy-Item .\tidesign.config.example.json "$env:USERPROFILE\.dsh\memory-galaxy\tidesign.config.json"

# macOS / Linux
mkdir -p ~/.dsh/memory-galaxy && cp ./tidesign.config.example.json ~/.dsh/memory-galaxy/tidesign.config.json
```

常用配置项（也全部支持 `TIDESIGN_*` 环境变量覆盖）：

```json
{
  "defaultKey": "private:default",
  "persona": {
    "name": "你的AI名字",
    "aliases": ["你的AI名字", "小名", "助手"],
    "heartTitle": "你的AI名字 · 记忆内核"
  },
  "owner": {
    "name": "你的称呼",
    "aliases": ["你的称呼", "用户"]
  },
  "extraEntities": [
    { "canonical": "某位朋友", "kind": "person", "aliases": ["昵称A", "昵称B"] }
  ],
  "embedding": {
    "url": "http://127.0.0.1:11434",
    "model": "bge-m3",
    "token": ""
  }
}
```

常用环境变量一览：
- `TIDESIGN_HOME`：自定义数据与配置根目录（默认 `~/.dsh/memory-galaxy`）
- `TIDESIGN_DB`：自定义 SQLite 数据库绝对路径
- `TIDESIGN_EMBED_URL` / `TIDESIGN_EMBED_MODEL` / `TIDESIGN_EMBED_TOKEN`：自定义向量服务（兼容 Ollama / OpenAI / 硅基流动 / vLLM / LM Studio）
- `TIDESIGN_RERANK_URL` / `TIDESIGN_RERANK_DIR`：自定义可选 CPU 精排服务
- `TIDESIGN_VECTOR_JSONL`：可选，若你已有外部 JSONL 聊天流水，可指向它实现 30 秒增量对账

---

## 📊 实测性能 & 五大硬核黑科技

### 1. 公开基准盲测：AgentSoul 记忆十项全能 S2「雾港接力」（10,000 题）& S1「回声湾」

在完全未针对题库做任何硬编码或调参的前提下，使用公开冻结数据与同轨向量底座独立复现：

| 公开基准与口径 | 潮信 TideSign 0.9.5 | 同轨对照参考 |
| :--- | :--- | :--- |
| **Decathlon S2 · Shared-BGE 512d（10,000 题纯检索 Top-6 覆盖率，无门控）** | **66.77%**（中文 **69.85%** · 英文 **54.45%** · `D02 语义转述` **93.4%** · **P50 5.10 ms**） | 官方 25 系统主榜 `#1 Memory LanceDB Pro 68.56% (57.9ms)`、`#2 dsh-soul 66.75% (240.6ms)`、`#3 SynapseVault 64.52% (211.7ms)`、`Mem0 Local 59.24%` |
| **Decathlon S2 · 纯 FTS5 词面（零向量，10,000 题）** | **63.68%**（中文 `64.28%` · 英文 `61.30%` · **P50 4.19 ms**） | 官方基线 `BM25Plus 61.07%`、`Hybrid RRF 61.35%` |
| **Decathlon S1「回声湾」（150 轮 + 2,590 条干扰，严格因果 `bge-m3` 依据找齐率）** | **93.18%**（`82 / 88`，6 位 + 近 3 轮，P50 ~10 ms） | 官方冻结 ECHO：`23/88`（基础 6 位） / `68/88`（基础 6 + 补查 3） |

> *透明口径说明：S2/S1 以上读数为客观「检索证据覆盖率 / 依据找齐率」（不含云端 LLM 生成作答分），S2 采用与官网 Shared-BGE 主榜字节级一致的 `BAAI/bge-small-zh-v1.5`（512d）ONNX，按纯检索轨道关闭对话拒答门控评测。*

### 2. 真实 20,000+ 条混合对话库实测

在 **20,000+ 条真实私聊 / 群聊混合对话记忆库** 上与传统检索架构实测对比：

| 评测维度 | 传统检索基线 | 潮信 TideSign（四路融合 + 0-VRAM 精排） |
| :--- | :---: | :---: |
| **私聊黄金题 Recall@10**（找得全） | 45.8% | **100.0%** |
| **私聊黄金题 Top-1 命中率**（排得准） | 27.1% | **95.8%** |
| **私聊综合排序分 MRR** | 0.318 | **0.979** |
| **群聊留出题 Recall@10 / Top-1** | — | **100% / 100%** |
| **对抗无关提问误放率**（抗幻觉拒答） | — | **0 / 20（零误插话）** |
| **热态检索耗时 / 后台显存占用 / API 费用** | — | **~150–450 ms · 0 显存 · ¥0** |

> *设计哲学：潮信默认坚持「宁缺毋滥」——面对缺乏明确线索的模糊提问宁可保守留空，也不把无关旧账强行塞进上下文误导 AI。*

### ⚡ 为什么底层日常运行能做到「0 显存、¥0 费用、还又快又准」？

1. **四路融合海选（无业务词表硬编码）+ 尺度不变 RRF + WASM SIMD 内存向量矩阵**
   - 融合 **SQLite FTS5 + `Intl.Segmenter` 中文分词 BM25**、**常驻连续 `Float32Array` 内存向量矩阵（WASM SIMD 点积）**、**数据驱动实体别名 1-hop 联想扩散** 与 **显式/相对时间槽位**；
   - 无精排分支采用 **跨模型尺度不变 RRF + 查询内相对裕度归一化**（O(1) 回填纯词面候选向量），避免不同嵌入模型的余弦偏移压制词面精准命中；同时经 SQLite `PRAGMA data_version` 自动感知外部进程写入，**20,000+ 条向量在 5–10 ms 内完成全库扫描**。
2. **硬锁 0 显存的 CPU 交叉精排小钢炮（~90 ms / ~70 MB 内存）**
   - 可选精排服务（`optional/reranker/server.py`）采用多语言轻量 Cross-Encoder（`mmarco-mMiniLMv2-L12-H384-v1`，0.118B）并**硬锁 `CPUExecutionProvider`**，让后台记忆检索、精排与离线整理全程在 CPU 端完成、不占用显卡显存（仅在前台浏览 3D 星图界面时正常调用 GPU 进行 WebGL 渲染，切离页面自动暂停）；
   - 通过 **ONNX Runtime 全图算子融合（`ORT_ENABLE_ALL`）+ Windows 性能大核解绑（EcoQoS-off）+ 关闭线程空转（`allow_spinning=0`，算完秒睡不拖卡）+ 长度分桶动态 Padding（截断核心 128 token）+ 512 条 LRU 内存缓存**，纯 CPU 批改 18 条决赛候选仅需 **~90 ms**。
3. **双视角人称反幻觉与多信号校准拒答门控（Deictic Resolution + Calibrated Gate）**
   - 专治对话记忆最大痛点——「用户用第一/二人称提问（你/我），而长期小记以第三人称主体记载」的视角错位；
   - 对 Top-3 候选同时用原句做双视角交叉复核，并结合精排、向量、词面与语境先验做多信号校准拒答（无业务词表硬编码），既解决代词漏检又彻底堵住无关闲聊偷渡。
4. **五阶段无损「离线做梦整理」+ ACT-R 认知遗忘曲线（¥0 LLM 花销）**
   - 支持夜间定时（Nightly）与关机/断电错过后开机自动补跑（Catch-Up ≥ 20h），活跃对话自动避让；
   - 纯本地完成近重复无损融合、偏好改口检测、静默会话切分摘要、L4 隐私审计与 ACT-R 清晰度分层——**原文永久保留（`purged = 0`）**，不依赖外部 LLM API。
5. **多层隐私与凭证防护 + 100% 原文证据链 + 零依赖渐进架构**
   - 规则匹配 + 语义质心向量拦截 L4 私密对话，并额外拦截 API Key（`sk-` / `ghp_` / `tvly-` / `AIza` / `AKIA`）、私钥、门锁/账号密码、银行卡号与通过 GB 校验位的 18 位身份证号，绝不进入派生记忆、检索注入与 3D 星图；每条派生小记与待办均强制绑定有效原文证据 ID（缺失证据直接丢弃，绝不挂假证据）；
   - 零外部依赖起步（Node.js ≥ 22.5 内置 `node:sqlite` + 5 工具 Stdio MCP），按需升级本地 Ollama `bge-m3` 或硅基流动等 OpenAI 兼容 API，低配轻薄本与高性能台式机通吃。

---

## 🏗️ 架构一览

```mermaid
flowchart LR
  Agent["DSH / MCP 智能体 / 外部脚本"] -->|"直推 /api/next/ingest 或 MCP"| Ingest["原文入库 & 双层 L4 隐私防护"]
  Ingest --> DB[("tidesign-next.sqlite<br/>原文永不删 + FTS5 + Float32向量矩阵 + 实体图")]
  DB --> Search["四路 RRF 融合检索<br/>FTS5 · 向量 · 图谱1-hop · 时序"]
  Search --> Rerank["可选 0-VRAM CPU 精排 + 多信号校准拒答门控"]
  Rerank --> Recall["MMR 去重 + 微对话情景展开 → 注入块"]
  DB --> Dream["离线做梦整理 (Nightly / 开机补跑≥20h)<br/>融合 · 冲突检测 · 会话摘要 · ACT-R"]
  DB --> UI["五页前端 + 3D 全息记忆星图"]
```

---

## 🧪 自检与测试

```bash
# 一键环境体检（也可加 --json 供脚本/AI 读取）
npm run doctor

# 运行全套隔离冒烟测试（使用系统临时目录，绝不触碰真实记忆库）
npm test
```

---

## 📌 已知特性与后续优化计划

- **🌌 3D 记忆星图已升级次世代 WebGL2 丝绸星澜引擎（v0.9.5）**：全新四大形态（汐澜天穹 / 织梦星环 / 主题星海 / 时光长河）、6 套光谱色盘、3 档画质与 11 项设置持久化缓存均已实装；欢迎在 [Issues](https://github.com/xingchenpu1029-sketch/dsh-tidesign/issues) 里提出更多形态创意或反馈体验问题！
- **⏱️ 本地 Ollama 闲置冷启动保活**：`v0.9.3` 起，当通过原生 Ollama `/api/embed` 端点调用本地 `bge-m3` 时默认附带 `keep_alive: '60m'`（可通过 `TIDESIGN_EMBED_KEEP_ALIVE` 自定义），大幅减少空闲 5 分钟后反复冷加载导致的 1.5–3s 偶发耗时；若使用 `/v1/embeddings` 兼容端点，亦可在系统环境变量设置 `OLLAMA_KEEP_ALIVE=60m` 或 `-1`。

---

## 🧹 安全卸载

运行卸载命令只会移除 DSH 插件登记，**绝不会删除你的本地记忆数据库（`~/.dsh/memory-galaxy`）**：

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\install.ps1 -Uninstall
```
```bash
# macOS / Linux
./install.sh --uninstall
```

---

## 📄 开源协议

[MIT License](./LICENSE)
