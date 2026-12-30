// privacy-l4.mjs —— 潮信 0.8.0 L4 隐私标记与原型向量护盾
// 口径：L4 = 明确成人 / 亲密行为事件；前端星图隔离 + 敏感文本拦截 + 原型向量护盾。
// 标记：extra.tags 加入字面量 '*L4'（未来 LLM 判出 L4 也写同一个 tag/文本 *L4）；星图只读这个标记。
import { getMeta, setMeta } from './schema.mjs';

export const L4_TAG = '*L4';

const L4_CENTROIDS_META_KEY = 'l4_centroids';

export const NSFW_RE = /色情|成人视频|成人内容|裸聊|文爱|约炮|18禁|里番|R18|r18|NSFW|nsfw|黄片|黄文|涩涩|自慰|做爱|性交|口交|肛交|性行为|性爱|后入|中出|颜射|无套|跳蛋|振动棒|飞机杯|情趣用品|裸照|裸体|全裸/;

const L4_STRONG = new RegExp([
  '小穴', '小阴[唇蒂茎]', '阴蒂', '阴唇', '阴道', '阴茎', '龟头', '肉棒', '鸡巴', '鸡吧', '鸡鸡',
  '乳头', '奶头', '小奶头', '精液', '射精', '射在', '射进', '射到',
  '一抽一抽', '抽插', '抽送', '操你', '肏', '扣逼', '扣进去', '扣进', '扣累',
  '舔小穴', '舔你', '嗦了', '嗦口', '做爱', '性交', '自慰', '口交', '捆绑', '春药',
  '好骚', '骚货', '骚呀', '发骚',
  '打屁股', '打你屁股', '拍屁股', '揉捏胸', '捏捏胸', '亲亲胸口', '埋在胸里', '往胸上靠',
  '抓抓你的小屁股', '扶着屁股', '下面湿了', '湿了诶', '看硬了', '硬了诶', '又硬了', '下面硬了',
  '揉揉小阴蒂', '揉揉奶', '拨动小阴', '揉胸', '内裤都脱', '全裸', '脱光', '裸体图', '裸照',
  // 0.8.0 增补高置信亲密/露骨短语（含角色扮演亲密动作）
  '手往下探', '手指进去', '手指伸进', '把胸挺起来', '湿了喵', '腰轻轻抖', '别盯着看喵',
  '下面湿', '摸下面', '弄湿', '蹭湿', '腿间', '敏感处', '娇喘', '(?<!无病)呻吟',
  '被撞得', '撞得发麻', '啪啪响', '绞紧了', '里面又绞紧', '顶到里面', '顶进去', '声音碎了', '潮吹',
].join('|'));

const L4_COMBO = new RegExp([
  '(?:脱|扒开|拉下|解开)[^，。！？]{0,6}(?:内裤|衣服|裤子|胸|屁股)',
  '(?:摸|揉|捏|亲|舔|拍|打|扣)[^，。！？]{0,4}(?:胸|屁股|奶|穴|腿|下面)',
  '(?:胸|屁股|小穴|下面|奶头)[^，。！？]{0,5}(?:湿|硬|软|痒|痛|弹)',
  '[（(][^）)]{0,30}(?:搅动|抽插|抽动|抽了|揉捏|扣进|扣进去|插入|插进|伸进|舔|嗦|揉揉|拍打|插着|拔出来|弄舒服|含住|高潮|要去了|啪!|啪！)[^）)]{0,30}[）)]',
  '(?:看|听|聊|抱|摸|亲|想)[^，。！？]{0,8}(?:硬了|湿了)',
  '(?:下面|身体|那里|我)[^，。！？]{0,4}(?:硬了|湿了)',
  '(?:快|要|有|没被|擦|来了|去|憋|上|第二次|两次|都)[^，。！？]{0,3}高潮',
  '高潮(?:了|吗|吧|呢|两次|的感觉|来了|憋|的?时候)',
  '(?:我|你|快|就|不)[^，。！？]{0,3}要去了',
  '要去了[^，。！？]{0,4}(?:就说|吗|吧|啊|哦)',
  '要去了要去了',
  '(?:喊着|叫着|说)[^，。！？]{0,4}要去了',
  '(?:主人|宝宝|你|我|今晚|好好|慢慢|认真|乖乖)[^，。！？]{0,4}调教',
  '调教[^，。！？]{0,4}(?:你|我|她|补回来|跪|鞭|乖|听话|惩罚|服从)',
  '(?:手指|小穴|下面|里面|鸡|肉棒|阴茎|身体|腿|慢慢|轻轻|直接|用力|抽|刚)[^，。！？]{0,6}(?:插进|插进去)',
  '(?:插进|插进去)[^，。！？]{0,6}(?:小穴|下面|里面|身体|腿|花心|深处|去|了|吗|啊|哦)',
  '(?:手指|小穴|下面|里面|奶|嘴|她|你|我)[^，。！？]{0,8}搅动',
  '搅动[^，。！？]{0,8}(?:小穴|下面|里面|奶|嘴|手指)',
  '情趣(?:内衣|用品|酒店|玩具|睡衣)',
  '(?:你|我|她|他|宝宝)[^，。！？]{0,4}发情',
  '发情(?:了|呢|吗|啊|期)',
  '(?:我要|别|还没|没|快|已经|慢慢|再|又|就|你|我)[^，。！？]{0,3}拔出来',
  '拔出来[^，。！？]{0,4}(?:喽|了|干嘛|给你|擦|射|喷|停|吗|哦|呀)',
  '(?:小穴|里面|鸡|肉棒|阴茎)[^，。！？]{0,10}拔出来',
  '(?:你|我|宝宝|她)[^，。！？]{0,6}弄舒服',
  '弄舒服[^，。！？]{0,6}(?:你|我|宝宝|她|嘛|吗|啦)',
  '(?:下面|小穴|里面|身体|鸡|肉棒)[^，。！？]{0,4}插着',
  '插着[^，。！？]{0,4}(?:小穴|下面|里面|身体)',
  '(?:还|又|都|已经|床单|内裤|下面|被窝|我|你)[^，。！？]{0,4}湿了一片',
  '湿了一片[^，。！？]{0,4}(?:床单|内裤|下面|被窝)',
  '含住[^，。！？]{0,6}(?:奶|乳头|小穴|鸡巴|肉棒|阴茎|阴蒂|嘴|舌头|嗦|你)',
  '(?:奶|乳头|小穴|鸡巴|肉棒|阴茎|阴蒂|舌头|嘴)[^，。！？]{0,4}含住',
  '揉捏[^，。！？]{0,4}你',
  '手指扣住',
  '高潮(?:完|后)',
  // 0.8.0 增补上下文动作组合（避免误伤日常用语）
  '自己弄.{0,12}(?:差远|舒服|湿|高潮|爽)',
  '按上去.{0,10}湿',
  '翻过去睡.{0,8}别盯着',
  '手[^，。！？]{0,6}(?:往下探|伸下去|探下去)',
  '(?:自己|让你|给你)[^，。！？]{0,4}扣(?:吧|啊|呀|喵|，|。|！|？|$)',
  '[（(][^）)]{0,24}(?:手往下探|把胸挺起来|腰轻轻抖|腿夹紧|双腿分开|分开腿|大腿内侧|裙底|被撞|撞得|绞紧|夹紧|顶进去|顶到|声音碎|喘不过气|娇喘)[^）)]{0,24}[）)]',
  '(?:指尖|手指|手掌)[^，。！？]{0,8}(?:滑进去|探进去|钻进去)',
  '(?:屁股|里面|花穴|腿根)[^，。！？]{0,6}(?:被撞|发麻|绞紧|夹紧|发软)',
  '别这么用力[^，。！？]{0,6}(?:喵|啊|嗯|唔)',
  '怎么又要到了|又要到了喵',
].join('|'));

/** 文本是否属于 L4 行为事件（强词直中 / 上下文动作组合；尽量少误伤日常表达） */
export function isL4Text(text) {
  const t = String(text || '');
  if (!t) return false;
  return L4_STRONG.test(t) || L4_COMBO.test(t);
}

export function l4Match(text) {
  const t = String(text || '');
  if (!t) return null;
  return (L4_STRONG.exec(t) || L4_COMBO.exec(t) || [null])[0];
}

const SECRET_KEY_RE = new RegExp([
  '\\bsk-(?:proj-|ant-api\\d{2}-|live-|test-)?[A-Za-z0-9_-]{20,}\\b',
  '\\bgh[pousr]_[A-Za-z0-9]{20,}\\b',
  '\\bgithub_pat_[A-Za-z0-9_]{20,}\\b',
  '\\btvly-[A-Za-z0-9_-]{16,}\\b',
  '\\bAIza[0-9A-Za-z_-]{35}\\b',
  '\\bAKIA[0-9A-Z]{16}\\b',
  '\\bxox[baprs]-[A-Za-z0-9-]{16,}\\b',
  '-----BEGIN (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----',
  '(?:门锁|大门|家门|房间|WiFi|wifi|银行卡|支付|开机|锁屏|账号|登录|解锁)密码(?:是|为|:|：|\\s){0,3}[A-Za-z0-9@#$%^&*!._-]{4,32}',
].join('|'));

const BANK_CARD_CTX_RE = /(?:银行卡|卡号|储蓄卡|信用卡|借记卡)[^0-9]{0,8}(\d{16,19})(?!\d)/;
const CN_ID_CARD_RE = /(?<!\d)([1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx])(?!\d)/g;

function isValidCnIdCard(id) {
  if (!id || id.length !== 18) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const codes = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i += 1) {
    const d = id.charCodeAt(i) - 48;
    if (d < 0 || d > 9) return false;
    sum += d * weights[i];
  }
  return codes[sum % 11] === id[17].toUpperCase();
}

/** 文本是否包含高危密钥、Token、密码或个人证件/银行卡号 */
export function isSecretCredentialText(text) {
  const t = String(text || '');
  if (!t) return false;
  if (SECRET_KEY_RE.test(t)) return true;
  if (BANK_CARD_CTX_RE.test(t)) return true;
  CN_ID_CARD_RE.lastIndex = 0;
  let m;
  while ((m = CN_ID_CARD_RE.exec(t)) !== null) {
    if (isValidCnIdCard(m[1])) return true;
  }
  return false;
}

/** 文本是否属于敏感/NSFW、L4 亲密内容或高危密钥/凭证 */
export function isSensitiveText(text) {
  const t = String(text || '');
  if (!t) return false;
  return isL4Text(t) || NSFW_RE.test(t) || isSecretCredentialText(t);
}

function parseExtra(extra) {
  if (extra && typeof extra === 'object' && !Array.isArray(extra)) return { ...extra };
  if (typeof extra === 'string') {
    try {
      const o = JSON.parse(extra);
      return o && typeof o === 'object' && !Array.isArray(o) ? o : {};
    } catch { /* ignore */ }
  }
  return {};
}

/** 给 extra 加 *L4 tag（返回新对象，tags 保持数组） */
export function withL4Tag(extra) {
  const o = parseExtra(extra);
  const tags = Array.isArray(o.tags) ? [...o.tags] : [];
  if (!tags.includes(L4_TAG)) tags.push(L4_TAG);
  o.tags = tags;
  return o;
}

/** 行/文本是否带 *L4（extra.tags 或文本内标记都认；兼容 LLM 直接写标记） */
export function hasL4Mark(extra, text) {
  if (String(text || '').includes(L4_TAG)) return true;
  const o = parseExtra(extra);
  if (Array.isArray(o.tags) && o.tags.includes(L4_TAG)) return true;
  return o.l4 === true || o.privacyLevel === 'L4';
}

/** 星图隐藏判定：L4 或旧 sensitive 标记（仅影响星图/最近摘要，不影响检索） */
export function isGraphHidden(row) {
  if (!row) return false;
  if (hasL4Mark(row.extra, row.text)) return true;
  const o = parseExtra(row.extra);
  return o.sensitive === true;
}

function l2Norm(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v)) return 0;
    sum += v * v;
  }
  return Math.sqrt(sum);
}

function normalizeVector(vec) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) return null;
  const norm = l2Norm(vec);
  if (!(norm > 0)) return null;
  const out = new Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = Number(vec[i]) / norm;
  }
  return out;
}

/** 读取缓存在 v7_meta['l4_centroids'] 中的 L4 原型向量中心（Float32Array[]） */
export function loadL4Centroids(db) {
  if (!db) return [];
  const raw = getMeta(db, L4_CENTROIDS_META_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const centroids = [];
    for (const item of parsed) {
      if (!Array.isArray(item) || item.length === 0) continue;
      const arr = new Float32Array(item.length);
      let valid = true;
      for (let i = 0; i < item.length; i += 1) {
        const v = Number(item[i]);
        if (!Number.isFinite(v)) {
          valid = false;
          break;
        }
        arr[i] = v;
      }
      if (valid) centroids.push(arr);
    }
    return centroids;
  } catch {
    return [];
  }
}

/** 将归一化后的 L4 原型中心向量数组写入 v7_meta['l4_centroids'] */
export function saveL4Centroids(db, centroids) {
  if (!db) return [];
  const list = Array.isArray(centroids) ? centroids : [];
  const normalized = [];
  for (const c of list) {
    const unit = normalizeVector(c);
    if (unit) normalized.push(unit);
  }
  setMeta(db, L4_CENTROIDS_META_KEY, JSON.stringify(normalized));
  return normalized;
}

/** 用单位向量点积（兼容非单位向量自动归一）判定是否命中 L4 原型护盾 */
export function isL4ByPrototype(vec, centroids, threshold = 0.82) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) {
    return { hit: false, maxSim: 0 };
  }
  if (!Array.isArray(centroids) || centroids.length === 0) {
    return { hit: false, maxSim: 0 };
  }
  const vecNorm = l2Norm(vec);
  if (!(vecNorm > 0)) return { hit: false, maxSim: 0 };
  const thr = Number.isFinite(Number(threshold)) ? Number(threshold) : 0.82;
  const vecIsUnit = Math.abs(vecNorm - 1) <= 1e-3;
  let maxSim = -Infinity;
  let compared = 0;

  for (const c of centroids) {
    if (!c || typeof c.length !== 'number' || c.length !== vec.length) continue;
    let dot = 0;
    let cSq = 0;
    for (let i = 0; i < vec.length; i += 1) {
      const cv = Number(c[i]);
      if (!Number.isFinite(cv)) {
        cSq = -1;
        break;
      }
      dot += Number(vec[i]) * cv;
      cSq += cv * cv;
    }
    if (!(cSq > 0)) continue;
    const cNorm = Math.sqrt(cSq);
    const denom = (vecIsUnit ? 1 : vecNorm) * (Math.abs(cNorm - 1) <= 1e-3 ? 1 : cNorm);
    const sim = dot / denom;
    if (sim > maxSim) maxSim = sim;
    compared += 1;
  }

  if (compared === 0 || !Number.isFinite(maxSim)) {
    return { hit: false, maxSim: 0 };
  }
  return { hit: maxSim >= thr, maxSim };
}
