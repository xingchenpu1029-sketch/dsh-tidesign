"""Local 0-VRAM CPU ONNX Cross-Encoder Reranker microservice for dsh-tidesign.

Serves mmarco-mMiniLMv2-L12-H384-v1 (ONNX FP32/INT8, ~90ms/query on CPU) or any compatible
ONNX cross-encoder strictly on CPUExecutionProvider so GPU VRAM remains completely
free for ComfyUI and other local workloads.
"""

from __future__ import annotations

import atexit
from collections import OrderedDict
import hmac
import json
import math
import os
import secrets
import signal
import socket
import sys
import threading
import time
import traceback
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any


SERVICE_NAME = "tidesign-reranker"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 18766
DEFAULT_MODEL_NAME = "mmarco-mMiniLMv2-L12-H384-v1"
DEFAULT_THREADS = 8
DEFAULT_MAX_LENGTH = 256
MIN_MAX_LENGTH = 16
MAX_MAX_LENGTH = 512
MAX_DOCUMENTS = 64
MAX_PAIRS = 128
MAX_TEXT_CHARS = 4000
MAX_BODY_BYTES = 2 * 1024 * 1024
DEFAULT_SUB_BATCH_SIZE = 8
LENGTH_SPREAD_SPLIT_THRESHOLD = 20
PAIR_CACHE_MAX = 512


def utc_iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + f".{int((time.time() % 1) * 1000):03d}Z"


def clamp_int(val: Any, default: int, lo: int, hi: int) -> int:
    try:
        n = int(val)
    except (TypeError, ValueError):
        return default
    return max(lo, min(hi, n))


def safe_sigmoid(logit: float) -> float:
    x = float(logit)
    if not math.isfinite(x):
        return 0.5
    if x >= 0.0:
        if x > 60.0:
            return 1.0
        return 1.0 / (1.0 + math.exp(-x))
    if x < -60.0:
        return 0.0
    ez = math.exp(x)
    return ez / (1.0 + ez)


def clean_text(value: Any, max_chars: int = MAX_TEXT_CHARS) -> str:
    if value is None:
        return ""
    text = str(value).strip()
    if len(text) > max_chars:
        return text[:max_chars]
    return text


def default_base_dir() -> Path:
    return Path(__file__).resolve().parent


def default_discovery_path() -> Path:
    env_path = os.environ.get("TIDESIGN_RERANK_JSON")
    if env_path:
        return Path(env_path)
    home = os.environ.get("USERPROFILE") or str(Path.home())
    return Path(home) / ".dsh" / "memory-galaxy" / "reranker-service.json"


def default_pid_path(base_dir: Path) -> Path:
    env_path = os.environ.get("TIDESIGN_RERANK_PID_FILE")
    if env_path:
        return Path(env_path)
    return base_dir / "service.pid"


def resolve_model_paths(base_dir: Path) -> tuple[Path, Path, Path]:
    env_dir = os.environ.get("TIDESIGN_RERANK_MODEL_DIR")
    if env_dir:
        model_dir = Path(env_dir)
    else:
        minilm_dir = base_dir / "model-minilm"
        if (minilm_dir / "model.onnx").is_file() or (minilm_dir / "model_int8.onnx").is_file():
            model_dir = minilm_dir
        else:
            model_dir = base_dir / "model"
    env_model_path = os.environ.get("TIDESIGN_RERANK_MODEL_PATH")
    if env_model_path:
        model_path = Path(env_model_path)
    else:
        candidates = (
            model_dir / "model.onnx",
            model_dir / "model_int8.onnx",
            model_dir / "onnx" / "model_int8.onnx",
            model_dir / "onnx" / "model.onnx",
        )
        model_path = next((p for p in candidates if p.is_file()), candidates[0])
    tokenizer_path = model_dir / "tokenizer.json"
    return model_dir, model_path, tokenizer_path


def infer_model_name(model_dir: Path, model_path: Path) -> tuple[str, bool]:
    fname = model_path.name.lower()
    dname = model_dir.name.lower()
    quantized = any(tok in fname for tok in ("int8", "qint8", "quant", "uint8"))
    explicit = os.environ.get("TIDESIGN_RERANK_MODEL_NAME", "").strip()
    if explicit:
        return explicit, quantized
    if "minilm" in dname or "minilm" in fname:
        return ("mmarco-mMiniLMv2-L12-H384-int8" if quantized else "mmarco-mMiniLMv2-L12-H384-v1"), quantized
    if "bge" in dname or "bge" in fname:
        return ("bge-reranker-v2-m3-int8" if quantized else "bge-reranker-v2-m3"), quantized
    return (f"{model_dir.name}-{model_path.stem}" if model_dir.name else DEFAULT_MODEL_NAME), quantized


def resolve_pad_id(tokenizer: Any, model_dir: Path, raw_padding: Any = None) -> int:
    pad_cfg = raw_padding if raw_padding is not None else getattr(tokenizer, "padding", None)
    if isinstance(pad_cfg, dict) and pad_cfg.get("pad_id") is not None:
        return int(pad_cfg["pad_id"])
    pad_attr = getattr(pad_cfg, "pad_id", None)
    if pad_attr is not None:
        return int(pad_attr)

    cfg_path = model_dir / "tokenizer_config.json"
    if cfg_path.is_file():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            pad_tok = cfg.get("pad_token")
            if isinstance(pad_tok, dict):
                pad_tok = pad_tok.get("content")
            if isinstance(pad_tok, str) and pad_tok:
                tid = tokenizer.token_to_id(pad_tok)
                if tid is not None:
                    return int(tid)
        except Exception:
            pass

    for candidate in ("<pad>", "[PAD]"):
        tid = tokenizer.token_to_id(candidate)
        if tid is not None:
            return int(tid)

    return 1 if tokenizer.token_to_id("<s>") == 0 else 0


def onnx_type_to_numpy(onnx_type: str, np_mod: Any) -> Any:
    t = str(onnx_type or "").lower()
    if "int32" in t:
        return np_mod.int32
    return np_mod.int64


def extract_logits(raw_output: Any, np_mod: Any) -> list[float]:
    arr = np_mod.asarray(raw_output, dtype=np_mod.float32)
    if arr.ndim == 1:
        vals = arr.tolist()
    elif arr.ndim == 2:
        if arr.shape[1] == 1:
            vals = arr[:, 0].tolist()
        elif arr.shape[1] == 2:
            vals = arr[:, 1].tolist()
        else:
            vals = arr[:, 0].tolist()
    else:
        vals = arr.reshape(-1).tolist()

    out: list[float] = []
    for v in vals:
        fv = float(v)
        out.append(fv if math.isfinite(fv) else 0.0)
    return out


class RerankerEngine:
    """Thread-safe CPU-only ONNX cross-encoder inference engine."""

    def __init__(
        self,
        model_path: Path,
        tokenizer_path: Path,
        model_dir: Path,
        *,
        model_name: str = DEFAULT_MODEL_NAME,
        intra_threads: int = DEFAULT_THREADS,
        sub_batch_size: int = DEFAULT_SUB_BATCH_SIZE,
    ) -> None:
        import numpy as np
        import onnxruntime as ort
        import tokenizers as tok_mod
        from tokenizers import Tokenizer

        if not model_path.is_file():
            raise FileNotFoundError(f"ONNX model file not found: {model_path}")
        if not tokenizer_path.is_file():
            raise FileNotFoundError(f"Tokenizer file not found: {tokenizer_path}")

        self._np = np
        self._truncation_cls = getattr(tok_mod, "Truncation", None)
        self.model_name = model_name
        self.model_path = model_path
        self.quantized = any(tok in model_path.name.lower() for tok in ("int8", "qint8", "quant", "uint8"))
        self.tokenizer_path = tokenizer_path
        self.sub_batch_size = max(1, int(sub_batch_size))
        self._lock = threading.Lock()
        self._pair_cache: OrderedDict[tuple[int, str, str], float] = OrderedDict()
        self.ready = False

        # Load tokenizer and disable fixed padding so we always pad dynamically per batch.
        # Supports both tokenizers >= 1.0 (Tokenizer.compile() -> CompiledTokenizer) and 0.x.
        raw_tokenizer = Tokenizer.from_file(str(tokenizer_path))
        raw_padding = getattr(raw_tokenizer, "padding", None)
        if hasattr(raw_tokenizer, "compile"):
            self._is_tok_v1 = True
            raw_tokenizer.padding = None
            raw_tokenizer.truncation = None
            self.tokenizer = raw_tokenizer.compile()
        else:
            self._is_tok_v1 = False
            self.tokenizer = raw_tokenizer
            self.tokenizer.no_padding()
        self.pad_id = resolve_pad_id(self.tokenizer, model_dir, raw_padding=raw_padding)

        # STRICT 0-VRAM CPUExecutionProvider configuration.
        # Disable intra-op busy-spinning so reranker threads never fight Ollama/DSH/QQ on hybrid CPUs.
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = max(1, int(intra_threads))
        opts.inter_op_num_threads = 1
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
        try:
            opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        except Exception:
            pass

        self.session = ort.InferenceSession(
            str(model_path),
            sess_options=opts,
            providers=["CPUExecutionProvider"],
        )
        providers = list(self.session.get_providers())
        self.provider = providers[0] if providers else "CPUExecutionProvider"
        if self.provider != "CPUExecutionProvider":
            raise RuntimeError(f"Expected CPUExecutionProvider, got: {providers}")

        self.input_names: list[str] = []
        self.input_dtypes: dict[str, Any] = {}
        for inp in self.session.get_inputs():
            self.input_names.append(inp.name)
            self.input_dtypes[inp.name] = onnx_type_to_numpy(inp.type, np)

        if "input_ids" not in self.input_names or "attention_mask" not in self.input_names:
            raise RuntimeError(f"Unexpected ONNX inputs: {self.input_names}")

        self.output_names = [out.name for out in self.session.get_outputs()]

    def _run_chunk(self, chunk_encodings: list[Any], max_len: int) -> list[float]:
        np = self._np
        bs = len(chunk_encodings)
        if bs == 0:
            return []

        max_seq = max((len(enc.ids) for enc in chunk_encodings), default=1)
        max_seq = max(1, min(max_seq, max_len))

        input_ids = np.full((bs, max_seq), self.pad_id, dtype=self.input_dtypes["input_ids"])
        attention_mask = np.zeros((bs, max_seq), dtype=self.input_dtypes["attention_mask"])
        need_type_ids = "token_type_ids" in self.input_names
        token_type_ids = (
            np.zeros((bs, max_seq), dtype=self.input_dtypes["token_type_ids"])
            if need_type_ids
            else None
        )

        for row_idx, enc in enumerate(chunk_encodings):
            ids = enc.ids[:max_seq]
            n = len(ids)
            if n == 0:
                continue
            input_ids[row_idx, :n] = ids
            mask = enc.attention_mask[:n]
            if len(mask) == n:
                attention_mask[row_idx, :n] = mask
            else:
                attention_mask[row_idx, :n] = 1
            if token_type_ids is not None:
                tids = enc.type_ids[:n]
                if len(tids) == n:
                    token_type_ids[row_idx, :n] = tids

        feeds: dict[str, Any] = {
            "input_ids": input_ids,
            "attention_mask": attention_mask,
        }
        if token_type_ids is not None:
            feeds["token_type_ids"] = token_type_ids

        outputs = self.session.run(self.output_names[:1], feeds)
        return extract_logits(outputs[0], np)

    def score_pairs(self, pairs: list[tuple[str, str]], max_length: int = DEFAULT_MAX_LENGTH) -> list[dict[str, Any]]:
        if not pairs:
            return []

        max_len = clamp_int(max_length, DEFAULT_MAX_LENGTH, MIN_MAX_LENGTH, MAX_MAX_LENGTH)
        clean_pairs = [(clean_text(a), clean_text(b)) for a, b in pairs]
        total_n = len(clean_pairs)
        logits: list[float] = [0.0] * total_n

        with self._lock:
            miss_indices: list[int] = []
            miss_pairs: list[tuple[str, str]] = []
            for idx, (a, b) in enumerate(clean_pairs):
                ck = (max_len, a, b)
                cached = self._pair_cache.get(ck)
                if cached is not None:
                    self._pair_cache.move_to_end(ck)
                    logits[idx] = cached
                else:
                    miss_indices.append(idx)
                    miss_pairs.append((a, b))

            if miss_pairs:
                if self._is_tok_v1:
                    trunc = self._truncation_cls(max_length=max_len) if self._truncation_cls else None
                    encodings = self.tokenizer.encode_batch(
                        miss_pairs,
                        padding=None,
                        truncation=trunc,
                    )
                else:
                    self.tokenizer.no_padding()
                    self.tokenizer.enable_truncation(max_length=max_len)
                    encodings = self.tokenizer.encode_batch(miss_pairs)

                n = len(encodings)
                lengths = [len(enc.ids) for enc in encodings]
                spread = (max(lengths) - min(lengths)) if lengths else 0

                miss_logits = [0.0] * n
                if n <= self.sub_batch_size and spread <= LENGTH_SPREAD_SPLIT_THRESHOLD:
                    miss_logits = self._run_chunk(encodings, max_len)
                else:
                    # Bucket by sequence length so short chat memories are never padded
                    # to a single long outlier in the same batch.
                    order = sorted(range(n), key=lambda i: lengths[i])
                    step = self.sub_batch_size
                    for start in range(0, n, step):
                        idxs = order[start : start + step]
                        chunk_encs = [encodings[i] for i in idxs]
                        chunk_logits = self._run_chunk(chunk_encs, max_len)
                        for orig_i, lg in zip(idxs, chunk_logits):
                            miss_logits[orig_i] = lg

                for local_i, orig_idx in enumerate(miss_indices):
                    lg = miss_logits[local_i]
                    logits[orig_idx] = lg
                    a, b = miss_pairs[local_i]
                    ck = (max_len, a, b)
                    self._pair_cache[ck] = lg
                    if len(self._pair_cache) > PAIR_CACHE_MAX:
                        self._pair_cache.popitem(last=False)

        return [
            {
                "index": idx,
                "score": safe_sigmoid(lg),
                "logit": float(lg),
            }
            for idx, lg in enumerate(logits)
        ]

    def warmup(self) -> float:
        t0 = time.perf_counter()
        self.score_pairs([("warmup query", "warmup document")], max_length=64)
        self.ready = True
        return (time.perf_counter() - t0) * 1000.0


def write_text_atomic(target: Path, content: str, *, mode_0600: bool = False) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = target.with_name(f"{target.name}.tmp.{os.getpid()}")
    tmp_path.write_text(content, encoding="utf-8")
    if mode_0600:
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
    os.replace(tmp_path, target)
    if mode_0600:
        try:
            os.chmod(target, 0o600)
        except OSError:
            pass


def write_service_files(
    discovery_path: Path,
    pid_path: Path,
    *,
    port: int,
    token: str,
    model_name: str,
    pid: int,
) -> dict[str, Any]:
    payload = {
        "schema": 1,
        "port": int(port),
        "token": token,
        "model": model_name,
        "pid": int(pid),
        "updatedAt": utc_iso_now(),
    }
    write_text_atomic(pid_path, f"{pid}\n", mode_0600=False)
    write_text_atomic(discovery_path, json.dumps(payload, indent=2) + "\n", mode_0600=True)
    return payload


def cleanup_service_files(discovery_path: Path, pid_path: Path, pid: int) -> None:
    try:
        if pid_path.is_file():
            raw_pid = pid_path.read_text(encoding="utf-8").strip()
            if raw_pid == str(pid):
                pid_path.unlink(missing_ok=True)
    except OSError:
        pass

    try:
        if discovery_path.is_file():
            data = json.loads(discovery_path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and int(data.get("pid", -1)) == int(pid):
                discovery_path.unlink(missing_ok=True)
    except Exception:
        pass


_CLIENT_DISCONNECT_ERRORS = (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)


def _is_client_disconnect(exc: BaseException) -> bool:
    if isinstance(exc, _CLIENT_DISCONNECT_ERRORS):
        return True
    if isinstance(exc, OSError):
        if getattr(exc, "winerror", None) in (10053, 10054):
            return True
        if getattr(exc, "errno", None) in (32, 104, 10053, 10054):
            return True
    return False


class RerankerHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    # Avoid Windows SO_REUSEADDR allowing two processes to bind the same port.
    allow_reuse_address = os.name != "nt"

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc = sys.exc_info()[1]
        if exc is not None and _is_client_disconnect(exc):
            return
        super().handle_error(request, client_address)

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[BaseHTTPRequestHandler],
        *,
        engine: RerankerEngine,
        token: str,
        started_at: float,
    ) -> None:
        self.engine = engine
        self.token = token
        self.started_at = started_at
        super().__init__(server_address, handler_cls)


class RerankerHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server: RerankerHTTPServer

    def log_message(self, format: str, *args: Any) -> None:
        if os.environ.get("TIDESIGN_RERANK_VERBOSE") == "1":
            sys.stderr.write(f"[{SERVICE_NAME}] {self.address_string()} - {format % args}\n")
            sys.stderr.flush()

    def _send_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)
        except OSError as exc:
            if not _is_client_disconnect(exc):
                raise
        finally:
            self.close_connection = True

    def _check_auth(self) -> bool:
        auth = self.headers.get("Authorization", "")
        if not auth.startswith("Bearer "):
            return False
        provided = auth[7:].strip()
        expected = self.server.token
        return bool(provided) and hmac.compare_digest(provided, expected)

    def _read_json_body(self) -> tuple[dict[str, Any] | None, tuple[int, str] | None]:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return None, (HTTPStatus.LENGTH_REQUIRED, "missing_content_length")
        try:
            length = int(raw_len)
        except ValueError:
            return None, (HTTPStatus.BAD_REQUEST, "invalid_content_length")
        if length < 0:
            return None, (HTTPStatus.BAD_REQUEST, "invalid_content_length")
        if length > MAX_BODY_BYTES:
            return None, (HTTPStatus.REQUEST_ENTITY_TOO_LARGE, "payload_too_large")

        raw = self.rfile.read(length) if length > 0 else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            return None, (HTTPStatus.BAD_REQUEST, "invalid_json")
        if not isinstance(data, dict):
            return None, (HTTPStatus.BAD_REQUEST, "body_must_be_object")
        return data, None

    def do_GET(self) -> None:
        path = self.path.split("?", 1)[0]
        if path != "/health":
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "not_found"})
            return

        eng = self.server.engine
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "status": "ok",
                "service": SERVICE_NAME,
                "model": eng.model_name,
                "modelFile": eng.model_path.name,
                "quantized": bool(getattr(eng, "quantized", False)),
                "provider": eng.provider,
                "ready": bool(eng.ready),
                "pid": os.getpid(),
                "uptimeSec": round(max(0.0, time.monotonic() - self.server.started_at), 2),
            },
        )

    def do_POST(self) -> None:
        path = self.path.split("?", 1)[0]
        if path not in ("/v1/rerank", "/v1/score_pairs"):
            self._send_json(HTTPStatus.NOT_FOUND, {"ok": False, "error": "not_found"})
            return

        if not self._check_auth():
            self._send_json(HTTPStatus.UNAUTHORIZED, {"ok": False, "error": "unauthorized"})
            return

        body, err = self._read_json_body()
        if err is not None or body is None:
            code, msg = err or (HTTPStatus.BAD_REQUEST, "invalid_request")
            self._send_json(int(code), {"ok": False, "error": msg})
            return

        try:
            if path == "/v1/rerank":
                self._handle_rerank(body)
            else:
                self._handle_score_pairs(body)
        except OSError as exc:
            if _is_client_disconnect(exc):
                self.close_connection = True
                return
            sys.stderr.write(f"[{SERVICE_NAME}] request error on {path}: {exc}\n")
            traceback.print_exc(file=sys.stderr)
            sys.stderr.flush()
            self._send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"ok": False, "error": "inference_error", "detail": str(exc)[:200]},
            )
        except Exception as exc:
            sys.stderr.write(f"[{SERVICE_NAME}] request error on {path}: {exc}\n")
            traceback.print_exc(file=sys.stderr)
            sys.stderr.flush()
            self._send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"ok": False, "error": "inference_error", "detail": str(exc)[:200]},
            )

    def _handle_rerank(self, body: dict[str, Any]) -> None:
        query = body.get("query")
        documents = body.get("documents")
        if not isinstance(query, str):
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "query_must_be_string"})
            return
        if not isinstance(documents, list):
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "documents_must_be_list"})
            return

        max_length = clamp_int(body.get("max_length"), DEFAULT_MAX_LENGTH, MIN_MAX_LENGTH, MAX_MAX_LENGTH)
        top_n_raw = body.get("top_n")
        top_n: int | None = None
        if top_n_raw is not None:
            top_n = clamp_int(top_n_raw, MAX_DOCUMENTS, 1, MAX_DOCUMENTS)

        capped_docs = documents[:MAX_DOCUMENTS]
        t0 = time.perf_counter()
        if not capped_docs:
            self._send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "model": self.server.engine.model_name,
                    "took_ms": 0.0,
                    "results": [],
                },
            )
            return

        pairs = [(query, clean_text(doc)) for doc in capped_docs]
        scored = self.server.engine.score_pairs(pairs, max_length=max_length)
        scored.sort(key=lambda item: (-item["score"], item["index"]))
        if top_n is not None:
            scored = scored[:top_n]
        took_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "model": self.server.engine.model_name,
                "took_ms": took_ms,
                "results": scored,
            },
        )

    def _handle_score_pairs(self, body: dict[str, Any]) -> None:
        raw_pairs = body.get("pairs")
        if not isinstance(raw_pairs, list):
            self._send_json(HTTPStatus.BAD_REQUEST, {"ok": False, "error": "pairs_must_be_list"})
            return

        max_length = clamp_int(body.get("max_length"), DEFAULT_MAX_LENGTH, MIN_MAX_LENGTH, MAX_MAX_LENGTH)
        capped = raw_pairs[:MAX_PAIRS]

        pairs: list[tuple[str, str]] = []
        for idx, item in enumerate(capped):
            if not isinstance(item, (list, tuple)) or len(item) != 2:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"ok": False, "error": f"invalid_pair_at_{idx}"},
                )
                return
            pairs.append((clean_text(item[0]), clean_text(item[1])))

        t0 = time.perf_counter()
        scores = self.server.engine.score_pairs(pairs, max_length=max_length) if pairs else []
        took_ms = round((time.perf_counter() - t0) * 1000.0, 2)

        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "model": self.server.engine.model_name,
                "took_ms": took_ms,
                "scores": scores,
            },
        )


def ensure_port_available(host: str, port: int) -> None:
    if port == 0:
        return
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        if os.name != "nt":
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, port))


def configure_logging(base_dir: Path) -> None:
    log_path = Path(os.environ.get("TIDESIGN_RERANK_LOG_FILE") or (base_dir / "server.log"))
    need_file = (sys.stdout is None) or (sys.stderr is None) or bool(os.environ.get("TIDESIGN_RERANK_LOG_FILE"))
    if not need_file:
        return
    try:
        if log_path.is_file() and log_path.stat().st_size > 2 * 1024 * 1024:
            log_path.write_text("", encoding="utf-8")
        fp = open(log_path, "a", encoding="utf-8", buffering=1)
        sys.stdout = fp
        sys.stderr = fp
    except Exception:
        pass


def disable_windows_ecoqos() -> None:
    """Prevent Windows 11 Thread Director from demoting headless pythonw.exe onto slow E-cores."""
    if os.name != "nt":
        return
    try:
        import ctypes

        k32 = ctypes.windll.kernel32
        k32.GetCurrentProcess.restype = ctypes.c_void_p
        k32.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        k32.SetPriorityClass.restype = ctypes.c_int
        k32.SetProcessInformation.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
        k32.SetProcessInformation.restype = ctypes.c_int

        h = k32.GetCurrentProcess()
        # ABOVE_NORMAL_PRIORITY_CLASS (0x00008000)
        ok_prio = k32.SetPriorityClass(h, 0x00008000)

        class PROCESS_POWER_THROTTLING_STATE(ctypes.Structure):
            _fields_ = [
                ("Version", ctypes.c_uint32),
                ("ControlMask", ctypes.c_uint32),
                ("StateMask", ctypes.c_uint32),
            ]

        # ProcessPowerThrottling = 4, PROCESS_POWER_THROTTLING_EXECUTION_SPEED = 1, StateMask = 0 (disable)
        pt = PROCESS_POWER_THROTTLING_STATE(1, 1, 0)
        ok_eco = k32.SetProcessInformation(h, 4, ctypes.byref(pt), ctypes.sizeof(pt))
        print(f"[{SERVICE_NAME}] win32 p-core boost prio_ok={ok_prio} ecoqos_off_ok={ok_eco}", flush=True)
    except Exception as e:
        print(f"[{SERVICE_NAME}] win32 p-core boost skipped: {e}", flush=True)


def main() -> int:
    started_at = time.monotonic()
    base_dir = default_base_dir()
    configure_logging(base_dir)
    disable_windows_ecoqos()
    host = os.environ.get("TIDESIGN_RERANK_HOST", DEFAULT_HOST)
    port = clamp_int(os.environ.get("TIDESIGN_RERANK_PORT"), DEFAULT_PORT, 0, 65535)
    threads = clamp_int(os.environ.get("TIDESIGN_RERANK_THREADS"), DEFAULT_THREADS, 1, 64)
    sub_batch = clamp_int(os.environ.get("TIDESIGN_RERANK_BATCH_SIZE"), DEFAULT_SUB_BATCH_SIZE, 1, 64)
    token = os.environ.get("TIDESIGN_RERANK_TOKEN") or secrets.token_hex(24)

    # Fail fast before allocating ~388-544MB ONNX weights if another instance owns the port.
    ensure_port_available(host, port)

    model_dir, model_path, tokenizer_path = resolve_model_paths(base_dir)
    model_name, quantized = infer_model_name(model_dir, model_path)
    discovery_path = default_discovery_path()
    pid_path = default_pid_path(base_dir)
    pid = os.getpid()

    print(
        f"[{SERVICE_NAME}] loading model={model_path} name={model_name} quantized={quantized} threads={threads} provider=CPUExecutionProvider",
        flush=True,
    )
    engine = RerankerEngine(
        model_path=model_path,
        tokenizer_path=tokenizer_path,
        model_dir=model_dir,
        model_name=model_name,
        intra_threads=threads,
        sub_batch_size=sub_batch,
    )

    warmup_ms = engine.warmup()
    print(
        f"[{SERVICE_NAME}] warmup ok in {warmup_ms:.1f}ms inputs={engine.input_names} pad_id={engine.pad_id}",
        flush=True,
    )

    httpd = RerankerHTTPServer(
        (host, port),
        RerankerHandler,
        engine=engine,
        token=token,
        started_at=started_at,
    )
    bound_port = int(httpd.server_address[1])

    cleaned = threading.Event()

    def _cleanup() -> None:
        if not cleaned.is_set():
            cleaned.set()
            cleanup_service_files(discovery_path, pid_path, pid)

    atexit.register(_cleanup)

    def _request_shutdown(signum: int, _frame: Any) -> None:
        print(f"[{SERVICE_NAME}] received signal {signum}, shutting down...", flush=True)
        threading.Thread(target=httpd.shutdown, daemon=True).start()

    for sig_name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        sig = getattr(signal, sig_name, None)
        if sig is not None:
            try:
                signal.signal(sig, _request_shutdown)
            except (OSError, ValueError):
                pass

    write_service_files(
        discovery_path,
        pid_path,
        port=bound_port,
        token=token,
        model_name=model_name,
        pid=pid,
    )
    print(
        f"[{SERVICE_NAME}] listening on http://{host}:{bound_port} pid={pid} discovery={discovery_path}",
        flush=True,
    )

    try:
        httpd.serve_forever(poll_interval=0.5)
    finally:
        httpd.server_close()
        _cleanup()
        print(f"[{SERVICE_NAME}] stopped cleanly", flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
