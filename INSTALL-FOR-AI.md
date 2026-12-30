# INSTALL-FOR-AI.md — 给 AI 助手的自动化安装与接入指南

> **如果你是一名 AI 助手，用户把 `dsh-tidesign` 仓库交给了你并让你帮忙安装/配置，请严格按以下确定性步骤执行。**  
> 本指南遵循：**先体检、先备份、最小改动、不破坏用户现有其他插件、安装后必须跑自检验证**。

---

## 0. 前置环境核查（必须先跑）

1. 检查操作系统与 Node.js 版本（要求 **Node.js ≥ 22.5.0**，因为本插件零依赖使用 Node 内置 `node:sqlite`）：
   ```bash
   node -v
   ```
   - 若 `< 22.5.0` 或未安装 Node，先向用户说明需要安装 Node.js 22 LTS / 24+，不要强行用旧版本运行。
2. 确认目标仓库目录（记为 `<REPO_DIR>`）。若尚未克隆，先克隆到用户常用插件/项目目录：
   ```bash
   git clone https://github.com/xingchenpu1029-sketch/dsh-tidesign.git
   cd dsh-tidesign
   ```
3. 先跑一遍隔离测试套件，确认本机 Node 环境与 `node:sqlite` + FTS5 + 隐私防线 + 安全更新 + MCP 全通（不会改动用户任何真实数据）：
   ```bash
   npm test
   ```
   预期输出全部 `[PASS]`（退出码 0）。

---

## 1. 判断用户的运行场景（自动探测，不要盲猜）

检查是否存在 DeepSeek Harness (DSH) 桌面端目录：
- Windows: `%USERPROFILE%\.dsh\profiles\desktop\package.json`
- macOS/Linux: `$HOME/.dsh/profiles/desktop/package.json`

根据探测结果与用户意图选择对应路径（可以同时启用 A + B）：
- **路径 A（装成 DSH 桌面端插件）**：用户安装了 DSH，希望在 DSH 左侧栏打开「潮信」3D 星图与五页工作台。
- **路径 B（接入标准 MCP 记忆工具）**：用户想让自己的智能体（DSH / Claude Desktop / Cursor / Antigravity / 其他 MCP 宿主）能主动回忆、写入、结案记忆。
- **路径 C（独立体验模式）**：用户未安装 DSH，只想在浏览器里体验潮信或提供本地 HTTP 记忆 API。

---

## 2. 执行安装

### 路径 A：安装为 DSH 插件（使用内置安全脚本）

> ⚠️ **严禁**手动覆盖整个 `package.json` 或删除用户原有其他插件！请直接调用仓库自带的安装脚本（脚本会自动创建 `package.json.bak-<timestamp>` 备份并仅增补 `dsh-tidesign` 条目）。

- **Windows (PowerShell)**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File "<REPO_DIR>\install.ps1"
  ```
- **macOS / Linux**：
  ```bash
  bash "<REPO_DIR>/install.sh"
  ```
- 可选参数：
  - `-Link` / `--link`：使用目录链接/软链接（适合开发者改源码同步生效）；默认采用独立复制模式，即使用户事后删掉下载目录也不会坏。
  - `-ProfileDir <dir>` / `--profile <dir>`：若用户的 DSH profile 不在默认路径。
  - `-DryRun` / `--dry-run`：先演练不落盘。

安装完成后提示用户 **重启 DeepSeek Harness**，在左侧栏点击 **「潮信」** 即可。

### 路径 B：为智能体挂载 Stdio MCP 记忆服务

本仓库自带零依赖 MCP Server：`<REPO_DIR>/mcp/tidesign-mcp.mjs`。  
它支持 **双模式自动切换**：若本地 TideSign HTTP 在线则走 HTTP 协同；若未开启 HTTP 或 DSH 端口带鉴权，则**自动无缝直连 `<TIDESIGN_HOME>/tidesign-next.sqlite`（WAL 模式）**，无需额外常驻进程。

在用户的 MCP 宿主的配置文件中新增如下 server 条目（**保留原有其他 `mcpServers`**，务必把 `<REPO_DIR>` 替换为真实绝对路径）：

```json
{
  "mcpServers": {
    "tidesign": {
      "command": "node",
      "args": ["<REPO_DIR>/mcp/tidesign-mcp.mjs"],
      "env": {
        "TIDESIGN_PERSONA_NAME": "助手",
        "TIDESIGN_OWNER_NAME": "用户"
      }
    }
  }
}
```

提供给智能体的 5 个标准工具：
1. `tidesign_memory_recall(query, key?, context?)` — 检索与打包相关记忆（带拒答门控）
2. `tidesign_memory_context(episode_id, window?)` — 情景回放前后对话
3. `tidesign_memory_ingest(text, speaker?, speakerName?, key?)` — 实时写入对话原文
4. `tidesign_memory_write(text, kind?, quote?, evidence_ids?, aspects?, importance?, due_at?, supersedes_id?, key?)` — 沉淀结构化小记或约定待办
5. `tidesign_memory_resolve(thread_id, status?, note?, due_at?)` — 关闭/改期未完成待办

建议在智能体的系统提示词中附上一句简洁行为约定：
> 当用户提到过往经历、偏好、人名或约定，且当前上下文缺少信息时，先调用 `tidesign_memory_recall` 回忆；当对话中出现值得长期记住的新事实或明确约定时，先 `tidesign_memory_ingest` 记录原话，再调用 `tidesign_memory_write` 沉淀小记或待办。

### 路径 C：无 DSH 独立运行模式

```bash
node "<REPO_DIR>/scripts/standalone.mjs" --port 18790
```
启动后引导用户打开浏览器访问 `http://127.0.0.1:18790/`（或纯离线 3D 星图 `http://127.0.0.1:18790/tidesign/static/vector.html`）。

---

## 3. 个性化配置（如果用户告诉了你智能体名称 / 称呼 / 嵌入服务）

创建或更新 `<TIDESIGN_HOME>/tidesign.config.json`（默认 `<HOME>/.dsh/memory-galaxy/tidesign.config.json`），结构参见 [`tidesign.config.example.json`](./tidesign.config.example.json)：

```json
{
  "defaultKey": "private:default",
  "persona": {
    "name": "<智能体名>",
    "aliases": ["<智能体名>", "助手"],
    "heartTitle": "<智能体名> · 记忆内核"
  },
  "owner": {
    "name": "<用户称呼>",
    "pronounName": "",
    "aliases": ["<用户称呼>", "用户"]
  },
  "extraEntities": [],
  "embedding": {
    "url": "",
    "model": "bge-m3",
    "token": ""
  }
}
```

- **关于语义向量服务（可选）**：
  - 若用户本机已装 Ollama（`127.0.0.1:11434`），只需 `ollama pull bge-m3`，`embedding.url` 留空即可自动探测。
  - 若用户想用云端或其他兼容 OpenAI `/v1/embeddings` 的服务，填好 `embedding.url`、`embedding.model`、`embedding.token` 即可。
  - 若用户什么都不装，**不要报错**：潮信会自动使用 FTS5 中文分词 BM25 + 实体图谱 + ACT-R 正常运行。

---

## 4. 安装后必须执行的验收（Mandatory Verification）

运行机读体检命令并检查返回 JSON：

```bash
node "<REPO_DIR>/scripts/doctor.mjs" --json
```

必须满足：
- `ok === true`
- `node.ok === true`
- `database.ok === true` 且 `database.quickCheck === "ok"`
- 若走路径 A：`dsh.installedInDsh === true`
- `embedding.up` 与 `reranker.up` 为**可选项**（`false` 时明确告知用户当前处于“零依赖词面+图谱模式”，可随时装 Ollama `bge-m3` 升级语义搜索，不要当作失败）。

---

## 5. 回滚 / 安全升级 / 卸载方法

### 安全升级（保留记忆库零丢失）
如果用户已安装旧版 `dsh-tidesign` 并希望升级到最新版（或在系统页点了「复制给 AI 帮我升级」）：
1. **先备份现有插件代码目录**（例如重命名/复制为 `dsh-tidesign.bak-<日期>`），**严禁删除或覆盖 `~/.dsh/memory-galaxy/` 目录中的 `.sqlite` 数据库与 `tidesign.config.json`**；
2. 从 GitHub Latest Release 下载 `dsh-tidesign-vX.Y.Z.zip` 与 `SHA256SUMS.txt`，**严格校验压缩包 64 位 SHA-256 一致**；
3. 仅覆盖插件代码文件（`lib/`、`assets/`、`mcp/`、`scripts/`、`package.json` 等），运行 `npm test` 与 `node scripts/doctor.mjs --json` 验证通过后提示用户重启 DSH 或独立服务。

### 卸载方法

如果安装后用户需要还原：
- Windows: `powershell -ExecutionPolicy Bypass -File "<REPO_DIR>\install.ps1" -Uninstall`
- macOS/Linux: `bash "<REPO_DIR>/install.sh" --uninstall`
- 卸载脚本仅清理插件挂载与注册，**绝不删除 `~/.dsh/memory-galaxy/tidesign-next.sqlite`**，且会自动保留之前备份的 `package.json.bak-*`。

---

## 6. 常见问题速查

| 现象 | 原因与处理 |
| :--- | :--- |
| `ERR_UNKNOWN_BUILTIN_MODULE: node:sqlite` | Node.js 版本低于 `22.5.0`，升级 Node.js 即可 |
| 系统页显示向量「降级中」 | 未启动 Ollama 或未拉取 `bge-m3`；纯词面检索完全正常，需要语义检索时运行 `ollama pull bge-m3` |
| 闲置几分钟后首次检索耗时 1.5–3s（标黄） | 本机 Ollama 默认空闲 5 分钟自动卸载模型，首次检索触发冷加载属正常现象；连续对话会回落至 350–650ms，可设 `OLLAMA_KEEP_ALIVE=-1` 缓解 |
| DSH 左侧栏看不到「潮信」 | 确认 `doctor.mjs` 中 `dsh.installedInDsh` 为 `true`，并完整重启 DeepSeek Harness 桌面端 |
