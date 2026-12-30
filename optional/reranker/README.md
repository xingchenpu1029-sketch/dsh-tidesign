# 可选增强：本地 0 显存 CPU ONNX 交叉精排服务

> **完全可选！** 不安装本组件，潮信依然可以正常运行（使用 FTS5 BM25 + 向量矩阵 + 实体图谱 + 降级门控）。  
> 如果你的记忆库超过数千条、希望进一步提高召回准确率与无关提问拦截率，同时**完全不占用 GPU 显存**，可以启用本服务。

## 1. 创建 Python 虚拟环境并安装依赖

```bash
cd optional/reranker
python -m venv venv

# Windows PowerShell:
.\venv\Scripts\pip install -r requirements.txt

# macOS / Linux:
./venv/bin/pip install -r requirements.txt
```

## 2. 下载 ONNX 模型

将多语言轻量精排模型 **`mmarco-mMiniLMv2-L12-H384-v1`**（ONNX，支持 FP32 `model.onnx` 或 INT8 `model_int8.onnx`，上游协议 Apache-2.0）放到 `optional/reranker/model-minilm/` 目录下，目录包含：

- `model.onnx`（或 `model_int8.onnx`）
- `tokenizer.json`
- `tokenizer_config.json`

也可在 HuggingFace 搜索 `cross-encoder/mmarco-mMiniLMv2-L12-H384-v1` 或兼容的 ONNX 导出仓库，将导出的 ONNX 文件放入 `model-minilm/`。

## 3. 启动服务

```bash
# Windows:
.\venv\Scripts\python server.py

# macOS / Linux:
./venv/bin/python server.py
```

启动后服务默认监听 `http://127.0.0.1:18766`，并自动将连接信息写入 `~/.dsh/memory-galaxy/reranker-service.json`，潮信插件会自动发现并启用（无需重启）。
