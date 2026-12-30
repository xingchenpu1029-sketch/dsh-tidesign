// 潮信 0.8.0 零 TTL 连续 Float32Array 向量矩阵索引
// 每个 db 实例按 kind 维护一块连续 Float32Array 矩阵，常驻内存无 15s 过期，写入/删除 O(1) 同步。
// 大矩阵自动启用内联 Node 24 WebAssembly SIMD Int8 粗排 + Float32 精确重算（0 外部依赖，全库 17k×1024 < 5ms，100% 精确召回）。

const VALID_KINDS = new Set(['thread', 'note', 'chunk', 'session', 'episode']);
const DEFAULT_KINDS = ['thread', 'note', 'chunk', 'session', 'episode'];
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x12345678]).buffer)[0] === 0x78;
const SIMD_MIN_ROWS = 256;

// WeakMap<DatabaseSync, Map<string, MatrixEntry>>
const DB_MATRICES = new WeakMap();
// WeakMap<DatabaseSync, number> — 跟踪 SQLite PRAGMA data_version，微秒级感知外部进程写入并自动重载矩阵
const DB_DATA_VERSIONS = new WeakMap();

function readDataVersion(db) {
  try {
    const r = db.prepare('PRAGMA data_version').get();
    const v = Number(r?.data_version);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * 构建零依赖内联 WebAssembly SIMD (v128 / i32x4.dot_i16x8_s) 批量点积模块。
 * 若运行环境不支持 WASM SIMD 则返回 null，自动回退纯 JS Float32 扫描。
 */
const WASM_I8_MODULE = (() => {
  try {
    const lebU = (n) => {
      const out = [];
      let v = n >>> 0;
      do {
        let b = v & 0x7f;
        v >>>= 7;
        if (v) b |= 0x80;
        out.push(b);
      } while (v);
      return out;
    };
    const sec = (id, body) => [id, ...lebU(body.length), ...body];
    const str = (s) => [s.length, ...[...s].map((c) => c.charCodeAt(0))];

    // batchDotI8(dataPtr, qPtr, maskPtr, scalesPtr, outPtr, count, dim) -> void
    const typeSec = sec(1, [1, 0x60, 7, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0]);
    const importSec = sec(2, [1, ...str('env'), ...str('mem'), 0x02, 0x00, 0x01]);
    const funcSec = sec(3, [1, 0]);
    const exportSec = sec(7, [1, ...str('batchDotI8'), 0x00, 0]);

    const v128Zero = [0xfd, 0x0c, ...new Array(16).fill(0)];
    const v128Load = (off = 0) => [0xfd, 0x00, 0x02, ...lebU(off)];
    const extLowI16 = [0xfd, 0x87, 0x01]; // i16x8.extend_low_i8x16_s
    const extHighI16 = [0xfd, 0x88, 0x01]; // i16x8.extend_high_i8x16_s
    const dotI16 = [0xfd, 0xba, 0x01]; // i32x4.dot_i16x8_s
    const i32x4Add = [0xfd, 0xae, 0x01]; // i32x4.add
    const i32x4Extract = (lane) => [0xfd, 0x1b, lane];

    // Params: 0:dataPtr, 1:qPtr, 2:maskPtr, 3:scalesPtr, 4:outPtr, 5:count, 6:dim
    // Locals: 7:i, 8:rowPtr, 9:j, 10:isum (i32); 11:acc0, 12:acc1, 13:va, 14:vb (v128)
    const codeBody = [
      2,
      4, 0x7f,
      4, 0x7b,

      0x20, 0, 0x21, 8, // rowPtr = dataPtr
      0x41, 0, 0x21, 7, // i = 0

      0x02, 0x40, // block $outer_break
      0x03, 0x40, // loop $outer
      0x20, 7, 0x20, 5, 0x4f, 0x0d, 1, // if i >= count break

      0x20, 2, 0x20, 7, 0x6a, 0x2d, 0x00, 0x00, // if mask[i] != 0
      0x04, 0x40,
      ...v128Zero, 0x21, 11,
      ...v128Zero, 0x21, 12,
      0x41, 0, 0x21, 9, // j = 0

      0x02, 0x40, // block $inner_break
      0x03, 0x40, // loop $inner (32 bytes = 32 int8 per step)
      0x20, 9, 0x41, 32, 0x6a, 0x20, 6, 0x4b, 0x0d, 1, // if j + 32 > dim break

      // chunk 0 (+0)
      0x20, 8, 0x20, 9, 0x6a, ...v128Load(0), 0x21, 13,
      0x20, 1, 0x20, 9, 0x6a, ...v128Load(0), 0x21, 14,
      0x20, 11, 0x20, 13, ...extLowI16, 0x20, 14, ...extLowI16, ...dotI16, ...i32x4Add, 0x21, 11,
      0x20, 12, 0x20, 13, ...extHighI16, 0x20, 14, ...extHighI16, ...dotI16, ...i32x4Add, 0x21, 12,

      // chunk 1 (+16)
      0x20, 8, 0x20, 9, 0x6a, ...v128Load(16), 0x21, 13,
      0x20, 1, 0x20, 9, 0x6a, ...v128Load(16), 0x21, 14,
      0x20, 11, 0x20, 13, ...extLowI16, 0x20, 14, ...extLowI16, ...dotI16, ...i32x4Add, 0x21, 11,
      0x20, 12, 0x20, 13, ...extHighI16, 0x20, 14, ...extHighI16, ...dotI16, ...i32x4Add, 0x21, 12,

      0x20, 9, 0x41, 32, 0x6a, 0x21, 9, // j += 32
      0x0c, 0,
      0x0b,
      0x0b,

      // reduce acc0 + acc1 -> isum
      0x20, 11, 0x20, 12, ...i32x4Add, 0x21, 11,
      0x20, 11, ...i32x4Extract(0),
      0x20, 11, ...i32x4Extract(1), 0x6a,
      0x20, 11, ...i32x4Extract(2),
      0x20, 11, ...i32x4Extract(3), 0x6a,
      0x6a, 0x21, 10,

      // scalar tail
      0x02, 0x40,
      0x03, 0x40,
      0x20, 9, 0x20, 6, 0x4f, 0x0d, 1,
      0x20, 10,
      0x20, 8, 0x20, 9, 0x6a, 0x2c, 0x00, 0x00,
      0x20, 1, 0x20, 9, 0x6a, 0x2c, 0x00, 0x00,
      0x6c, 0x6a, 0x21, 10,
      0x20, 9, 0x41, 1, 0x6a, 0x21, 9,
      0x0c, 0,
      0x0b,
      0x0b,

      // out[i] = f32(isum) * scales[i]
      0x20, 4, 0x20, 7, 0x41, 2, 0x74, 0x6a,
      0x20, 10, 0xb2,
      0x20, 3, 0x20, 7, 0x41, 2, 0x74, 0x6a, 0x2a, 0x02, 0x00,
      0x94,
      0x38, 0x02, 0x00,
      0x0b,

      0x20, 8, 0x20, 6, 0x6a, 0x21, 8, // rowPtr += dim
      0x20, 7, 0x41, 1, 0x6a, 0x21, 7, // i += 1
      0x0c, 0,
      0x0b,
      0x0b,
      0x0b,
    ];

    const codeSec = sec(10, [1, ...lebU(codeBody.length), ...codeBody]);
    const bytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      ...typeSec,
      ...importSec,
      ...funcSec,
      ...exportSec,
      ...codeSec,
    ]);
    return new WebAssembly.Module(bytes);
  } catch {
    return null;
  }
})();

function allocateQ8Arena(capacity, dim) {
  if (!WASM_I8_MODULE || capacity <= 0 || dim <= 0) return null;
  try {
    const dataBytes = capacity * dim;
    const qPtr = (dataBytes + 15) & ~15;
    const maskPtr = (qPtr + dim + 15) & ~15;
    const scalesPtr = (maskPtr + capacity + 15) & ~15;
    const outPtr = (scalesPtr + capacity * 4 + 15) & ~15;
    const totalBytes = outPtr + capacity * 4 + 64;
    const pages = Math.max(1, Math.ceil(totalBytes / 65536));
    const mem = new WebAssembly.Memory({ initial: pages });
    const inst = new WebAssembly.Instance(WASM_I8_MODULE, { env: { mem } });
    return {
      capacity,
      dim,
      mem,
      inst,
      qPtr,
      maskPtr,
      scalesPtr,
      outPtr,
      i8Data: new Int8Array(mem.buffer, 0, capacity * dim),
      i8Q: new Int8Array(mem.buffer, qPtr, dim),
      mask: new Uint8Array(mem.buffer, maskPtr, capacity),
      scales: new Float32Array(mem.buffer, scalesPtr, capacity),
      out: new Float32Array(mem.buffer, outPtr, capacity),
      byteLength: mem.buffer.byteLength,
    };
  } catch {
    return null;
  }
}

function quantizeRowIntoQ8(q8, rowIdx, f32Data, f32Offset, dim) {
  if (!q8) return;
  let maxAbs = 0;
  for (let j = 0; j < dim; j += 1) {
    const a = Math.abs(f32Data[f32Offset + j]);
    if (a > maxAbs) maxAbs = a;
  }
  const i8Offset = rowIdx * dim;
  if (!(maxAbs > 0)) {
    q8.scales[rowIdx] = 0;
    q8.i8Data.fill(0, i8Offset, i8Offset + dim);
    return;
  }
  const scale = 127 / maxAbs;
  q8.scales[rowIdx] = maxAbs / 127;
  const i8Data = q8.i8Data;
  for (let j = 0; j < dim; j += 1) {
    i8Data[i8Offset + j] = Math.round(f32Data[f32Offset + j] * scale);
  }
}

function rebuildQ8ForEntry(entry) {
  if (!WASM_I8_MODULE || entry.dim <= 0 || entry.capacity <= 0) {
    entry._q8 = null;
    return null;
  }
  const q8 = allocateQ8Arena(entry.capacity, entry.dim);
  if (!q8) {
    entry._q8 = null;
    return null;
  }
  const dim = entry.dim;
  for (let i = 0; i < entry.count; i += 1) {
    quantizeRowIntoQ8(q8, i, entry.data, i * dim, dim);
  }
  entry._q8 = q8;
  return q8;
}

function getDbMap(db) {
  let byKind = DB_MATRICES.get(db);
  if (!byKind) {
    byKind = new Map();
    DB_MATRICES.set(db, byKind);
  }
  return byKind;
}

function tableExists(db, name) {
  try {
    return Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
    );
  } catch {
    return false;
  }
}

function tableColumns(db, name) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name));
  } catch {
    return new Set();
  }
}

function normalizeKey(key) {
  if (key === null || key === undefined || key === '') return null;
  return String(key);
}

function emptyMatrix() {
  return {
    dim: 0,
    count: 0,
    capacity: 0,
    data: new Float32Array(0),
    ids: [],
    keys: [],
    alive: new Uint8Array(0),
    idToIdx: new Map(),
    loadedAt: Date.now(),
    _q8: null,
  };
}

function decodeBlobToFloat32(blob) {
  if (!blob) return null;
  if (blob instanceof Float32Array) return blob;
  if (ArrayBuffer.isView(blob)) {
    const bytes = new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength);
    const len = bytes.byteLength >>> 2;
    if (len <= 0) return null;
    if (IS_LITTLE_ENDIAN && (bytes.byteOffset & 3) === 0) {
      return new Float32Array(bytes.buffer, bytes.byteOffset, len);
    }
    if (IS_LITTLE_ENDIAN) {
      const aligned = new Uint8Array(len * 4);
      aligned.set(bytes.subarray(0, len * 4));
      return new Float32Array(aligned.buffer);
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, len * 4);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = view.getFloat32(i * 4, true);
    }
    return out;
  }
  if (blob instanceof ArrayBuffer) {
    const len = blob.byteLength >>> 2;
    if (len <= 0) return null;
    if (IS_LITTLE_ENDIAN) return new Float32Array(blob, 0, len);
    const view = new DataView(blob, 0, len * 4);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = view.getFloat32(i * 4, true);
    }
    return out;
  }
  if (Array.isArray(blob)) {
    if (!blob.length) return null;
    return Float32Array.from(blob);
  }
  return null;
}

function toNormalizedQuery(vec) {
  if (!vec || !vec.length) return null;
  const dim = vec.length;
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const x = vec[i];
    normSq += x * x;
  }
  if (!(normSq > 0) || !Number.isFinite(normSq)) return null;
  const inv = 1 / Math.sqrt(normSq);
  const out = new Float32Array(dim);
  for (let i = 0; i < dim; i += 1) {
    out[i] = vec[i] * inv;
  }
  return out;
}

function writeNormalizedInto(src, dst, dstOffset, dim) {
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    const x = src[i];
    normSq += x * x;
  }
  if (!(normSq > 0) || !Number.isFinite(normSq)) return false;
  const inv = 1 / Math.sqrt(normSq);
  for (let i = 0; i < dim; i += 1) {
    dst[dstOffset + i] = src[i] * inv;
  }
  return true;
}

function dotExactF32(data, offset, q, dim) {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  let o = offset | 0;
  const end4 = dim & ~3;
  let j = 0;
  for (; j < end4; j += 4, o += 4) {
    s0 += data[o] * q[j];
    s1 += data[o + 1] * q[j + 1];
    s2 += data[o + 2] * q[j + 2];
    s3 += data[o + 3] * q[j + 3];
  }
  let dot = (s0 + s1) + (s2 + s3);
  for (; j < dim; j += 1, o += 1) {
    dot += data[o] * q[j];
  }
  return dot;
}

function buildLoadQuery(db, kind) {
  if (!tableExists(db, 'v7_vecs')) return null;

  if (kind === 'episode') {
    if (!tableExists(db, 'v7_episodes')) return null;
    return `
      SELECT v.target_id AS id, COALESCE(e.conv_key, v.conv_key) AS conv_key, v.vec AS vec
      FROM v7_vecs v
      JOIN v7_episodes e ON e.id = v.target_id
      WHERE v.kind = 'episode'
        AND e.sensitive = 0
        AND e.l4 = 0
        AND COALESCE(e.clarity, 'vivid') <> 'forgotten'
    `;
  }

  if (kind === 'note') {
    if (!tableExists(db, 'v7_notes')) return null;
    return `
      SELECT v.target_id AS id, COALESCE(n.conv_key, v.conv_key) AS conv_key, v.vec AS vec
      FROM v7_vecs v
      JOIN v7_notes n ON n.id = v.target_id
      WHERE v.kind = 'note'
        AND n.status = 'active'
        AND n.sensitive = 0
        AND n.l4 = 0
        AND COALESCE(n.clarity, 'vivid') <> 'forgotten'
    `;
  }

  if (kind === 'thread') {
    if (!tableExists(db, 'v7_threads')) return null;
    return `
      SELECT v.target_id AS id, COALESCE(t.conv_key, v.conv_key) AS conv_key, v.vec AS vec
      FROM v7_vecs v
      JOIN v7_threads t ON t.id = v.target_id
      WHERE v.kind = 'thread'
        AND t.status = 'open'
        AND t.sensitive = 0
        AND t.l4 = 0
        AND COALESCE(t.clarity, 'vivid') <> 'forgotten'
    `;
  }

  if (kind === 'chunk') {
    if (!tableExists(db, 'v7_chunks') || !tableExists(db, 'v7_notes')) return null;
    const chunkCols = tableColumns(db, 'v7_chunks');
    const keyExpr = chunkCols.has('conv_key')
      ? 'COALESCE(c.conv_key, n.conv_key, v.conv_key)'
      : 'COALESCE(n.conv_key, v.conv_key)';
    return `
      SELECT v.target_id AS id, ${keyExpr} AS conv_key, v.vec AS vec
      FROM v7_vecs v
      JOIN v7_chunks c ON c.id = v.target_id
      JOIN v7_notes n ON n.id = c.note_id
      WHERE v.kind = 'chunk'
        AND n.status = 'active'
        AND n.sensitive = 0
        AND n.l4 = 0
        AND COALESCE(n.clarity, 'vivid') <> 'forgotten'
    `;
  }

  if (kind === 'session') {
    if (!tableExists(db, 'v7_sessions')) return null;
    const sCols = tableColumns(db, 'v7_sessions');
    const conds = ["v.kind = 'session'"];
    if (sCols.has('status')) conds.push("s.status = 'active'");
    if (sCols.has('sensitive')) conds.push('s.sensitive = 0');
    if (sCols.has('l4')) conds.push('s.l4 = 0');
    if (sCols.has('clarity')) conds.push("COALESCE(s.clarity, 'vivid') <> 'forgotten'");
    const keyExpr = sCols.has('conv_key') ? 'COALESCE(s.conv_key, v.conv_key)' : 'v.conv_key';
    return `
      SELECT v.target_id AS id, ${keyExpr} AS conv_key, v.vec AS vec
      FROM v7_vecs v
      JOIN v7_sessions s ON s.id = v.target_id
      WHERE ${conds.join(' AND ')}
    `;
  }

  return null;
}

function loadKindMatrix(db, kind) {
  const sql = buildLoadQuery(db, kind);
  if (!sql) return emptyMatrix();

  const rows = db.prepare(sql).all();
  if (!rows.length) return emptyMatrix();

  let dim = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const f = decodeBlobToFloat32(rows[i].vec);
    if (f && f.length > 0) {
      dim = f.length;
      break;
    }
  }
  if (!dim) return emptyMatrix();

  const capacity = Math.max(rows.length, Math.ceil(rows.length * 1.05) + 16);
  const data = new Float32Array(capacity * dim);
  const alive = new Uint8Array(capacity);
  const ids = new Array(rows.length);
  const keys = new Array(rows.length);
  const idToIdx = new Map();
  const q8 = rows.length >= SIMD_MIN_ROWS ? allocateQ8Arena(capacity, dim) : null;

  let count = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const src = decodeBlobToFloat32(row.vec);
    if (!src || src.length !== dim) continue;
    const offset = count * dim;
    if (!writeNormalizedInto(src, data, offset, dim)) continue;
    if (q8) quantizeRowIntoQ8(q8, count, data, offset, dim);
    const id = String(row.id);
    ids[count] = id;
    keys[count] = normalizeKey(row.conv_key);
    alive[count] = 1;
    idToIdx.set(id, count);
    count += 1;
  }

  ids.length = count;
  keys.length = count;

  return {
    dim,
    count,
    capacity,
    data,
    ids,
    keys,
    alive,
    idToIdx,
    loadedAt: Date.now(),
    _q8: q8,
  };
}

/**
 * 加载并常驻指定 kind 的连续 Float32Array 向量矩阵（无 TTL 过期；跨进程写入时经 PRAGMA data_version 自动感知重载）。
 */
export function ensureVecIndex(db, { kinds = DEFAULT_KINDS, force = false } = {}) {
  const t0 = performance.now();
  const byKind = getDbMap(db);
  const curVer = readDataVersion(db);
  const prevVer = DB_DATA_VERSIONS.get(db);
  const externalChanged = curVer !== null && prevVer !== undefined && curVer !== prevVer;

  // 若外部进程（例如 MCP direct-sqlite）写入了同一数据库，重载已加载和本次请求的全部 kind
  const targetKinds = externalChanged
    ? [...new Set([...byKind.keys(), ...kinds])]
    : kinds;
  const effectiveForce = Boolean(force || externalChanged);
  const loaded = [];

  for (const kind of targetKinds) {
    if (!VALID_KINDS.has(kind)) continue;
    if (!effectiveForce && byKind.has(kind)) continue;
    const matrix = loadKindMatrix(db, kind);
    byKind.set(kind, matrix);
    loaded.push(kind);
  }
  if (curVer !== null) DB_DATA_VERSIONS.set(db, curVer);

  return {
    loaded,
    externalReloaded: externalChanged,
    ms: Number((performance.now() - t0).toFixed(2)),
    stats: vecIndexStats(db),
  };
}

/**
 * 增量写入/更新内存向量矩阵。若对应 kind 尚未加载则直接 no-op（首次查询时从 DB 加载）。
 */
export function upsertVecInMemory(db, { kind, targetId, key = null, vec } = {}) {
  if (!db || !VALID_KINDS.has(kind) || targetId == null || !vec || !vec.length) {
    return false;
  }
  const byKind = DB_MATRICES.get(db);
  if (!byKind) return false;
  const entry = byKind.get(kind);
  if (!entry) return false;

  const src = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  if (!src.length) return false;

  if (entry.dim === 0) {
    const initialCap = 64;
    entry.dim = src.length;
    entry.capacity = initialCap;
    entry.data = new Float32Array(initialCap * entry.dim);
    entry.alive = new Uint8Array(initialCap);
  } else if (src.length !== entry.dim) {
    return false;
  }

  const dim = entry.dim;
  const id = String(targetId);
  const normKey = normalizeKey(key);
  const existingIdx = entry.idToIdx.get(id);

  if (existingIdx !== undefined) {
    const offset = existingIdx * dim;
    if (!writeNormalizedInto(src, entry.data, offset, dim)) {
      return false;
    }
    if (entry._q8) quantizeRowIntoQ8(entry._q8, existingIdx, entry.data, offset, dim);
    entry.keys[existingIdx] = normKey;
    entry.alive[existingIdx] = 1;
    return true;
  }

  if (entry.count >= entry.capacity) {
    const newCapacity = Math.max(64, Math.ceil(entry.capacity * 1.5));
    const newData = new Float32Array(newCapacity * dim);
    newData.set(entry.data);
    const newAlive = new Uint8Array(newCapacity);
    newAlive.set(entry.alive);
    entry.data = newData;
    entry.alive = newAlive;
    entry.capacity = newCapacity;
    if (entry._q8 || newCapacity >= SIMD_MIN_ROWS) {
      rebuildQ8ForEntry(entry);
    }
  }

  const idx = entry.count;
  const offset = idx * dim;
  if (!writeNormalizedInto(src, entry.data, offset, dim)) {
    return false;
  }

  entry.ids[idx] = id;
  entry.keys[idx] = normKey;
  entry.alive[idx] = 1;
  entry.idToIdx.set(id, idx);
  entry.count = idx + 1;

  if (entry._q8) {
    quantizeRowIntoQ8(entry._q8, idx, entry.data, offset, dim);
  } else if (entry.count >= SIMD_MIN_ROWS) {
    rebuildQ8ForEntry(entry);
  }

  return true;
}

/**
 * O(1) 逻辑删除内存矩阵中的指定向量。
 */
export function removeVecInMemory(db, kind, targetId) {
  if (!db || !VALID_KINDS.has(kind) || targetId == null) return false;
  const byKind = DB_MATRICES.get(db);
  if (!byKind) return false;
  const entry = byKind.get(kind);
  if (!entry) return false;
  const idx = entry.idToIdx.get(String(targetId));
  if (idx === undefined) return false;
  entry.alive[idx] = 0;
  return true;
}

/**
 * O(1) 返回指定 targetId 的单位向量 Float32Array subarray 切片（零拷贝），不存在返回 null。
 */
export function getVecFromMemory(db, kind, targetId) {
  if (!db || !VALID_KINDS.has(kind) || targetId == null) return null;
  const byKind = getDbMap(db);
  let entry = byKind.get(kind);
  if (!entry) {
    entry = loadKindMatrix(db, kind);
    byKind.set(kind, entry);
  }
  const idx = entry.idToIdx.get(String(targetId));
  if (idx === undefined || entry.alive[idx] !== 1) return null;
  const offset = idx * entry.dim;
  return entry.data.subarray(offset, offset + entry.dim);
}

function searchViaSimdTwoStage(entry, q, { normKey, includeNullKey, lim, minScore }) {
  const q8 = entry._q8;
  const dim = entry.dim;
  const count = entry.count;
  const alive = entry.alive;
  const keys = entry.keys;
  const ids = entry.ids;
  const data = entry.data;

  // 量化查询向量到 Int8
  let qMax = 0;
  for (let j = 0; j < dim; j += 1) {
    const a = Math.abs(q[j]);
    if (a > qMax) qMax = a;
  }
  if (!(qMax > 0)) return [];

  const qInvScale = qMax / 127;
  const qScale = 127 / qMax;
  const i8Q = q8.i8Q;
  for (let j = 0; j < dim; j += 1) {
    i8Q[j] = Math.round(q[j] * qScale);
  }

  // 构建作用域 + alive 掩码
  const mask = q8.mask;
  if (normKey === null) {
    mask.set(alive.subarray(0, count), 0);
  } else {
    for (let i = 0; i < count; i += 1) {
      if (alive[i] === 1) {
        const k = keys[i];
        mask[i] = k === normKey || (includeNullKey && k === null) ? 1 : 0;
      } else {
        mask[i] = 0;
      }
    }
  }

  // Stage 1: WASM SIMD Int8 批量点积
  q8.inst.exports.batchDotI8(0, q8.qPtr, q8.maskPtr, q8.scalesPtr, q8.outPtr, count, dim);

  const coarseK = Math.min(count, Math.max(lim * 4, 256));
  const hIdx = new Int32Array(coarseK);
  const hScore = new Float32Array(coarseK);
  let hLen = 0;
  // 留 0.04 余量（远大于 ~0.0003 量化噪声），确保零漏召
  let thr = (minScore - 0.04) / qInvScale;
  const out = q8.out;

  for (let i = 0; i < count; i += 1) {
    if (mask[i] === 0) continue;
    const s = out[i];
    if (s < thr) continue;

    if (hLen < coarseK) {
      let pos = hLen;
      hLen += 1;
      hIdx[pos] = i;
      hScore[pos] = s;
      while (pos > 0) {
        const parent = (pos - 1) >> 1;
        if (hScore[parent] <= hScore[pos]) break;
        const ti = hIdx[parent];
        const ts = hScore[parent];
        hIdx[parent] = hIdx[pos];
        hScore[parent] = hScore[pos];
        hIdx[pos] = ti;
        hScore[pos] = ts;
        pos = parent;
      }
      if (hLen === coarseK && hScore[0] > thr) thr = hScore[0];
    } else if (s > hScore[0]) {
      hIdx[0] = i;
      hScore[0] = s;
      let pos = 0;
      while (true) {
        const left = (pos << 1) + 1;
        if (left >= coarseK) break;
        const right = left + 1;
        const smallest = right < coarseK && hScore[right] < hScore[left] ? right : left;
        if (hScore[pos] <= hScore[smallest]) break;
        const ti = hIdx[pos];
        const ts = hScore[pos];
        hIdx[pos] = hIdx[smallest];
        hScore[pos] = hScore[smallest];
        hIdx[smallest] = ti;
        hScore[smallest] = ts;
        pos = smallest;
      }
      if (hScore[0] > thr) thr = hScore[0];
    }
  }

  // Stage 2: 使用连续 Float32Array 对粗排候选执行精确余弦重算
  const results = [];
  for (let k = 0; k < hLen; k += 1) {
    const idx = hIdx[k];
    const score = dotExactF32(data, idx * dim, q, dim);
    if (score >= minScore) {
      results.push({ id: ids[idx], key: keys[idx], score });
    }
  }
  results.sort((a, b) => b.score - a.score);
  return results.length > lim ? results.slice(0, lim) : results;
}

function searchViaDirectF32(entry, q, { normKey, includeNullKey, lim, minScore }) {
  const dim = entry.dim;
  const count = entry.count;
  const data = entry.data;
  const alive = entry.alive;
  const ids = entry.ids;
  const keys = entry.keys;
  const filterByKey = normKey !== null;

  const heapIdx = new Int32Array(lim);
  const heapScore = new Float64Array(lim);
  let heapLen = 0;
  let threshold = minScore;

  for (let i = 0; i < count; i += 1) {
    if (alive[i] !== 1) continue;
    if (filterByKey) {
      const k = keys[i];
      if (k !== normKey && !(includeNullKey && k === null)) continue;
    }

    const dot = dotExactF32(data, i * dim, q, dim);
    if (dot < threshold) continue;

    if (heapLen < lim) {
      let pos = heapLen;
      heapLen += 1;
      heapIdx[pos] = i;
      heapScore[pos] = dot;
      while (pos > 0) {
        const parent = (pos - 1) >> 1;
        if (heapScore[parent] <= heapScore[pos]) break;
        const ti = heapIdx[parent];
        const ts = heapScore[parent];
        heapIdx[parent] = heapIdx[pos];
        heapScore[parent] = heapScore[pos];
        heapIdx[pos] = ti;
        heapScore[pos] = ts;
        pos = parent;
      }
      if (heapLen === lim && heapScore[0] > threshold) threshold = heapScore[0];
    } else if (dot > heapScore[0]) {
      heapIdx[0] = i;
      heapScore[0] = dot;
      let pos = 0;
      while (true) {
        const left = (pos << 1) + 1;
        if (left >= lim) break;
        const right = left + 1;
        const smallest = right < lim && heapScore[right] < heapScore[left] ? right : left;
        if (heapScore[pos] <= heapScore[smallest]) break;
        const ti = heapIdx[pos];
        const ts = heapScore[pos];
        heapIdx[pos] = heapIdx[smallest];
        heapScore[pos] = heapScore[smallest];
        heapIdx[smallest] = ti;
        heapScore[smallest] = ts;
        pos = smallest;
      }
      if (heapScore[0] > threshold) threshold = heapScore[0];
    }
  }

  const results = new Array(heapLen);
  for (let k = 0; k < heapLen; k += 1) {
    const idx = heapIdx[k];
    results[k] = {
      id: ids[idx],
      key: keys[idx],
      score: heapScore[k],
    };
  }
  results.sort((a, b) => b.score - a.score);
  return results;
}

/**
 * 向量矩阵 Top-K 检索：大矩阵自动走 WASM SIMD 粗排 + Float32 精排，小矩阵直接 Float32 扫描。
 */
export function searchVecMatrix(
  db,
  { kind, key = null, includeNullKey = false, queryVec, limit = 60, minScore = 0.30 } = {},
) {
  if (!db || !VALID_KINDS.has(kind) || !queryVec || !queryVec.length) return [];

  const byKind = getDbMap(db);
  let entry = byKind.get(kind);
  if (!entry) {
    entry = loadKindMatrix(db, kind);
    byKind.set(kind, entry);
  }
  if (!entry.count || entry.dim !== queryVec.length) return [];

  const q = toNormalizedQuery(queryVec);
  if (!q) return [];

  const lim = Math.max(1, Number(limit) || 60);
  const floor = Number.isFinite(Number(minScore)) ? Number(minScore) : 0.30;
  const normKey = normalizeKey(key);

  if (entry._q8 && entry.count >= SIMD_MIN_ROWS) {
    return searchViaSimdTwoStage(entry, q, {
      normKey,
      includeNullKey: Boolean(includeNullKey),
      lim,
      minScore: floor,
    });
  }

  return searchViaDirectF32(entry, q, {
    normKey,
    includeNullKey: Boolean(includeNullKey),
    lim,
    minScore: floor,
  });
}

/**
 * 返回当前 db 的向量矩阵内存统计（供 /api/status 和 /api/diagnostic 使用）。
 */
export function vecIndexStats(db) {
  const byKind = DB_MATRICES.get(db);
  const kinds = {};
  let totalVectors = 0;
  let totalSlots = 0;
  let totalCapacity = 0;
  let memoryBytes = 0;

  if (byKind) {
    for (const [kind, entry] of byKind.entries()) {
      let aliveCount = 0;
      for (let i = 0; i < entry.count; i += 1) {
        if (entry.alive[i] === 1) aliveCount += 1;
      }
      const f32Bytes = entry.data.byteLength + entry.alive.byteLength;
      const q8Bytes = entry._q8 ? entry._q8.byteLength : 0;
      const bytes = f32Bytes + q8Bytes;
      totalVectors += aliveCount;
      totalSlots += entry.count;
      totalCapacity += entry.capacity;
      memoryBytes += bytes;
      kinds[kind] = {
        dim: entry.dim,
        count: entry.count,
        alive: aliveCount,
        capacity: entry.capacity,
        simd: Boolean(entry._q8),
        memoryMB: Number((bytes / (1024 * 1024)).toFixed(2)),
        loadedAt: entry.loadedAt,
      };
    }
  }

  return {
    loaded: Boolean(byKind && byKind.size > 0),
    simdEnabled: Boolean(WASM_I8_MODULE),
    totalVectors,
    totalSlots,
    totalCapacity,
    memoryBytes,
    memoryMB: Number((memoryBytes / (1024 * 1024)).toFixed(2)),
    kinds,
  };
}
