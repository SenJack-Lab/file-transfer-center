'use strict';

const http = require('node:http');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const tls = require('node:tls');
const dns = require('node:dns').promises;
const store = require('./store');
const fileSearch = require('./search');

const HOST = process.env.HOST || '0.0.0.0';
const PORT = Number(process.env.PORT || 8080);
const CHUNK_SIZE = 8 * 1024 * 1024;
const ONLINE_WINDOW = 10 * 1000;
const SESSION_TTL = 30 * 24 * 3600 * 1000;
const ALLOW_PUBLIC = String(process.env.ALLOW_PUBLIC || 'true').toLowerCase() !== 'false';
const TRUST_PROXY = String(process.env.TRUST_PROXY || '') === '1';
const MAX_FILE_SIZE = Math.max(0, Number(process.env.MAX_FILE_SIZE) || 10 * 1024 * 1024 * 1024);
// 普通用户 R2 分享总容量上限（落盘+待传预留合计）；管理员不限。env 可覆盖（测试用小值）。
const SHARE_QUOTA_BYTES = (() => { const v = Number(process.env.SHARE_QUOTA_BYTES); return Number.isSafeInteger(v) && v > 0 ? v : 2 * 1024 * 1024 * 1024; })();
// 整盘保留：共享/中转目录所在磁盘剩余空间不得被落盘文件挤到该值以下；
// 跌破则限制新建 R2 分享与管理员独立上传，并通知管理员清理。env 可覆盖（测试用大值模拟低空间）。
const DISK_RESERVE_BYTES = (() => { const v = Number(process.env.DISK_RESERVE_BYTES); return Number.isSafeInteger(v) && v > 0 ? v : 2 * 1024 * 1024 * 1024; })();
const APP_DIR = __dirname;
const WRITABLE_ROOT = process.env.TMPDIR || '/tmp';
let ROOT = path.resolve(process.env.STORAGE_DIR || path.join(WRITABLE_ROOT, 'lan-transfer-storage'));
const INITIAL_ROOT = ROOT;
const TMP = path.join(ROOT, '.uploads');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(WRITABLE_ROOT, 'lan-transfer-data'));
const PUBLIC_DIR = path.join(APP_DIR, 'public');
const SEED_DIR = path.join(APP_DIR, 'seed');
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const ADMIN_USERNAME = 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const VERSION = '1.3.0';
const CODE_TTL = 10 * 60 * 1000;
const CODE_RESEND_GAP = 60 * 1000;
const RETAIN_DIR = '.retained';
const DEFAULT_RETAIN_DAYS = 7;
const LIVE_TTL = 6 * 60 * 60 * 1000;   // 临时直传分享的兜底有效期（发送方在线才可用）
// R1h 流式中继：接收方挂起等待的最长时间，超时返回 408，避免空连接堆积
const STREAM_WAIT_MS = 45 * 1000;

// p2p.stun 是 D1（打洞直连）的开关：默认关闭 = 信令不下发任何 STUN，严格保持纯 D0（只给本机候选）。
// STUN 只做地址发现，不转发字节，服务器流量≈0；它是"跨网也能不落盘"的唯一零成本通路。
// p2p.turn 是 R1t（TURN 中继，不落盘）的开关：默认关闭。开启后服务器必须另外跑一个 coturn，
// 应用服务器只负责"铸造短时凭据 + 记用量 + 卡并发/单次上限"，字节走 coturn、不进应用服务器。
let settings = {
  mode: 'lan', retainDays: DEFAULT_RETAIN_DAYS,
  p2p: {
    stun: { enabled: false, urls: [] },
    turn: {
      enabled: false, urls: [], secret: '', username: '', credential: '',
      ttlSeconds: 600,                     // 凭据有效期（coturn REST 机制，过期即失效）
      limits: { sessionMB: 0, concurrent: 3, rateKBps: 0 }  // 0 = 不限制
    }
  },
  mail: { enabled: false, provider: '', apiKey: '', from: '', smtp: { host: '', port: 587, secure: false, user: '', pass: '' } }
};
const emailCodes = new Map();   // email -> { hash, expiresAt, sentAt }
const verifiedEmails = new Map(); // email -> { token, expiresAt }（一次性 token，注册时提交）
const loginFails = new Map();     // `${ip}|${username}` -> { count, lockedUntil, lastAt }
const shareUnlockFails = new Map(); // `${ip}|${token}` -> { count, lockedUntil, lastAt }
const mailSendByIp = new Map();   // ip -> [timestamps]（每小时上限）

fs.mkdirSync(ROOT, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });
// 种子目录逐项复制：Windows 上 fs.cpSync 遇到中文目录名会原生崩溃（进程直接 127 退出），
// 这里改成手动递归 + 每项 try/catch，复制失败只跳过，绝不能影响服务启动。
function copyDirSafe(from, to) {
  try {
    fs.mkdirSync(to, { recursive: true });
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      const src = path.join(from, entry.name);
      const dst = path.join(to, entry.name);
      try {
        if (entry.isDirectory()) copyDirSafe(src, dst);
        else if (entry.isFile()) fs.copyFileSync(src, dst);
      } catch (error) {
        console.warn(`[seed] 跳过 ${entry.name}: ${error.message}`);
      }
    }
  } catch (error) {
    console.warn(`[seed] 复制目录失败 ${from}: ${error.message}`);
  }
}
if (fs.existsSync(path.join(SEED_DIR, '演示文件')) && !fs.existsSync(path.join(ROOT, '演示文件'))) {
  copyDirSafe(path.join(SEED_DIR, '演示文件'), path.join(ROOT, '演示文件'));
}

const peers = new Map();
const uploads = new Map();
const shares = new Map();
const users = new Map();      // username -> {username,salt,hash,createdAt}
const sessions = new Map();   // tokenHash -> {tokenHash,username,deviceId,createdAt,expiresAt}
const blacklist = new Set();  // deviceId（签名 id）
const blacklistIps = new Set(); // 拉黑时记录的 IP 兜底
const shareGrants = new Map();// `${token}:${deviceId}` -> key （接收方按设备授权，踢除可失效）

function saveUploads() { return store.persist('uploads', [...uploads.values()]); }
function saveShares() { return store.persist('shares', [...shares.values()]); }
function saveUsers() { return store.persist('users', [...users.values()]); }
function saveSessions() { return store.persist('sessions', [...sessions.values()]); }
function saveBlacklist() { return store.persist('blacklist', [...blacklist, ...[...blacklistIps].map(ip => `ip:${ip}`)]); }
// 返回 promise：管理端配置类写操作必须等真正落盘再回 200，否则进程被强杀会丢掉刚保存的开关。
function saveSettings() { return store.persist('settings', settings); }

async function loadState() {
  store.setDataDir(DATA_DIR);
  loadDeviceSecret();
  const state = await store.init();
  for (const item of state.uploads || []) uploads.set(item.id, item);
  for (const item of state.shares || []) {
    if (item && Array.isArray(item.files)) {
      if (item.version === 2 || !item.version) {
        item.legacyDeviceId = item.legacyDeviceId || item.owner;
        item.owner = null;
        item.version = 3;
      }
      shares.set(item.token, item);
    }
  }
  for (const item of state.users || []) users.set(item.username, item);
  for (const item of state.sessions || []) if (item && item.tokenHash) sessions.set(item.tokenHash, item);
  if (pruneExpiredSessions()) saveSessions();
  for (const id of state.blacklist || []) {
    if (typeof id === 'string' && id.startsWith('ip:')) blacklistIps.add(id.slice(3));
    else blacklist.add(id);
  }
  if (state.settings && typeof state.settings === 'object' && !Array.isArray(state.settings)) {
    const saved = state.settings;
    settings = {
      ...settings, ...saved,
      p2p: {
        ...settings.p2p, ...(saved.p2p || {}),
        stun: { ...settings.p2p.stun, ...((saved.p2p || {}).stun || {}) },
        turn: {
          ...settings.p2p.turn, ...((saved.p2p || {}).turn || {}),
          limits: { ...settings.p2p.turn.limits, ...(((saved.p2p || {}).turn || {}).limits || {}) }
        }
      },
      mail: { ...settings.mail, ...(saved.mail || {}), smtp: { ...settings.mail.smtp, ...((saved.mail || {}).smtp || {}) } }
    };
  }
  if (!users.has(ADMIN_USERNAME)) {
    users.set(ADMIN_USERNAME, {
      username: ADMIN_USERNAME, salt: crypto.randomBytes(16).toString('hex'),
      hash: '', createdAt: Date.now(), role: 'admin', status: 'active', mustSetPassword: true
    });
  }
  const admin = users.get(ADMIN_USERNAME);
  admin.role = 'admin'; admin.status = 'active'; admin.hash = admin.hash || '';
  // 配置了 ADMIN_PASSWORD 就用纯密码登录，无需令牌初始化；未配置时保留首次令牌设密码流程
  if (ADMIN_PASSWORD) {
    const salt = crypto.randomBytes(16).toString('hex');
    admin.salt = salt;
    admin.hash = await hashUserPassword(ADMIN_PASSWORD, salt);
    admin.mustSetPassword = false;
  }
  saveUsers();
}

function safeName(name) {
  let base = path.basename(String(name || '')).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim();
  if (!base || base === '.' || base === '..') throw new Error('文件名无效');
  if (base.startsWith('.')) base = `_${base.slice(1)}`;
  // 按字节截断（文件系统上限 255 字节，留余量给唯一化后缀）
  while (Buffer.byteLength(base, 'utf8') > 200) base = base.slice(0, -1);
  return base;
}
function safeRel(rel) {
  const clean = path.posix.normalize(String(rel || '').replace(/\\/g, '/')).replace(/^\/+/, '');
  if (clean === '..' || clean.startsWith('../') || path.posix.isAbsolute(clean)) throw new Error('路径无效');
  return clean === '.' ? '' : clean;
}
// 符号链接穿越防护：解析真实路径（不存在时解析最近的已存在父目录）后校验仍在 base 内
function realCheck(base, out) {
  let cur = out;
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  let realBase; let realCur;
  try { realBase = fs.realpathSync(base); realCur = fs.realpathSync(cur); } catch { return; }
  if (realCur !== realBase && !realCur.startsWith(realBase + path.sep)) throw new Error('路径越界');
}
function absFor(rel) {
  const clean = safeRel(rel);
  const out = path.resolve(ROOT, clean);
  if (out !== ROOT && !out.startsWith(ROOT + path.sep)) throw new Error('路径越界');
  realCheck(ROOT, out);
  return out;
}
// 普通用户文件区隔离：storage/<username>/；admin 看全部。点目录（.shares/.retained 等）一律拒绝。
function userBase(sess) {
  if (!sess || sess.role === 'admin') return ROOT;
  if (!validUsername(sess.username)) throw new Error('路径无效');
  const base = path.join(ROOT, sess.username);
  if (path.dirname(base) !== ROOT || path.basename(base).startsWith('.')) throw new Error('路径无效');
  return base;
}
function absForUser(sess, rel) {
  const clean = safeRel(rel);
  if (clean.split('/').some(seg => ['.shares', '.retained', '.uploads'].includes(seg))) throw new Error('路径无效');
  const base = userBase(sess);
  const out = path.resolve(base, clean);
  if (out !== base && !out.startsWith(base + path.sep)) throw new Error('路径越界');
  fs.mkdirSync(base, { recursive: true });
  realCheck(base, out);
  return out;
}
function userRel(sess, rel) {
  const clean = safeRel(rel);
  if (!sess || sess.role === 'admin') return clean;
  return clean ? `${sess.username}/${clean}` : sess.username;
}
// 管理员（adminOk 已校验）可在目录管理器中浏览整个文件系统根目录 /
function browseRoot() { return path.parse(ROOT).root; }
function resolveServerDir(input) {
  const base = browseRoot();
  const target = path.resolve(String(input || ROOT));
  if (base !== path.parse(base).root && target !== base && !target.startsWith(base + path.sep)) throw new Error('目录超出授权范围');
  return { base, target };
}

/* ============================================================
 * 统一文件管理器后端门禁（一个管理器，多个范围）
 * 前端能力矩阵负责"没权限就不给看"，这里是服务端兜底：
 * 所有文件接口都经 scopeGate 解析路径，越界一律拒绝，
 * 即使前端被绕过也拿不到范围外的数据。
 *   scope 'shared'：普通用户=storage/<username>/，管理员=共享根；
 *                   入参为相对路径，点目录段一律拒绝，
 *                   符号链接真实路径必须仍在范围内。
 *   scope 'server'：仅管理员，入参为绝对路径，范围=整个文件系统。
 * 未登录由上层 needsAuth 先行 401（公开分享路由不变）。
 * ============================================================ */
function scopeGate(req, sess, scope, input) {
  if (scope === 'server') {
    if (!adminOk(req)) { const e = new Error('需要管理员权限'); e.status = 401; throw e; }
    const raw = String(input || '');
    if (!path.isAbsolute(raw)) { const e = new Error('路径必须是绝对路径'); e.status = 400; throw e; }
    const { base, target } = resolveServerDir(raw);
    return { scope, base, target };
  }
  if (scope === 'shared') {
    // absForUser 内含：相对路径规范化、点目录拒绝、用户隔离、链接穿越校验
    return { scope, base: userBase(sess), target: absForUser(sess, input) };
  }
  throw new Error('未知文件管理器范围: ' + scope);
}
function scopeBase(sess) { return userBase(sess); }
let uniqueSeq = 0;
function uniquePath(rel) {
  const abs = absFor(rel);
  if (!fs.existsSync(abs)) return safeRel(rel);
  const dir = path.posix.dirname(rel);
  const ext = path.posix.extname(rel);
  const stem = path.posix.basename(rel, ext);
  for (;;) {
    uniqueSeq++;
    const candidate = safeRel(path.posix.join(dir === '.' ? '' : dir, `${stem} (${uniqueSeq})${ext}`));
    if (!fs.existsSync(absFor(candidate))) return candidate;
  }
}
function contentType(file) {
  return ({
    '.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.gif':'image/gif','.webp':'image/webp',
    '.bmp':'image/bmp','.svg':'image/svg+xml','.mp4':'video/mp4','.webm':'video/webm','.mov':'video/quicktime',
    '.wav':'audio/wav','.mp3':'audio/mpeg','.m4a':'audio/mp4','.pdf':'application/pdf',
    '.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.ico':'image/x-icon',
    '.txt':'text/plain; charset=utf-8','.md':'text/plain; charset=utf-8','.csv':'text/csv; charset=utf-8',
    '.json':'application/json; charset=utf-8','.html':'text/html; charset=utf-8','.htm':'text/html; charset=utf-8',
    '.xml':'text/xml; charset=utf-8','.log':'text/plain; charset=utf-8','.yml':'text/plain; charset=utf-8','.yaml':'text/plain; charset=utf-8','.ini':'text/plain; charset=utf-8','.flac':'audio/flac','.ogg':'audio/ogg','.aac':'audio/aac','.mkv':'video/x-matroska'
  })[path.extname(file).toLowerCase()] || 'application/octet-stream';
}
function clientIp(req) {
  // 默认不信任转发头（可伪造）；TRUST_PROXY=1 时取 XFF 最后一跳（最近的可信代理写入的）
  if (TRUST_PROXY) {
    const parts = String(req.headers['x-forwarded-for'] || '').split(',').map(x => x.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1].replace(/^::ffff:/, '');
  }
  return String(req.socket.remoteAddress || '未知 IP').replace(/^::ffff:/, '');
}
function ipScope(ip) {
  const addr = String(ip || '').replace(/^::ffff:/, '');
  if (!addr) return 'unknown';
  if (net.isIPv4(addr)) {
    if (/^(10\.|127\.|169\.254\.|192\.168\.)/.test(addr)) return 'lan';
    const m = /^172\.(\d+)\./.exec(addr);
    if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return 'lan';
    return 'public';
  }
  if (net.isIPv6(addr)) {
    const a = addr.toLowerCase();
    if (a === '::1' || a.startsWith('fe80:') || a.startsWith('fc') || a.startsWith('fd')) return 'lan';
    return 'public';
  }
  return 'unknown';
}
function parseUserAgent(ua) {
  let system = '未知系统';
  if (/Windows NT 10\.0/i.test(ua)) system = 'Windows 10/11';
  else if (/Windows NT 6\.3/i.test(ua)) system = 'Windows 8.1';
  else if (/Windows NT 6\.1/i.test(ua)) system = 'Windows 7';
  else if (/Android/i.test(ua)) { const m = /Android\s+([\d.]+)/i.exec(ua); system = `Android${m ? ' ' + m[1] : ''}`; }
  else if (/iPad/i.test(ua)) system = 'iPadOS';
  else if (/iPhone|iPod/i.test(ua)) system = 'iOS';
  else if (/Mac OS X/i.test(ua)) system = 'macOS';
  else if (/Linux/i.test(ua)) system = 'Linux';
  const browser = /Edg\//i.test(ua) ? 'Edge' : /OPR\//i.test(ua) ? 'Opera' : /Firefox\//i.test(ua) ? 'Firefox'
    : /Chrome\//i.test(ua) ? 'Chrome' : /Safari\//i.test(ua) ? 'Safari' : /curl\//i.test(ua) ? 'cURL' : '未知浏览器';
  const deviceType = /iPad|Tablet/i.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua)) ? '平板'
    : /Mobile|iPhone|iPod|Android/i.test(ua) ? '手机' : '桌面设备';
  return { system, browser, deviceType };
}
/* ---------- 设备身份签名：服务端 HMAC 签发的 deviceId 才可信 ---------- */
let deviceSecret = '';
function loadDeviceSecret() {
  const file = path.join(DATA_DIR, '.device-secret');
  try { deviceSecret = fs.readFileSync(file, 'utf8').trim(); } catch {}
  if (!deviceSecret) {
    deviceSecret = crypto.randomBytes(32).toString('hex');
    try { fs.writeFileSync(file, deviceSecret, { mode: 0o600 }); } catch {}
  }
}
function signDeviceId(raw) {
  const sig = crypto.createHmac('sha256', deviceSecret).update(raw).digest('base64url').slice(0, 22);
  return `${raw}.${sig}`;
}
function mintDeviceId() { return signDeviceId(crypto.randomUUID()); }
function verifiedDeviceId(value) {
  const id = String(value || '');
  const dot = id.lastIndexOf('.');
  if (dot <= 0) return '';
  const raw = id.slice(0, dot);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(raw)) return '';
  return safeEqual(id, signDeviceId(raw)) ? id : '';
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)); const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
function peerFor(req) {
  const ua = String(req.headers['user-agent'] || '');
  const cookie = /(?:^|;\s*)lan_device=([^;]+)/.exec(String(req.headers.cookie || ''));
  let cookieId = '';
  if (cookie) { try { cookieId = decodeURIComponent(cookie[1]); } catch {} }
  // 只接受服务端签名的 deviceId；未签名/伪造的一律降级为 IP+UA 匿名标识，不可用于授权/认领
  const claimed = String(req.headers['x-device-id'] || cookieId || '').slice(0, 120);
  const verified = verifiedDeviceId(claimed);
  const id = verified || `anon-${crypto.createHash('sha256').update(`${clientIp(req)}|${ua}`).digest('hex').slice(0, 24)}`;
  const now = Date.now();
  const peer = peers.get(id) || { id, firstSeen: now, uploaded: 0, downloaded: 0 };
  Object.assign(peer, { ip: clientIp(req), trusted: !!verified, ...parseUserAgent(ua), lastSeen: now });
  peers.set(id, peer);
  return peer;
}
function roleFor(deviceId, now = Date.now()) {
  for (const s of sessions.values()) {
    if (s.deviceId === deviceId && (!s.expiresAt || now <= s.expiresAt)) {
      return { role: s.role === 'admin' ? 'admin' : 'sharer', username: s.username };
    }
  }
  return { role: 'receiver', username: null };
}
function peerView(peer, now = Date.now()) {
  return {
    id: peer.id, ip: peer.ip, system: peer.system, browser: peer.browser, deviceType: peer.deviceType,
    online: now - peer.lastSeen <= ONLINE_WINDOW, firstSeen: new Date(peer.firstSeen).toISOString(),
    lastSeen: new Date(peer.lastSeen).toISOString(), uploaded: peer.uploaded, downloaded: peer.downloaded,
    ...roleFor(peer.id, now), ipScope: ipScope(peer.ip), blacklisted: blacklist.has(peer.id) || blacklistIps.has(peer.ip)
  };
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJson(req) {
  const body = await readBody(req);
  if (!body.length) return {};
  try { return JSON.parse(body.toString('utf8')); } catch { throw new Error('JSON 格式无效'); }
}
function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, 'cache-control': 'no-store' });
  res.end(body);
}
function sendError(res, status, message) { sendJson(res, status, { error: message }); }
function queryValue(url, key) {
  const encoded = url.searchParams.get(`${key}64`);
  if (encoded) {
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error('查询参数无效');
    const value = Buffer.from(encoded, 'base64url').toString('utf8');
    if (Buffer.from(value, 'utf8').toString('base64url') !== encoded) throw new Error('查询参数无效');
    return value;
  }
  return String(url.searchParams.get(key) || '');
}
function adminOk(req) {
  if (ADMIN_TOKEN && safeEqual(req.headers['x-admin-token'] || '', ADMIN_TOKEN)) return true;
  return isAdmin(sessionFor(req));
}

/* ---------- 账号 / 会话 ---------- */
function hashUserPassword(password, salt) {
  // 异步 scrypt，避免同步阻塞事件循环被并发登录冻住
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(password), String(salt), 64, (err, key) => err ? reject(err) : resolve(key.toString('hex')));
  });
}
async function makeUser(username, password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { username, salt, hash: await hashUserPassword(password, salt), createdAt: Date.now() };
}
async function verifyUser(user, password) {
  const a = Buffer.from(await hashUserPassword(password, user.salt), 'hex');
  const b = Buffer.from(user.hash || '', 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function tokenHash(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }
function pruneExpiredSessions(now = Date.now()) {
  let removed = 0;
  for (const [th, sess] of [...sessions.entries()]) {
    if (!sess || (sess.expiresAt && now > sess.expiresAt)) { sessions.delete(th); removed++; }
  }
  return removed;
}
function createSession(username, deviceId) {
  pruneExpiredSessions();
  const user = users.get(username);
  const token = crypto.randomBytes(32).toString('base64url');
  const th = tokenHash(token);
  sessions.set(th, {
    tokenHash: th, username, deviceId, role: user && user.role === 'admin' ? 'admin' : 'user',
    createdAt: Date.now(), expiresAt: Date.now() + SESSION_TTL
  });
  saveSessions();
  return token;
}
function sessionFor(req) {
  // 依次尝试三种凭据来源：某个来源的旧/失效 token 不能遮蔽后面仍有效的凭据
  // （例如切换账号后残留的 x-session-token 头 + 新登录写入的 HttpOnly Cookie）。
  const candidates = [];
  const headerToken = String(req.headers['x-session-token'] || '').trim();
  if (headerToken) candidates.push(headerToken);
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  if (bearer && bearer[1].trim()) candidates.push(bearer[1].trim());
  const cookie = /(?:^|;\s*)lan_session=([^;]+)/.exec(String(req.headers.cookie || ''));
  if (cookie) {
    let token = cookie[1];
    try { token = decodeURIComponent(token); } catch {}
    if (token.trim()) candidates.push(token.trim());
  }
  let pruned = false;
  for (const token of [...new Set(candidates)]) {
    const sess = sessions.get(tokenHash(token));
    if (!sess) continue;
    if (sess.expiresAt && Date.now() > sess.expiresAt) {
      sessions.delete(sess.tokenHash);
      pruned = true;
      continue;
    }
    if (pruned) saveSessions();
    return sess;
  }
  if (pruned) saveSessions();
  return null;
}
function sessionCookie(token) {
  return `lan_session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL / 1000)}`;
}
function clearSessionCookie() { return 'lan_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0'; }
function claimLegacyShares(sess) {
  let changed = false;
  for (const share of shares.values()) {
    if (!share.owner && share.legacyDeviceId && share.legacyDeviceId === sess.deviceId) {
      share.owner = sess.username;
      share.ownerDeviceId = sess.deviceId;
      changed = true;
    }
  }
  if (changed) saveShares();
}
function kickDevice(id) {
  for (const s of [...sessions.values()]) if (s.deviceId === id) sessions.delete(s.tokenHash);
  saveSessions();
  for (const k of [...shareGrants.keys()]) if (k.endsWith(`:${id}`)) shareGrants.delete(k);
  const p = peers.get(id);
  if (p) p.lastSeen = 0;
}

async function listFiles(dir = ROOT, rel = '', hidden = false) {
  const out = [];
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.') && (!hidden || ['.shares', '.retained', '.uploads'].includes(entry.name))) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { out.push(...await listFiles(full, childRel, hidden)); continue; }
    if (!entry.isFile()) continue;
    let st;
    try { st = await fsp.stat(full); } catch { continue; }
    out.push({
      path: childRel, name: entry.name, ext: path.extname(entry.name).toLowerCase(),
      size: st.size, modified: st.mtime.toISOString(), isDirectory: false
    });
  }
  return out;
}

async function serveStatic(req, res, url, file) {
  const full = path.join(PUBLIC_DIR, file);
  try {
    const st = await fsp.stat(full);
    if (!st.isFile()) throw new Error('not file');
    res.writeHead(200, {
      'content-type': contentType(full), 'content-length': st.size,
      'cache-control': 'no-cache', 'x-content-type-options': 'nosniff'
    });
    fs.createReadStream(full).pipe(res);
  } catch {
    sendError(res, 404, '页面不存在');
  }
}
const INLINE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp',
  'video/mp4', 'video/webm', 'video/quicktime', 'audio/wav', 'audio/mpeg', 'audio/mp4', 'audio/flac', 'audio/ogg', 'audio/aac', 'application/pdf']);
function serveRange(req, res, full, size, opts = {}) {
  const peer = peerFor(req);
  const type = contentType(full);
  const name = path.basename(full);
  // html/svg 等可执行类型一律 attachment；预览类型可 inline，但都带 nosniff + CSP sandbox 防同源脚本
  const disposition = opts.download ? 'attachment' : (opts.inline || INLINE_TYPES.has(type)) ? 'inline' : 'attachment';
  const base = {
    'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-cache',
    'content-disposition': `${disposition}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'x-content-type-options': 'nosniff',
    'content-security-policy': 'sandbox'
  };
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || ''));
  if (!range) {
    res.writeHead(200, { ...base, 'content-length': size });
    const stream = fs.createReadStream(full);
    stream.on('data', chunk => { peer.downloaded += chunk.length; });
    stream.on('error', () => { try { res.destroy(); } catch {} });
    stream.pipe(res);
    return;
  }
  let start = range[1] === '' ? null : Number(range[1]);
  let end = range[2] === '' ? null : Number(range[2]);
  if (start === null && end !== null) { start = Math.max(0, size - end); end = size - 1; }
  else if (start !== null && end === null) end = size - 1;
  if (start === null || start >= size || end < start) {
    res.writeHead(416, { 'content-range': `bytes */${size}` });
    res.end();
    return;
  }
  end = Math.min(end, size - 1);
  res.writeHead(206, { ...base, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
  const stream = fs.createReadStream(full, { start, end });
  stream.on('data', chunk => { peer.downloaded += chunk.length; });
  stream.on('error', () => { try { res.destroy(); } catch {} });
  stream.pipe(res);
}
function hashPassword(password, salt) {
  return crypto.createHash('sha256').update(`${salt}:${password}`).digest('hex');
}
function refreshShare(share) {
  if (share.state !== 'expired' && share.state !== 'retained' && share.expiresAt && Date.now() > share.expiresAt) {
    share.state = 'expired';
    saveShares();
  }
  return share;
}
/* ---------- 留存区：吊销/过期后移入留存，管理员可恢复或永久删除 ---------- */
function retainDirFor(token) { return path.join(ROOT, RETAIN_DIR, token); }
function shareDirFor(token) { return path.join(ROOT, '.shares', token); }
function retainDaysMs() { return Math.max(1, Number(settings.retainDays) || DEFAULT_RETAIN_DAYS) * 24 * 3600 * 1000; }

async function moveShareFilesToRetention(share) {
  // 只迁移落到 .shares/ 下的中转副本；服务端原有文件不动
  const localFiles = share.files.filter(f => f.path && String(f.path).startsWith('.shares/'));
  if (!localFiles.length) return false;
  const src = shareDirFor(share.token);
  const dst = retainDirFor(share.token);
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  if (fs.existsSync(src)) {
    await fsp.rm(dst, { recursive: true, force: true }).catch(() => {});
    await fsp.rename(src, dst).catch(async () => {
      await fsp.cp(src, dst, { recursive: true });
      await fsp.rm(src, { recursive: true, force: true });
    });
  }
  for (const file of localFiles) file.path = String(file.path).replace(/^\.shares\//, `${RETAIN_DIR}/`);
  return true;
}

async function retainShare(share, reason = 'expired') {
  if (share.state === 'retained') return share;
  // 不落盘的两类通路（D0 直连、R1h 流式中继）没有任何服务端副本，没有留存价值，直接销记录
  if (share.kind === 'live' || share.kind === 'stream') {
    dropStreamWaiters(share.token);
    shares.delete(share.token);
    p2pRooms.delete(share.token);
    saveShares();
    return share;
  }
  await moveShareFilesToRetention(share);
  // 未完成的分块也一并清理
  for (const file of share.files) {
    if (file.uploadId) {
      uploads.delete(file.uploadId);
      await fsp.rm(path.join(TMP, file.uploadId), { recursive: true, force: true }).catch(() => {});
      file.uploadId = null;
    }
  }
  share.state = 'retained';
  share.retainReason = reason;
  share.retainedAt = Date.now();
  share.retainUntil = Date.now() + retainDaysMs();
  share.accessKey = crypto.randomBytes(18).toString('base64url'); // 旧 key 立即失效
  for (const key of [...shareGrants.keys()]) if (key.startsWith(`${share.token}:`)) shareGrants.delete(key);
  saveUploads(); saveShares();
  return share;
}

async function purgeRetainedShare(share) {
  // 永久删除：只删留存区里的中转副本，绝不碰服务端原有文件
  for (const file of share.files) {
    if (file.path && String(file.path).startsWith(`${RETAIN_DIR}/`)) {
      await fsp.rm(absFor(file.path), { force: true }).catch(() => {});
    }
    if (file.uploadId) {
      uploads.delete(file.uploadId);
      await fsp.rm(path.join(TMP, file.uploadId), { recursive: true, force: true }).catch(() => {});
    }
  }
  await fsp.rm(retainDirFor(share.token), { recursive: true, force: true }).catch(() => {});
  shares.delete(share.token);
  for (const key of [...shareGrants.keys()]) if (key.startsWith(`${share.token}:`)) shareGrants.delete(key);
  saveUploads(); saveShares();
}

async function restoreRetainedShare(share, newPassword, ttlSeconds) {
  // 移回中转区，生成新 token/密码/失效日期，原链接立即作废
  const oldToken = share.token;
  const token = crypto.randomBytes(12).toString('base64url');
  const src = retainDirFor(oldToken);
  const dst = shareDirFor(token);
  await fsp.mkdir(path.dirname(dst), { recursive: true });
  if (fs.existsSync(src)) {
    await fsp.rm(dst, { recursive: true, force: true }).catch(() => {});
    await fsp.rename(src, dst).catch(async () => {
      await fsp.cp(src, dst, { recursive: true });
      await fsp.rm(src, { recursive: true, force: true });
    });
  }
  const now = Date.now();
  share.token = token;
  share.files = share.files.map(f => ({
    ...f,
    path: f.path && String(f.path).startsWith(`${RETAIN_DIR}/`) ? String(f.path).replace(`${RETAIN_DIR}/${oldToken}`, `.shares/${token}`) : f.path,
    state: 'ready', uploadId: null
  }));
  share.password = newPassword ? (() => {
    const salt = crypto.randomBytes(16).toString('hex');
    return { salt, hash: hashPassword(newPassword, salt) };
  })() : null;
  share.accessKey = crypto.randomBytes(18).toString('base64url');
  share.expiresAt = ttlSeconds > 0 ? now + ttlSeconds * 1000 : null;
  share.state = 'ready';
  share.createdAt = now;
  share.retainedAt = null; share.retainUntil = null; share.retainReason = null;
  share.hits = 0; share.requestedAt = null; share.readyAt = now;
  shares.delete(oldToken);
  for (const key of [...shareGrants.keys()]) if (key.startsWith(`${oldToken}:`)) shareGrants.delete(key);
  shares.set(token, share);
  saveShares();
  return share;
}

async function sweepRetention() {
  const now = Date.now();
  let changed = false;
  // 过期 → 留存（直接按 expiresAt 判断，不依赖有人访问触发 refreshShare）
  for (const share of [...shares.values()]) {
    if (share.state !== 'retained' && share.expiresAt && now > share.expiresAt) {
      await retainShare(share, 'expired');
      changed = true;
    }
  }
  // 留存到期 → 永久删除
  for (const share of [...shares.values()]) {
    if (share.state === 'retained' && share.retainUntil && now > share.retainUntil) {
      await purgeRetainedShare(share);
      changed = true;
    }
  }
  return changed;
}

function retainedShareView(share) {
  return {
    token: share.token, owner: share.owner, files: share.files.map(f => ({ index: f.index, name: f.name, size: f.size })),
    createdAt: share.createdAt, retainedAt: share.retainedAt, retainUntil: share.retainUntil, reason: share.retainReason || 'expired',
    hadPassword: !!share.password
  };
}
function shareKeyOk(share, key, deviceId) {
  if (!share.password) return true;
  if (key && safeEqual(key, share.accessKey)) return true;
  if (deviceId && key && safeEqual(shareGrants.get(`${share.token}:${deviceId}`) || '', key)) return true;
  return false;
}
function shareOwnerOnline(share, now = Date.now()) {
  if (share.kind === 'live') {
    // 直传分享的"在线"只取决于分享方是否持有信令通道
    const room = p2pRooms.get(share.token);
    return !!(room && room.hosts.size);
  }
  const onlineDevice = id => { const p = peers.get(id); return !!p && now - p.lastSeen <= ONLINE_WINDOW; };
  if (share.ownerDeviceId && onlineDevice(share.ownerDeviceId)) return true;
  if (share.owner) {
    for (const s of sessions.values()) {
      if (s.username === share.owner && onlineDevice(s.deviceId)) return true;
    }
  }
  if (!share.owner && share.legacyDeviceId && onlineDevice(share.legacyDeviceId)) return true;
  return false;
}
function ownerShareView(share, origin) {
  return {
    token: share.token, url: `${origin}/s/${share.token}`, kind: share.kind || 'relay',
    created: share.createdAt, expiresAt: share.expiresAt, state: share.state,
    passwordSet: !!share.password, requestedAt: share.requestedAt, readyAt: share.readyAt,
    ownerOnline: shareOwnerOnline(share),
    files: share.files.map(file => ({
      index: file.index, name: file.name, size: file.size, state: file.state, uploadId: file.uploadId,
      source: file.source || (file.path ? 'server' : 'local')
    }))
  };
}
/* ---------- 普通用户分享配额 ----------
 * 计入：本人未吊销（state!=='retained'）的 R2(relay) 分享中，
 * 由分享上传落盘/待传的文件（source==='local'，含 pending 预留与已落盘 .shares/ 副本）。
 * 不计：D/R1h 不落盘、已吊销进留存区、引用中转目录已有文件（source==='server'，不新增占用）。
 * 管理员不限；存量超限不删除，只是不能再建新的 R2 落盘分享。 */
function shareQuotaUsed(username) {
  let used = 0;
  for (const share of shares.values()) {
    if (!share || share.owner !== username) continue;
    if ((share.kind || 'relay') !== 'relay') continue;
    if (share.state === 'retained') continue;
    for (const file of share.files || []) {
      const landedCopy = file.path && String(file.path).startsWith('.shares/');
      if (file.source === 'local' || file.uploadId || landedCopy) used += Math.max(0, Number(file.size) || 0);
    }
  }
  return used;
}
function shareQuotaView(session) {
  if (!session) return null;
  if (isAdmin(session)) return { used: shareQuotaUsed(session.username), limit: SHARE_QUOTA_BYTES, exempt: true };
  return { used: shareQuotaUsed(session.username), limit: SHARE_QUOTA_BYTES, exempt: false };
}
function fmtBytesCn(n) {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
/* ---------- 整盘保留（磁盘剩余空间底线） ---------- */
let diskLowState = null; // null=未知，true=已进入低空间（日志只在状态翻转时打，防刷屏）
async function diskStatus() {
  try {
    if (typeof fsp.statfs !== 'function') throw new Error('statfs unavailable');
    const st = await fsp.statfs(ROOT);
    const freeBytes = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(freeBytes) || freeBytes < 0) throw new Error('statfs invalid');
    const low = freeBytes < DISK_RESERVE_BYTES;
    const warning = freeBytes < DISK_RESERVE_BYTES * 1.5;
    if (diskLowState !== low) {
      if (low) console.warn(`[disk] LOW free=${fmtBytesCn(freeBytes)} reserve=${fmtBytesCn(DISK_RESERVE_BYTES)} root=${ROOT} — R2 分享与管理员上传已限制，请管理员清理空间`);
      else if (diskLowState === true) console.log(`[disk] recovered free=${fmtBytesCn(freeBytes)} reserve=${fmtBytesCn(DISK_RESERVE_BYTES)}`);
      diskLowState = low;
    }
    return { freeBytes, reserveBytes: DISK_RESERVE_BYTES, low, warning };
  } catch {
    // statfs 不可用时放行（不因检测失败误伤分享），low=false 且 freeBytes=null 标明未知
    return { freeBytes: null, reserveBytes: DISK_RESERVE_BYTES, low: false, warning: false };
  }
}
// 落盘前检查：传完后剩余不得低于保留值。返回错误文案或 null（可落盘）。
// 管理员看数字；普通用户只看到「空间不足，已通知管理员」，不暴露磁盘细节。
async function diskReserveError(session, neededBytes) {
  const needed = Math.max(0, Number(neededBytes) || 0);
  if (!needed) return null;
  const disk = await diskStatus();
  if (disk.freeBytes === null) return null;
  if (disk.freeBytes - needed >= DISK_RESERVE_BYTES) return null;
  if (isAdmin(session)) {
    return `磁盘空间不足：剩余 ${fmtBytesCn(disk.freeBytes)}，整盘保留 ${fmtBytesCn(DISK_RESERVE_BYTES)}，本次需落盘 ${fmtBytesCn(needed)}。请先清理空间再传。`;
  }
  return '服务器空间不足，已通知管理员处理。请稍后再试，或改用不落盘的直传/流式分享。';
}
function publicShareView(share, key, deviceId, now = Date.now()) {
  const unlocked = shareKeyOk(share, key, deviceId);
  const data = {
    token: share.token, kind: share.kind || 'relay', state: share.state, createdAt: share.createdAt, expiresAt: share.expiresAt,
    needsPassword: !!share.password, unlocked, ownerOnline: shareOwnerOnline(share, now),
    readyCount: share.files.filter(file => file.state === 'ready').length, total: share.files.length
  };
  if (unlocked) {
    data.files = share.files.map(file => ({
      index: file.index, name: file.name, size: file.size, state: file.state
    }));
  }
  return data;
}
function originFor(req) {
  const proto = TRUST_PROXY ? (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http') : 'http';
  const host = String((TRUST_PROXY && req.headers['x-forwarded-host']) || req.headers.host || `127.0.0.1:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}
function validUsername(name) { return /^[a-z0-9][a-z0-9_.-]{3,31}$/.test(name) && !name.includes('..'); }

/* ---------- 临时直传（P2P）信令中转 ---------- */
// 服务端在这里只做信令：把 SDP / ICE 转发给对端，字节不经服务端。
// 通路判定：同网直连=D0，STUN 打洞=D1，TURN 中继=R1t（不落盘，字节走 coturn）；三者都不落盘。
const p2pRooms = new Map();   // token -> { hosts:Set<res>, guests:Set<res> }

function stunUrls() {
  const stun = (settings.p2p && settings.p2p.stun) || {};
  if (!stun.enabled) return [];
  const raw = Array.isArray(stun.urls) ? stun.urls : String(stun.urls || '').split(/[\s,]+/);
  return raw.map(item => String(item || '').trim()).filter(item => /^stuns?:[^\s]+$/i.test(item));
}

/* ---------- R1t：TURN 中继（插件形态，默认关闭） ---------- */
// 设计要点：
// 1) 应用服务器绝不转发字节，只把 coturn 地址 + 短时凭据下发给浏览器；
// 2) 凭据用 coturn 的 REST 机制（use-auth-secret）现铸现用，TTL 到期自动失效，
//    = 天然的"用量封顶"：谁也无法拿一条凭据长期白蹭；
// 3) 并发护栏：同时在用的分享数超过 concurrent，新会话直接降级为"只下发 STUN"，
//    不报错、不阻塞，客户端仍可 D1/D0，实在不行提示改用 R2 / R1h；
// 4) 单次上限 sessionMB 与带宽上限 rateKBps 由客户端执行（服务端在用量上报里给出 cutoff），
//    因为字节确实不经过应用服务器，服务端只能"记账 + 裁决"，诚实标注；
// 5) coturn 侧还应同时配 max-bps / user-quota（见 docs/02-服务端部署.md），双层兜底。
const TURN_TTL_DEFAULT = 600;
const turnSessions = new Map();     // 凭据标识 -> { token, role, issuedAt, expiresAt }
const turnUsage = new Map();        // token -> { bytes, sessions, lastAt }
let turnDaily = { day: dayKey(), bytes: 0, sessions: 0 };   // 当日累计（内存态，重启清零）

function dayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function turnCfg() { return (settings.p2p && settings.p2p.turn) || {}; }
function turnUrls() {
  const turn = turnCfg();
  if (!turn.enabled) return [];
  const raw = Array.isArray(turn.urls) ? turn.urls : String(turn.urls || '').split(/[\s,]+/);
  return raw.map(item => String(item || '').trim()).filter(item => /^turns?:[^\s]+$/i.test(item));
}
function turnLimits() {
  const l = turnCfg().limits || {};
  return {
    sessionMB: Math.max(0, Math.floor(Number(l.sessionMB) || 0)),
    concurrent: Math.max(1, Math.floor(Number(l.concurrent) || 3)),
    rateKBps: Math.max(0, Math.floor(Number(l.rateKBps) || 0))
  };
}
function turnTtl() { return Math.min(3600, Math.max(60, Math.floor(Number(turnCfg().ttlSeconds) || TURN_TTL_DEFAULT))); }

function pruneTurnSessions() {
  const now = Date.now();
  for (const [key, item] of [...turnSessions]) if (item.expiresAt <= now) turnSessions.delete(key);
}
function turnLiveTokens() {
  pruneTurnSessions();
  const set = new Set();
  for (const item of turnSessions.values()) set.add(item.token);
  return set;
}
// 铸造一条短时凭据：有 secret 走 coturn REST（username=过期时间戳:标签，credential=HMAC-SHA1 base64）；
// 没 secret 但有固定账号则直接复用（此时无 TTL，护栏只剩并发与客户端上限）。
function mintTurnCredential(token, role) {
  const turn = turnCfg();
  const ttl = turnTtl();
  const expiresAt = Date.now() + ttl * 1000;
  if (turn.secret) {
    const stamp = Math.floor(expiresAt / 1000);
    const username = `${stamp}:${String(token).slice(0, 8)}-${role}`;
    const credential = crypto.createHmac('sha1', String(turn.secret)).update(username).digest('base64');
    turnSessions.set(username, { token, role, issuedAt: Date.now(), expiresAt });
    return { username, credential, ttlSeconds: ttl, mode: 'secret' };
  }
  if (turn.username) {
    turnSessions.set(`fixed:${token}:${role}:${crypto.randomBytes(3).toString('hex')}`, {
      token, role, issuedAt: Date.now(), expiresAt
    });
    return { username: String(turn.username), credential: String(turn.credential || ''), ttlSeconds: 0, mode: 'fixed' };
  }
  return null;
}
function turnPublicConfig() {
  const cfg = turnCfg();
  const limits = turnLimits();
  const live = turnLiveTokens();
  return {
    enabled: !!cfg.enabled, urls: turnUrls(), rawUrls: Array.isArray(cfg.urls) ? cfg.urls : [],
    secretSet: !!cfg.secret, usernameSet: !!cfg.username, mode: cfg.secret ? 'secret' : (cfg.username ? 'fixed' : 'none'),
    ttlSeconds: turnTtl(), limits,
    active: live.size, concurrent: limits.concurrent,
    usage: { day: turnDaily.day, bytes: turnDaily.bytes, sessions: turnDaily.sessions }
  };
}

// 下发给浏览器的 ICE 配置。
// 关着 STUN 且关着 TURN 时 iceServers 为空 → 只收本机候选 → 严格纯 D0。
// ctx = { token, role }：只有带着具体分享来取配置时才可能下发 R1t 凭据（/api/config 不下发）。
function iceConfigPublic(ctx = {}) {
  const stun = stunUrls();
  const turn = turnCfg();
  const urls = turnUrls();
  const limits = turnLimits();
  const iceServers = [];
  let relay = { enabled: false, reason: '', ttlSeconds: 0 };
  if (stun.length) iceServers.push({ urls: stun });

  if (urls.length) {
    const token = String(ctx.token || '');
    const role = ctx.role === 'host' ? 'host' : 'guest';
    if (!token) {
      relay.reason = 'noshare';
    } else if (turnLiveTokens().size >= limits.concurrent && !turnLiveTokens().has(token)) {
      relay.reason = 'busy';
    } else {
      const cred = mintTurnCredential(token, role);
      if (cred) {
        iceServers.push({ urls, username: cred.username, credential: cred.credential });
        relay = { enabled: true, reason: '', ttlSeconds: cred.ttlSeconds, mode: cred.mode };
      } else relay.reason = 'nocredential';
    }
  } else if (turn.enabled) relay.reason = 'nourl';

  return {
    stunEnabled: stun.length > 0,
    turnEnabled: urls.length > 0,
    relay,
    iceServers,
    limits: { sessionMB: limits.sessionMB, rateKBps: limits.rateKBps, concurrent: limits.concurrent }
  };
}
function noteTurnUsage(token, bytes) {
  if (turnDaily.day !== dayKey()) turnDaily = { day: dayKey(), bytes: 0, sessions: 0 };
  const cur = turnUsage.get(token) || { bytes: 0, sessions: 0, lastAt: 0 };
  cur.bytes += bytes; cur.lastAt = Date.now();
  turnUsage.set(token, cur);
  turnDaily.bytes += bytes;
}
function p2pRoom(token, create = false) {
  let room = p2pRooms.get(token);
  if (!room && create) {
    room = { hosts: new Set(), guests: new Set() };
    p2pRooms.set(token, room);
  }
  return room;
}
function p2pSend(stream, event, data) {
  try { stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); return true; }
  catch { return false; }
}
function p2pBroadcast(room, side, event, data) {
  const target = side === 'host' ? room.hosts : room.guests;
  for (const stream of [...target]) {
    if (!p2pSend(stream, event, data)) target.delete(stream);
  }
}
function p2pDropIfEmpty(token) {
  const room = p2pRooms.get(token);
  if (room && !room.hosts.size && !room.guests.size) p2pRooms.delete(token);
}
function p2pLiveShare(token) {
  const share = shares.get(token);
  if (!share || share.kind !== 'live') return null;
  refreshShare(share);
  if (share.state === 'expired' || share.state === 'retained') return null;
  return share;
}

/* ---------- R1h 流式中继：边收边发，服务端不落盘 ---------- */
// 接收方先 GET 挂起等待；分享方 POST 上传后，字节直接由管道送给接收方。
// 全程不写磁盘，慢的一端通过 TCP 背压拖慢另一端；任一端断开则整条管道销毁。
const streamWaiters = new Map();   // `${token}:${index}` -> { res, at, file, timer }
function streamKey(token, index) { return `${token}:${index}`; }
function dropStreamWaiters(token) {
  for (const [key, waiter] of [...streamWaiters]) {
    if (!key.startsWith(`${token}:`)) continue;
    clearTimeout(waiter.timer);
    streamWaiters.delete(key);
    try { waiter.res.destroy(); } catch {}
  }
}
function streamShare(token) {
  const share = shares.get(token);
  if (!share || share.kind !== 'stream') return null;
  refreshShare(share);
  if (share.state === 'expired' || share.state === 'retained') return null;
  return share;
}
function streamPendingList(share) {
  const list = [];
  for (const [key, waiter] of streamWaiters) {
    if (!key.startsWith(`${share.token}:`)) continue;
    list.push({
      index: Number(key.slice(share.token.length + 1)),
      name: waiter.file.name, size: waiter.file.size,
      waitingMs: Date.now() - waiter.at
    });
  }
  return list;
}

/* ---------- 管理端实时审批通道（SSE） ---------- */
const adminStreams = new Set();   // 在线的管理端连接
function broadcastAdmin(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const stream of [...adminStreams]) {
    try { stream.write(payload); } catch { adminStreams.delete(stream); }
  }
}
function adminFromQuery(url, req) {
  // SSE 走 HttpOnly Cookie 鉴权；不再接受 query 里的 adminToken/session（会进历史与日志）
  const sess = sessionFor(req);
  if (isAdmin(sess)) return sess;
  if (ADMIN_TOKEN && safeEqual(req.headers['x-admin-token'] || '', ADMIN_TOKEN)) {
    return { role: 'admin', username: ADMIN_USERNAME, viaToken: true };
  }
  return null;
}

function isAdmin(sess) { return !!sess && sess.role === 'admin'; }
// 上传任务访问门禁：管理员全通；普通用户仅限本人分享绑定的上传（shareToken 且分享归本人），
// 独立上传任务（含旧存量）普通用户一律不可见/不可续传/不可完成。
function uploadAccessOk(record, session) {
  if (!record || !session) return false;
  if (isAdmin(session)) return true;
  if (!record.shareToken || record.owner !== session.username) return false;
  const share = shares.get(record.shareToken);
  return !!share && share.owner === session.username && share.state !== 'retained';
}
function adminSession(req) {
  const sess = sessionFor(req);
  if (isAdmin(sess)) return sess;
  if (adminOk(req)) return { role: 'admin', username: ADMIN_USERNAME, viaToken: true };
  return null;
}
function requireAdmin(res, req) {
  const sess = adminSession(req);
  if (!sess) { sendError(res, 403, '需要管理员权限'); return null; }
  return sess;
}
function publicUser(user) {
  return {
    username: user.username, role: user.role || 'user', status: user.status || 'active',
    email: user.email ? maskEmail(user.email) : '', emailVerified: !!user.emailVerified,
    createdAt: user.createdAt, approvedAt: user.approvedAt || null, approvedBy: user.approvedBy || null
  };
}
function maskEmail(email) {
  const s = String(email || '');
  const at = s.indexOf('@');
  if (at <= 1) return s ? `${s[0]}***` : '';
  return `${s.slice(0, 1)}***${s.slice(at)}`;
}
function codeHash(email, code) { return crypto.createHash('sha256').update(`${email}:${code}`).digest('hex'); }
function generateCode() { return String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }

const mxCache = new Map(); // domain -> {ok, expiresAt}
async function domainCanReceiveMail(domain) {
  const cached = mxCache.get(domain);
  if (cached && cached.expiresAt > Date.now()) return cached.ok;
  let ok = true; // DNS 临时故障时放行，避免误伤正常邮箱
  try {
    const records = await Promise.race([
      dns.resolveMx(domain),
      new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('dns timeout'), { code: 'ETIMEOUT' })), 3000))
    ]);
    // 无 MX 或 null MX（exchange 为 '.'）表示域名不收信
    ok = records.some(r => r.exchange && r.exchange !== '.');
  } catch (error) {
    if (error && (error.code === 'ENOTFOUND' || error.code === 'ENODATA')) ok = false;
  }
  mxCache.set(domain, { ok, expiresAt: Date.now() + 3600000 });
  return ok;
}
async function sendVerificationCode(email, ip) {
  const mail = settings.mail;
  if (!mail.enabled) throw new Error('管理员尚未开启邮件验证');
  const domain = email.split('@')[1] || '';
  if (!(await domainCanReceiveMail(domain))) throw new Error('该邮箱域名不存在或不支持收信，请检查邮箱是否填错');
  const now = Date.now();
  const prev = emailCodes.get(email);
  if (prev && now - prev.sentAt < CODE_RESEND_GAP) {
    throw new Error(`请 ${Math.ceil((CODE_RESEND_GAP - (now - prev.sentAt)) / 1000)} 秒后再发送`);
  }
  // 按 IP 限流：每小时最多 10 封，防轮换邮箱轰炸/烧额度
  const sent = (mailSendByIp.get(ip) || []).filter(t => now - t < 3600000);
  if (sent.length >= 10) throw new Error('发送太频繁，请稍后再试');
  sent.push(now); mailSendByIp.set(ip, sent);
  const code = generateCode();
  const subject = '文件传输中心 · 注册验证码';
  const text = `您的注册验证码是 ${code}，10 分钟内有效。如非本人操作请忽略。`;
  // 先落 sentAt 再发信，堵并发请求绕过 60 秒间隔；发信失败则回滚记录
  emailCodes.set(email, { hash: codeHash(email, code), expiresAt: now + CODE_TTL, sentAt: now, attempts: 0 });
  try {
    await deliverMail(mail, email, subject, text);
  } catch (error) {
    emailCodes.delete(email);
    throw error;
  }
}

async function deliverMail(mail, to, subject, text) {
  if (!mail.enabled) throw new Error('邮件未开启');
  if (mail.provider === 'console') {
    console.log(`[mail:console] to=${to} subject=${subject} body=${text}`);
    return;
  }
  if (mail.provider === 'resend') {
    if (!mail.apiKey) throw new Error('未配置 Resend API Key');
    if (!mail.from) throw new Error('未配置发件地址');
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${mail.apiKey}` },
      body: JSON.stringify({ from: mail.from, to: [to], subject, text }),
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) {
      let detail = '';
      try { detail = (await res.json()).message || ''; } catch {}
      throw new Error(`Resend 发送失败 (${res.status})${detail ? `：${detail}` : ''}`);
    }
    return;
  }
  if (mail.provider === 'smtp') {
    await deliverSmtp(mail.smtp, to, subject, text);
    return;
  }
  throw new Error('未配置邮件通道');
}

function deliverSmtp(cfg, to, subject, text) {
  return new Promise((resolve, reject) => {
    const from = settings.mail.from;
    if (!cfg.host || !cfg.user || !cfg.pass || !from) return reject(new Error('SMTP 配置不完整'));
    const port = Number(cfg.port) || 587;
    const secure = !!cfg.secure;
    let finished = false;
    let socket = null;
    let buffer = '';
    let step = 0;
    let extensions = '';
    const timeout = setTimeout(() => { if (socket) socket.destroy(); done(new Error('SMTP 连接超时')); }, 20000);
    const done = (err) => {
      if (finished) return; finished = true; clearTimeout(timeout);
      err ? reject(err) : resolve();
    };
    const fail = (response) => { if (socket) socket.destroy(); done(new Error(`SMTP 错误：${response}`)); };
    const line = (str) => socket.write(`${str}\r\n`);
    const encode = (str) => Buffer.from(str, 'utf8').toString('base64');
    // 多行应答解析：250-xxx 继续读，直到 250<空格> 才算一条完整应答
    function onData(chunk) {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const response = buffer.slice(0, idx); buffer = buffer.slice(idx + 2);
        if (/^\d{3}-/.test(response)) { extensions += `${response}\n`; continue; }
        extensions += `${response}\n`;
        handleResponse(Number(response.slice(0, 3)), response);
        if (finished) return;
      }
    }
    function attach(sock) {
      socket = sock;
      socket.setEncoding('utf8');
      socket.on('error', e => done(e));
      socket.on('close', () => { if (!finished) done(new Error('SMTP 连接提前关闭')); });
      socket.on('data', onData);
    }
    function handleResponse(code, response) {
      if (step === 0) {                       // greeting
        if (code !== 220) return fail(response);
        step = 1; extensions = ''; line(`EHLO ${cfg.host}`);
      } else if (step === 1) {                // EHLO
        if (code !== 250) return fail(response);
        if (!secure && port === 587) {
          // 587 必须 STARTTLS，失败就报错，绝不明文发凭据
          if (!/STARTTLS/i.test(extensions)) return fail('服务器不支持 STARTTLS，拒绝明文发送凭据');
          step = 2; line('STARTTLS');
        } else { step = 4; line('AUTH LOGIN'); }
      } else if (step === 2) {                // STARTTLS 220 -> TLS 升级
        if (code !== 220) return fail(response);
        const plain = socket;
        plain.removeAllListeners('data');
        const upgraded = tls.connect({ socket: plain, servername: cfg.host }, () => {
          step = 3; extensions = ''; line(`EHLO ${cfg.host}`);
        });
        attach(upgraded);
      } else if (step === 3) {                // TLS 内 EHLO
        if (code !== 250) return fail(response);
        step = 4; line('AUTH LOGIN');
      } else if (step === 4) {
        if (code !== 334) return fail(response);
        step = 5; line(encode(cfg.user));
      } else if (step === 5) {
        if (code !== 334) return fail(response);
        step = 6; line(encode(cfg.pass));
      } else if (step === 6) {
        if (code !== 235) return fail(response);
        step = 7; line(`MAIL FROM:<${from}>`);
      } else if (step === 7) {
        if (code !== 250) return fail(response);
        step = 8; line(`RCPT TO:<${to}>`);
      } else if (step === 8) {
        if (code !== 250 && code !== 251) return fail(response);
        step = 9; line('DATA');
      } else if (step === 9) {
        if (code !== 354) return fail(response);
        const subjectB64 = Buffer.from(subject, 'utf8').toString('base64');
        socket.write(`From: ${from}\r\nTo: ${to}\r\nSubject: =?UTF-8?B?${subjectB64}?=\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n.\r\n`);
        step = 10;
      } else if (step === 10) {
        if (code !== 250) return fail(response);
        step = 11; line('QUIT'); done();
      }
    }
    attach(secure ? tls.connect({ host: cfg.host, port, servername: cfg.host }) : net.connect({ host: cfg.host, port }));
  });
}

/* ---------- 限流 ---------- */
function failLocked(map, key) {
  const rec = map.get(key);
  return !!(rec && rec.lockedUntil && Date.now() < rec.lockedUntil);
}
function noteFail(map, key, max = 5, lockMs = 5 * 60 * 1000) {
  const now = Date.now();
  const rec = map.get(key) || { count: 0, lockedUntil: 0, lastAt: now };
  if (rec.lockedUntil && now >= rec.lockedUntil) { rec.count = 0; rec.lockedUntil = 0; }
  rec.count += 1; rec.lastAt = now;
  if (rec.count >= max) rec.lockedUntil = now + lockMs;
  map.set(key, rec);
  return rec;
}
function clearFails(map, key) { map.delete(key); }
function sweepMemory() {
  const now = Date.now();
  for (const [id, peer] of [...peers]) if (now - peer.lastSeen > 3600000) peers.delete(id);
  for (const [email, rec] of [...emailCodes]) if (rec.expiresAt < now) emailCodes.delete(email);
  for (const [email, rec] of [...verifiedEmails]) if (!rec || rec.expiresAt < now) verifiedEmails.delete(email);
  for (const map of [loginFails, shareUnlockFails]) {
    for (const [key, rec] of [...map]) if (now - rec.lastAt > 3600000) map.delete(key);
  }
  for (const [ip, list] of [...mailSendByIp]) {
    const kept = list.filter(t => now - t < 3600000);
    if (kept.length) mailSendByIp.set(ip, kept); else mailSendByIp.delete(ip);
  }
  pruneTurnSessions();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);
  const method = req.method || 'GET';
  try {
    const isApi = pathname.startsWith('/api/');
    const peer = isApi ? peerFor(req) : null;

    if (!ALLOW_PUBLIC && ipScope(clientIp(req)) !== 'lan') {
      return sendError(res, 403, '当前仅允许局域网访问');
    }
    if (isApi && method !== 'GET' && method !== 'HEAD' && req.headers.origin) {
      let originHost = '';
      try { originHost = new URL(req.headers.origin).host; } catch {}
      if (!originHost || originHost !== (req.headers.host || '')) return sendError(res, 403, '跨站请求已被拒绝');
    }
    const session = sessionFor(req);
    if (peer && !isAdmin(session) && (blacklist.has(peer.id) || blacklistIps.has(clientIp(req)))) {
      return sendError(res, 403, '该设备已被拉黑');
    }

    if (pathname === '/api/health') return sendJson(res, 200, { ok: true, version: VERSION, disk: await diskStatus() });

    // SSE 管理端实时流：EventSource 不能带自定义 header，用 query token 鉴权，绕过 needsAuth
    if (pathname === '/api/admin/events' && method === 'GET') {
      if (!adminFromQuery(url, req)) return sendError(res, 403, '需要管理员权限');
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no'
      });
      res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, version: VERSION })}\n\n`);
      adminStreams.add(res);
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(ping); adminStreams.delete(res); }
      }, 25000);
      req.on('close', () => { clearInterval(ping); adminStreams.delete(res); });
      return;
    }

    /* ---------- 临时直传：信令通道 ---------- */
    const p2pEvents = /^\/api\/p2p\/([A-Za-z0-9_-]+)\/events$/.exec(pathname);
    if (p2pEvents && method === 'GET') {
      const token = p2pEvents[1];
      const share = p2pLiveShare(token);
      if (!share) return sendError(res, 404, '直传分享不存在或已结束');
      const role = url.searchParams.get('role') === 'host' ? 'host' : 'guest';
      const key = String(url.searchParams.get('key') || '');
      const deviceId = String(url.searchParams.get('deviceId') || req.headers['x-device-id'] || '');
      if (role === 'host') {
        const sess = sessionFor(req);
        if (!sess || sess.username !== share.owner) return sendError(res, 403, '只有分享方可以建立直传通道');
      } else if (!shareKeyOk(share, key, verifiedDeviceId(deviceId))) {
        return sendError(res, 401, '需要访问密码');
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'connection': 'keep-alive',
        'x-accel-buffering': 'no'
      });
      const room = p2pRoom(token, true);
      const own = role === 'host' ? room.hosts : room.guests;
      const other = role === 'host' ? room.guests : room.hosts;
      own.add(res);
      p2pSend(res, 'hello', { role, share: publicShareView(share, key, deviceId), peerOnline: other.size > 0, ice: iceConfigPublic({ token, role }) });
      p2pBroadcast(room, role === 'host' ? 'guest' : 'host', 'peer-joined', { role });
      const ping = setInterval(() => {
        try { res.write(': ping\n\n'); } catch { clearInterval(ping); own.delete(res); }
      }, 25000);
      req.on('close', () => {
        clearInterval(ping);
        own.delete(res);
        p2pBroadcast(room, role === 'host' ? 'guest' : 'host', 'peer-left', { role });
        p2pDropIfEmpty(token);
      });
      return;
    }
    const p2pSignal = /^\/api\/p2p\/([A-Za-z0-9_-]+)\/signal$/.exec(pathname);
    if (p2pSignal && method === 'POST') {
      const token = p2pSignal[1];
      const share = p2pLiveShare(token);
      if (!share) return sendError(res, 404, '直传分享不存在或已结束');
      const body = await readJson(req);
      const role = body.role === 'host' ? 'host' : 'guest';
      const key = String(body.key || url.searchParams.get('key') || '');
      const deviceId = String(body.deviceId || req.headers['x-device-id'] || '');
      if (role === 'host') {
        const sess = sessionFor(req);
        if (!sess || sess.username !== share.owner) return sendError(res, 403, '只有分享方可以发送信令');
      } else if (!shareKeyOk(share, key, verifiedDeviceId(deviceId))) {
        return sendError(res, 401, '需要访问密码');
      }
      const room = p2pRooms.get(token);
      const other = role === 'host' ? (room && room.guests) : (room && room.hosts);
      if (!other || !other.size) return sendJson(res, 409, { ok: false, error: '对方尚未连接' });
      p2pBroadcast(room, role === 'host' ? 'guest' : 'host', 'signal', { from: role, deviceId, data: body.data });
      return sendJson(res, 200, { ok: true });
    }

    // R1t 用量上报：字节走 coturn、不经过这里，所以服务端只能"记账 + 裁决"。
    // 客户端在 relay 通路上每传一段就报一次；超过单次上限直接回 cutoff=true，让发送端主动停。
    const p2pUsage = /^\/api\/p2p\/([A-Za-z0-9_-]+)\/usage$/.exec(pathname);
    if (p2pUsage && method === 'POST') {
      const token = p2pUsage[1];
      const share = p2pLiveShare(token);
      if (!share) return sendError(res, 404, '直传分享不存在或已结束');
      const body = await readJson(req);
      const role = body.role === 'host' ? 'host' : 'guest';
      const key = String(body.key || url.searchParams.get('key') || '');
      const deviceId = String(body.deviceId || req.headers['x-device-id'] || '');
      if (role === 'host') {
        const sess = sessionFor(req);
        if (!sess || sess.username !== share.owner) return sendError(res, 403, '只有分享方可以上报用量');
      } else if (!shareKeyOk(share, key, verifiedDeviceId(deviceId))) {
        return sendError(res, 401, '需要访问密码');
      }
      const limits = turnLimits();
      const bytes = Math.max(0, Math.floor(Number(body.bytes) || 0));
      const path = String(body.path || '');
      if (path === 'R1t' || body.relay) {
        const before = (turnUsage.get(token) || { bytes: 0 }).bytes;
        noteTurnUsage(token, bytes);
        if (before === 0 && bytes > 0) turnDaily.sessions += 1;
      }
      const total = (turnUsage.get(token) || { bytes: 0 }).bytes;
      const limitBytes = limits.sessionMB > 0 ? limits.sessionMB * 1024 * 1024 : 0;
      const cutoff = limitBytes > 0 && total >= limitBytes;
      return sendJson(res, 200, {
        ok: true, bytes: total, limitBytes, cutoff,
        reason: cutoff ? 'session-limit' : '',
        limits: { rateKBps: limits.rateKBps, concurrent: limits.concurrent }
      });
    }

    // 注册方轮询审批状态：按用户名查询（用户名是公开标识，不含敏感信息）
    if (pathname === '/api/auth/status' && method === 'GET') {
      const username = String(url.searchParams.get('username') || '').trim().toLowerCase();
      const user = users.get(username);
      if (!user) return sendError(res, 404, '用户不存在');
      return sendJson(res, 200, { username: user.username, status: user.status, role: user.role || 'user' });
    }

    if (pathname === '/api/auth/register' && method === 'POST') {
      const body = await readJson(req);
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      const email = String(body.email || '').trim().toLowerCase();
      if (!validUsername(username)) return sendError(res, 400, '用户名需 4-32 位小写字母/数字/._-');
      if (password.length < 8 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) return sendError(res, 400, '密码需至少 8 位，且同时包含字母和数字');
      if (users.has(username)) return sendError(res, 409, '用户名已存在');
      if (email && [...users.values()].some(u => u.email && u.email === email)) {
        return sendError(res, 409, '该邮箱已被注册');
      }
      if (settings.mode === 'public') {
        if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(email) || email.includes('..')) return sendError(res, 400, '邮箱格式不正确');
        const rec = verifiedEmails.get(email);
        if (!rec || rec.expiresAt < Date.now() || !safeEqual(body.emailToken || '', rec.token)) {
          if (rec && rec.expiresAt < Date.now()) verifiedEmails.delete(email);
          return sendError(res, 400, '请先完成邮箱验证码验证');
        }
        verifiedEmails.delete(email);
      }
      const user = await makeUser(username, password);
      user.role = 'user';
      user.status = 'pending';
      user.email = settings.mode === 'public' ? email : (email || '');
      user.emailVerified = settings.mode === 'public';
      users.set(username, user);
      await saveUsers();
      broadcastAdmin('pending', { user: publicUser(user), mode: settings.mode, at: Date.now() });
      return sendJson(res, 200, { ok: true, pending: true, username, message: '注册已提交，等待管理员审批' });
    }
    if (pathname === '/api/auth/email/send' && method === 'POST') {
      const body = await readJson(req);
      const email = String(body.email || '').trim().toLowerCase();
      if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(email) || email.includes('..')) return sendError(res, 400, '邮箱格式不正确');
      try { await sendVerificationCode(email, clientIp(req)); } catch (error) { return sendError(res, 400, error.message); }
      return sendJson(res, 200, { ok: true, message: '验证码已发送，10 分钟内有效' });
    }
    if (pathname === '/api/auth/email/verify' && method === 'POST') {
      const body = await readJson(req);
      const email = String(body.email || '').trim().toLowerCase();
      const code = String(body.code || '').trim();
      const record = emailCodes.get(email);
      if (!record || record.expiresAt < Date.now()) {
        emailCodes.delete(email);
        return sendError(res, 400, '验证码已过期，请重新发送');
      }
      if (!safeEqual(codeHash(email, code), record.hash)) {
        record.attempts = (record.attempts || 0) + 1;
        if (record.attempts >= 5) {
          emailCodes.delete(email);
          return sendError(res, 400, '验证码错误次数过多，已作废，请重新发送');
        }
        return sendError(res, 400, '验证码不正确');
      }
      emailCodes.delete(email);
      const emailToken = crypto.randomBytes(24).toString('base64url');
      verifiedEmails.set(email, { token: emailToken, expiresAt: Date.now() + CODE_TTL });
      return sendJson(res, 200, { ok: true, emailToken, message: '邮箱验证通过，请在 10 分钟内完成注册' });
    }
    if (pathname === '/api/auth/login' && method === 'POST') {
      const body = await readJson(req);
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      const failKey = `${clientIp(req)}|${username}`;
      if (failLocked(loginFails, failKey)) return sendError(res, 429, '登录失败次数过多，请 5 分钟后再试');
      const user = users.get(username);
      if (!user) {
        await hashUserPassword(password, 'dummy-salt-for-timing'); // 抹平用户名枚举时序
        noteFail(loginFails, failKey);
        return sendError(res, 401, '用户名或密码不正确');
      }
      if (user.mustSetPassword || !user.hash) {
        if (!ADMIN_TOKEN || !safeEqual(body.adminToken || '', ADMIN_TOKEN)) {
          noteFail(loginFails, failKey);
          return sendError(res, 403, '管理员账号尚未设置密码，请凭管理员令牌初始化');
        }
        if (password.length < 6) return sendError(res, 400, '请设置至少 6 位管理员密码');
        const salt = crypto.randomBytes(16).toString('hex');
        user.salt = salt; user.hash = await hashUserPassword(password, salt); user.mustSetPassword = false;
        await saveUsers();
      } else if (!(await verifyUser(user, password))) {
        noteFail(loginFails, failKey);
        return sendError(res, 401, '用户名或密码不正确');
      }
      if ((user.status || 'active') !== 'active') return sendError(res, 403, '账号待管理员审批');
      clearFails(loginFails, failKey);
      // 已有签名设备沿用；否则服务端新签发一个，前端存下来回传
      const deviceId = peer.trusted ? peer.id : mintDeviceId();
      const token = createSession(username, deviceId);
      if (peer.trusted) claimLegacyShares({ username, deviceId });
      res.setHeader('set-cookie', sessionCookie(token));
      return sendJson(res, 200, { ok: true, token, username, role: user.role || 'user', deviceId });
    }
    if (pathname === '/api/auth/me' && method === 'GET') {
      const user = session ? users.get(session.username) : null;
      return sendJson(res, 200, {
        username: session ? session.username : null,
        deviceId: session ? session.deviceId : (peer ? peer.id : null),
        role: session ? (session.role || 'user') : null,
        status: user ? (user.status || 'active') : null
      });
    }

    // 公开接口：注册页需在登录前读取当前模式；分享查看/解锁/请求/状态/下载/流式接收；其余 API 需登录
    // stream/:index 的 GET 允许匿名（接收方无账号），POST 仍由端点内部校验必须是分享方
    const sharePublic = /^\/api\/shares\/[A-Za-z0-9_-]+(\/(unlock|request|status|download|stream\/\d+))?$/.test(pathname);
    const configPublic = pathname === '/api/config' && method === 'GET';
    const tokenAdmin = !!ADMIN_TOKEN && safeEqual(req.headers['x-admin-token'] || '', ADMIN_TOKEN);
    const needsAuth = isApi && !tokenAdmin && !configPublic && !(sharePublic && method !== 'DELETE');
    if (needsAuth && !session) return sendError(res, 401, '需要登录');

    if (pathname === '/api/auth/logout' && method === 'POST') {
      if (session) { sessions.delete(session.tokenHash); saveSessions(); }
      res.setHeader('set-cookie', clearSessionCookie());
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/admin/summary' && method === 'GET') {
      if (!requireAdmin(res, req)) return;
      return sendJson(res, 200, {
        mode: settings.mode,
        mail: { enabled: settings.mail.enabled, provider: settings.mail.provider, from: settings.mail.from },
        users: [...users.values()].map(publicUser).sort((a, b) => b.createdAt - a.createdAt),
        adminTokenSet: !!ADMIN_TOKEN, storeDriver: store.DRIVER, retainDays: Number(settings.retainDays) || DEFAULT_RETAIN_DAYS,
        p2p: {
          stun: { enabled: !!(settings.p2p && settings.p2p.stun && settings.p2p.stun.enabled), urls: stunUrls(), rawUrls: ((settings.p2p && settings.p2p.stun && settings.p2p.stun.urls) || []) },
          turn: turnPublicConfig()
        }
      });
    }
    // 留存区：仅管理员可见
    if (pathname === '/api/admin/retained' && method === 'GET') {
      if (!requireAdmin(res, req)) return;
      const list = [...shares.values()].filter(s => s.state === 'retained')
        .map(retainedShareView).sort((a, b) => (b.retainedAt || 0) - (a.retainedAt || 0));
      return sendJson(res, 200, { shares: list, retainDays: Number(settings.retainDays) || DEFAULT_RETAIN_DAYS });
    }
    if (pathname === '/api/admin/retained/retention' && method === 'POST') {
      if (!requireAdmin(res, req)) return;
      const body = await readJson(req);
      const days = Math.floor(Number(body.retainDays));
      if (!Number.isInteger(days) || days < 1 || days > 365) return sendError(res, 400, '留存天数需为 1-365');
      settings.retainDays = days;
      // 已入留存区的记录按新天数顺延保留期
      for (const s of shares.values()) if (s.state === 'retained') s.retainUntil = s.retainedAt + days * 24 * 3600 * 1000;
      await saveSettings(); await saveShares();
      return sendJson(res, 200, { ok: true, retainDays: days });
    }
    if (pathname === '/api/admin/retained/restore' && method === 'POST') {
      if (!requireAdmin(res, req)) return;
      const body = await readJson(req);
      const share = shares.get(String(body.token || ''));
      if (!share || share.state !== 'retained') return sendError(res, 404, '留存记录不存在');
      const password = String(body.password || '');
      const ttl = Number(body.ttlSeconds) || 0;
      const fresh = await restoreRetainedShare(share, password, ttl);
      return sendJson(res, 200, { ok: true, share: ownerShareView(fresh, originFor(req)) });
    }
    const retainMatch = /^\/api\/admin\/retained\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (retainMatch && method === 'DELETE') {
      if (!requireAdmin(res, req)) return;
      const share = shares.get(retainMatch[1]);
      if (!share || share.state !== 'retained') return sendError(res, 404, '留存记录不存在');
      await purgeRetainedShare(share);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/admin/mode' && method === 'POST') {
      if (!requireAdmin(res, req)) return;
      const body = await readJson(req);
      const mode = String(body.mode || '');
      if (!['lan', 'public'].includes(mode)) return sendError(res, 400, '模式只能是 lan 或 public');
      settings.mode = mode;
      await saveSettings();
      return sendJson(res, 200, { ok: true, mode });
    }
    if (pathname === '/api/admin/p2p' && method === 'POST') {
      if (!requireAdmin(res, req)) return;
      const body = await readJson(req);
      settings.p2p = settings.p2p || {};
      const stun = settings.p2p.stun = settings.p2p.stun || { enabled: false, urls: [] };
      if (body.urls !== undefined) {
        const list = Array.isArray(body.urls) ? body.urls : String(body.urls || '').split(/[\s,]+/);
        stun.urls = list.map(item => String(item || '').trim()).filter(Boolean);
      }
      if (body.enabled !== undefined) stun.enabled = !!body.enabled;

      // R1t（TURN）插件配置：与 STUN 分开存、分开开，互不牵连
      if (body.turn && typeof body.turn === 'object') {
        const turn = settings.p2p.turn = settings.p2p.turn || {};
        const src = body.turn;
        if (src.urls !== undefined) {
          const list = Array.isArray(src.urls) ? src.urls : String(src.urls || '').split(/[\s,]+/);
          turn.urls = list.map(item => String(item || '').trim()).filter(Boolean);
        }
        if (src.enabled !== undefined) turn.enabled = !!src.enabled;
        // 密钥/账号允许 '********' 占位回传，避免管理面板把密钥写成掩码
        if (src.secret !== undefined && src.secret !== '********') turn.secret = String(src.secret || '').trim();
        if (src.username !== undefined && src.username !== '********') turn.username = String(src.username || '').trim();
        if (src.credential !== undefined && src.credential !== '********') turn.credential = String(src.credential || '').trim();
        if (src.ttlSeconds !== undefined) turn.ttlSeconds = Math.min(3600, Math.max(60, Math.floor(Number(src.ttlSeconds) || TURN_TTL_DEFAULT)));
        if (src.limits && typeof src.limits === 'object') {
          turn.limits = turn.limits || {};
          for (const key of ['sessionMB', 'concurrent', 'rateKBps']) {
            if (src.limits[key] !== undefined) turn.limits[key] = Math.max(0, Math.floor(Number(src.limits[key]) || 0));
          }
          if (!turn.limits.concurrent) turn.limits.concurrent = 3;
        }
      }
      // 开启时必须有地址 + 可用凭据来源，否则等于挂着"已开启"的牌子却一条中继都给不出
      if (stun.enabled && !stunUrls().length) return sendError(res, 400, '开启 STUN 需至少填写一条 stun: 或 stuns: 地址');
      const turnNow = turnCfg();
      if (turnNow.enabled && !turnUrls().length) return sendError(res, 400, '开启 TURN 需至少填写一条 turn: 或 turns: 地址');
      if (turnNow.enabled && !turnNow.secret && !turnNow.username) {
        return sendError(res, 400, '开启 TURN 需填写 coturn 共享密钥（推荐）或固定账号密码');
      }
      await saveSettings();
      return sendJson(res, 200, {
        ok: true,
        p2p: { stun: { enabled: !!stun.enabled, urls: stunUrls(), rawUrls: stun.urls }, turn: turnPublicConfig() }
      });
    }
    // TURN 自检用凭据：只给管理员，TTL 很短，专门用来"能不能分配到 relay 候选"
    if (pathname === '/api/admin/p2p/turn-probe' && method === 'POST') {
      if (!requireAdmin(res, req)) return;
      const urls = turnUrls();
      if (!urls.length) return sendError(res, 400, 'TURN 未开启或未填地址');
      const cred = mintTurnCredential('probe0', 'guest');
      if (!cred) return sendError(res, 400, 'TURN 缺少可用凭据来源（共享密钥或固定账号）');
      return sendJson(res, 200, {
        ok: true, ttlSeconds: cred.ttlSeconds,
        iceServers: [{ urls, username: cred.username, credential: cred.credential }]
      });
    }
    if (pathname === '/api/admin/mail' && method === 'POST') {
      if (!requireAdmin(res, req)) return;
      const body = await readJson(req);
      const mail = settings.mail;
      mail.enabled = !!body.enabled;
      mail.provider = String(body.provider || '');
      if (!['', 'console', 'resend', 'smtp'].includes(mail.provider)) return sendError(res, 400, '邮件通道不支持');
      if (body.from !== undefined) mail.from = String(body.from || '').trim();
      if (body.apiKey !== undefined && body.apiKey !== '********') mail.apiKey = String(body.apiKey || '').trim();
      const smtp = body.smtp && typeof body.smtp === 'object' ? body.smtp : {};
      for (const key of ['host', 'user', 'pass']) {
        if (smtp[key] !== undefined && smtp[key] !== '********') mail.smtp[key] = String(smtp[key] || '').trim();
      }
      if (smtp.port !== undefined) mail.smtp.port = Number(smtp.port) || 587;
      if (smtp.secure !== undefined) mail.smtp.secure = !!smtp.secure;
      if (mail.enabled && !mail.provider) return sendError(res, 400, '开启邮件需选择通道');
      await saveSettings();
      return sendJson(res, 200, { ok: true, mail: {
        enabled: mail.enabled, provider: mail.provider, from: mail.from,
        apiKeySet: !!mail.apiKey, smtp: { host: mail.smtp.host, port: mail.smtp.port, secure: mail.smtp.secure, userSet: !!mail.smtp.user, passSet: !!mail.smtp.pass }
      } });
    }
    if (pathname === '/api/admin/mail/test' && method === 'POST') {
      if (!requireAdmin(res, req)) return;
      const body = await readJson(req);
      const to = String(body.to || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return sendError(res, 400, '请填写有效收件邮箱');
      try { await deliverMail(settings.mail, to, '文件传输中心 · 邮件测试', '如果你收到这封邮件，说明邮件通道配置成功。'); }
      catch (error) { return sendError(res, 400, error.message); }
      return sendJson(res, 200, { ok: true, message: '测试邮件已发送' });
    }
    let match = /^\/api\/admin\/users\/([A-Za-z0-9_.-]+)\/(approve|reject)$/.exec(pathname);
    if (match && method === 'POST') {
      const admin = requireAdmin(res, req);
      if (!admin) return;
      const user = users.get(match[1]);
      if (!user) return sendError(res, 404, '用户不存在');
      if (match[2] === 'approve') {
        user.status = 'active'; user.approvedAt = Date.now(); user.approvedBy = admin.username || ADMIN_USERNAME;
      } else {
        user.status = 'rejected'; user.rejectedAt = Date.now();
        for (const [th, s] of [...sessions.entries()]) if (s.username === user.username) sessions.delete(th);
        saveSessions();
      }
      await saveUsers();
      broadcastAdmin('reviewed', { user: publicUser(user), action: match[2], at: Date.now() });
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }
    if (pathname === '/api/config' && method === 'GET') {
      // 未登录只暴露注册页必需的最小字段；完整配置需登录
      if (!session) {
        return sendJson(res, 200, {
          mode: settings.mode,
          mailEnabled: settings.mail.enabled,
          emailRequired: settings.mode === 'public'
        });
      }
      return sendJson(res, 200, {
        storageDir: isAdmin(session) ? ROOT : '', port: PORT, host: HOST, adminRequired: !!ADMIN_TOKEN,
        allowPublic: ALLOW_PUBLIC, chunkSize: CHUNK_SIZE, shareQuota: shareQuotaView(session),
        disk: isAdmin(session) ? await diskStatus() : null,
        mode: settings.mode, mailEnabled: settings.mail.enabled,
        emailRequired: settings.mode === 'public',
        p2p: iceConfigPublic()
      });
    }
    if (pathname === '/api/net' && method === 'GET') {
      if (!requireAdmin(res, req)) return;
      const addresses = [];
      for (const [name, list] of Object.entries(os.networkInterfaces())) {
        for (const item of list || []) addresses.push({ name, address: item.address, family: String(item.family), internal: item.internal });
      }
      return sendJson(res, 200, { pid: process.pid, storageDir: ROOT, host: HOST, port: PORT, addresses });
    }
    if (pathname === '/api/activity' && method === 'GET') {
      if (!requireAdmin(res, req)) return;
      const now = Date.now();
      const devices = [...peers.values()].filter(p => now - p.lastSeen < 3600000)
        .map(p => peerView(p, now))
        .sort((a, b) => Number(b.online) - Number(a.online) || b.lastSeen.localeCompare(a.lastSeen));
      for (const id of blacklist) {
        if (!peers.has(id)) {
          devices.push({ id, role: 'receiver', username: null, online: false, blacklisted: true, ip: '-', system: '未知设备', browser: '', deviceType: '设备', ipScope: 'unknown', uploaded: 0, downloaded: 0 });
        }
      }
      for (const ip of blacklistIps) {
        devices.push({ id: `ip:${ip}`, role: 'receiver', username: null, online: false, blacklisted: true, ip, system: '拉黑 IP', browser: '', deviceType: '设备', ipScope: ipScope(ip), uploaded: 0, downloaded: 0 });
      }
      const serverEntry = { id: 'server', role: 'server', username: null, online: true, system: '服务器', browser: '', deviceType: '服务端', ip: '127.0.0.1', ipScope: 'lan', blacklisted: false, storageDir: ROOT, version: VERSION, uploaded: 0, downloaded: 0 };
      return sendJson(res, 200, { self: peerView(peer, now), server: serverEntry, devices: [serverEntry, ...devices], updated: new Date(now).toISOString() });
    }

    /* ---------- 设备管理（需登录分享方） ---------- */
    match = /^\/api\/devices\/([A-Za-z0-9_.:-]+)\/kick$/.exec(pathname);
    if (match && method === 'POST') {
      if (!requireAdmin(res, req)) return;
      kickDevice(match[1]);
      return sendJson(res, 200, { ok: true });
    }
    match = /^\/api\/devices\/([A-Za-z0-9_.:-]+)\/blacklist$/.exec(pathname);
    if (match && (method === 'PUT' || method === 'POST')) {
      if (!requireAdmin(res, req)) return;
      blacklist.add(match[1]);
      const target = peers.get(match[1]);
      if (target && target.ip) blacklistIps.add(target.ip); // IP 兜底：换 deviceId 也进不来
      await saveBlacklist();
      kickDevice(match[1]);
      return sendJson(res, 200, { ok: true });
    }
    if (match && method === 'DELETE') {
      if (!requireAdmin(res, req)) return;
      if (match[1].startsWith('ip:')) blacklistIps.delete(match[1].slice(3));
      else {
        blacklist.delete(match[1]);
        const target = peers.get(match[1]);
        if (target && target.ip) blacklistIps.delete(target.ip);
      }
      await saveBlacklist();
      return sendJson(res, 200, { ok: true });
    }
    match = /^\/api\/devices\/([A-Za-z0-9_.:-]+)$/.exec(pathname);
    if (match && method === 'DELETE') {
      if (!requireAdmin(res, req)) return;
      kickDevice(match[1]);
      peers.delete(match[1]);
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/files' && method === 'GET') {
      const q = queryValue(url, 'q').toLowerCase();
      const type = String(url.searchParams.get('type') || 'all');
      const base = scopeBase(session);
      fs.mkdirSync(base, { recursive: true });
      let files = await listFiles(base, '', url.searchParams.get('hidden') === '1');
      if (q) {
        if (/[*?]/.test(q)) {
          const re = new RegExp('^' + q.split('').map(c => c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('') + '$', 'i');
          files = files.filter(f => re.test(f.name) || re.test(f.path));
        } else files = files.filter(f => f.path.toLowerCase().includes(q));
      }
      if (type === 'image') files = files.filter(f => /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(f.name));
      else if (type === 'video') files = files.filter(f => /\.(mp4|mov|webm|mkv)$/i.test(f.name));
      else if (type === 'other') files = files.filter(f => !/\.(png|jpe?g|gif|webp|bmp|svg|mp4|mov|webm|mkv)$/i.test(f.name));
      files.sort((a, b) => b.modified.localeCompare(a.modified));
      return sendJson(res, 200, { files, storageDir: isAdmin(session) ? ROOT : '' });
    }
    if (pathname === '/api/file' && method === 'GET') {
      const rel = queryValue(url, 'path');
      const full = scopeGate(req, session, 'shared', rel).target;
      const st = await fsp.stat(full);
      if (!st.isFile()) return sendError(res, 400, '不是文件');
      return sendJson(res, 200, {
        file: { path: safeRel(rel), name: path.basename(rel), ext: path.extname(rel).toLowerCase(), size: st.size, modified: st.mtime.toISOString() }
      });
    }
    if (pathname === '/api/file' && method === 'DELETE') {
      const rel = queryValue(url, 'path');
      if (!safeRel(rel)) return sendError(res, 400, '不能删除根目录');
      await fsp.rm(scopeGate(req, session, 'shared', rel).target, { recursive: true, force: true });
      console.log(`[file-delete] ${session ? session.username : 'admin-token'} ${rel}`);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/download' && method === 'GET') {
      const rel = queryValue(url, 'path');
      const full = scopeGate(req, session, 'shared', rel).target;
      const st = await fsp.stat(full);
      if (!st.isFile()) return sendError(res, 400, '不是文件');
      return serveRange(req, res, full, st.size);
    }
    if (pathname === '/api/mkdir' && method === 'POST') {
      const body = await readJson(req);
      const rel = safeRel(String(body.path || ''));
      if (!rel) return sendError(res, 400, '目录名无效');
      await fsp.mkdir(scopeGate(req, session, 'shared', rel).target, { recursive: true });
      return sendJson(res, 200, { ok: true, path: rel });
    }
    if (pathname === '/api/config/storage' && method === 'POST') {
      const body = await readJson(req);
      const { target } = scopeGate(req, session, 'server', String(body.path || ''));
      await fsp.mkdir(target, { recursive: true });
      ROOT = target;
      fs.mkdirSync(TMP, { recursive: true });
      return sendJson(res, 200, { storageDir: ROOT });
    }
    if (pathname === '/api/fs/list' && method === 'GET') {
      const { base, target } = scopeGate(req, session, 'server', queryValue(url, 'path') || ROOT);
      const st = await fsp.stat(target);
      if (!st.isDirectory()) return sendError(res, 400, '目标不是目录');
      const rawEntries = await fsp.readdir(target, { withFileTypes: true });
      const entries = [];
      for (const e of rawEntries) {
        const p = path.join(target, e.name);
        const isSymlink = e.isSymbolicLink();
        let st2 = null;
        try { st2 = await fsp.stat(p); } catch {}
        if (st2 && st2.isDirectory()) {
          let childDirs = 0, childFiles = 0;
          try { for (const c of await fsp.readdir(p, { withFileTypes: true })) { if (c.isDirectory()) childDirs++; else childFiles++; } } catch {}
          entries.push({ name: e.name, path: p, isDir: true, size: 0, mtime: st2.mtimeMs, isSymlink, childDirs, childFiles });
        }
        else if (st2 && st2.isFile()) entries.push({ name: e.name, path: p, isDir: false, size: st2.size, mtime: st2.mtimeMs, isSymlink });
        else entries.push({ name: e.name, path: p, isDir: false, size: 0, mtime: 0, isSymlink, special: true });
      }
      entries.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, 'zh-CN'));
      const crumbs = [{ name: base, path: base }];
      let current = base;
      for (const part of path.relative(base, target).split(path.sep).filter(Boolean)) {
        current = path.join(current, part);
        crumbs.push({ name: part, path: current });
      }
      return sendJson(res, 200, { base, path: target, parent: target === base ? null : path.dirname(target), crumbs, entries,
        counts: { dirs: entries.filter(e => e.isDir).length, files: entries.filter(e => !e.isDir).length } });
    }
    if (pathname === '/api/fs/stat' && method === 'GET') {
      const { target } = scopeGate(req, session, 'server', queryValue(url, 'path'));
      const lst = await fsp.lstat(target).catch(() => null);
      if (!lst) return sendError(res, 404, '路径不存在');
      const isSymlink = lst.isSymbolicLink();
      let linkTarget = null;
      if (isSymlink) { try { linkTarget = await fsp.readlink(target); } catch {} }
      const st = isSymlink ? await fsp.stat(target).catch(() => null) : lst;
      const isDir = !!(st && st.isDirectory());
      const isFile = !!(st && st.isFile());
      let childDirs = 0, childFiles = 0;
      if (isDir) {
        try { for (const c of await fsp.readdir(target, { withFileTypes: true })) { if (c.isDirectory()) childDirs++; else childFiles++; } } catch {}
      }
      return sendJson(res, 200, {
        name: path.basename(target) || target, path: target, isDir,
        size: isFile ? st.size : 0, mtime: st ? st.mtimeMs : lst.mtimeMs,
        ext: isDir ? '' : path.extname(target).toLowerCase(),
        isSymlink, linkTarget, special: !isDir && !isFile, childDirs, childFiles
      });
    }
    if (pathname === '/api/fs/preview' && method === 'GET') {
      const { target } = scopeGate(req, session, 'server', queryValue(url, 'path'));
      // lstat 先行：特殊文件（设备/FIFO/套接字）永不读取内容；符号链接仅当目标为普通文件时跟随
      const lst = await fsp.lstat(target).catch(() => null);
      if (!lst) return sendError(res, 404, '路径不存在');
      const st = lst.isSymbolicLink() ? await fsp.stat(target).catch(() => null) : lst;
      if (!st || !st.isFile()) return sendError(res, 400, '不是普通文件，不能预览');
      return serveRange(req, res, target, st.size, url.searchParams.get('download') === '1' ? { download: true } : { inline: true });
    }
    if (pathname === '/api/fs/search' && method === 'GET') {
      const { target } = scopeGate(req, session, 'server', queryValue(url, 'path') || ROOT);
      const q = queryValue(url, 'q').toLowerCase();
      if (!q) return sendError(res, 400, '请输入搜索词');
      const re = /[*?]/.test(q) ? new RegExp('^' + q.split('').map(c => c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('') + '$', 'i') : null;
      const results = [];
      const MAX = 500;
      async function walk(dir, depth) {
        if (depth > 12 || results.length >= MAX) return;
        let items; try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
        for (const e of items) {
          if (results.length >= MAX) return;
          const p = path.join(dir, e.name);
          const match = re ? re.test(e.name) : e.name.toLowerCase().includes(q);
          if (match) {
            let size = 0, mtime = 0; try { const st3 = await fsp.stat(p); size = st3.size; mtime = st3.mtimeMs; } catch {}
            results.push({ name: e.name, path: p, isDir: e.isDirectory(), size, mtime, special: !e.isDirectory() && !e.isFile() && !e.isSymbolicLink() });
          }
          if (e.isDirectory() && !e.isSymbolicLink()) await walk(p, depth + 1);
        }
      }
      await walk(target, 0);
      return sendJson(res, 200, { base: target, results, truncated: results.length >= MAX,
        counts: { dirs: results.filter(e => e.isDir).length, files: results.filter(e => !e.isDir).length } });
    }
    if (pathname === '/api/search/reauth' && method === 'POST') {
      if (!adminOk(req)) return sendError(res, 401, '需要管理员权限');
      const body = await readJson(req);
      if (!fileSearch.verifyReauth(body.password)) return sendJson(res, 403, { error: '二次鉴权失败', need_reauth: true });
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/search' && method === 'GET') {
      const { target: root } = scopeGate(req, session, 'server', queryValue(url, 'root') || '/home/hatch');
      const q = queryValue(url, 'q');
      const mode = String(url.searchParams.get('mode') || 'all');
      if (!['all','substring','glob','regex','content'].includes(mode)) return sendError(res, 400, 'mode 无效');
      const includeSensitive = url.searchParams.get('include_sensitive') === '1';
      if (includeSensitive && !fileSearch.verifyReauth(req.headers['x-reauth-password']))
        return sendJson(res, 403, { error: '需要二次鉴权', need_reauth: true });
      const forceRefresh = url.searchParams.get('force_refresh') === '1';
      const autoSync = url.searchParams.get('auto_sync') !== '0';
      let syncInfo = null;
      const includeHeavyDirs = url.searchParams.get('include_heavy_dirs') === '1';
      if (forceRefresh || (autoSync && Date.now() - fileSearch.lastSyncAt(root, includeHeavyDirs) > 60000)) {
        syncInfo = await fileSearch.syncIndex(root, { includeHeavyDirs });
      }
      const t0 = Date.now();
      try {
        const result = await fileSearch.search({ root, q, mode,
          caseSensitive: url.searchParams.get('case_sensitive') === '1',
          includeHidden: url.searchParams.get('include_hidden') !== '0',
          includeHeavyDirs,
          includeSensitive,
          limit: Math.min(2000, Math.max(1, Number(url.searchParams.get('limit')) || 500)),
          offset: Math.max(0, Number(url.searchParams.get('offset')) || 0) });
        return sendJson(res, 200, { ...result, sync_info: syncInfo, query_ms: Date.now() - t0 });
      } catch (e) {
        if (e.code === 'BAD_REGEX') return sendError(res, 400, e.message);
        throw e;
      }
    }
    if (pathname === '/api/fs/transfer' && method === 'POST') {
      const body = await readJson(req);
      const from = scopeGate(req, session, 'server', String(body.from || '')).target;
      const toDir = scopeGate(req, session, 'server', String(body.toDir || '')).target;
      const mode = body.mode === 'copy' ? 'copy' : 'move';
      const fromStat = await fsp.stat(from).catch(() => null);
      if (!fromStat || !fromStat.isFile()) return sendError(res, 400, '源文件不存在或不是普通文件');
      const dirStat = await fsp.stat(toDir).catch(() => null);
      if (!dirStat || !dirStat.isDirectory()) return sendError(res, 400, '目标目录不存在');
      if (path.dirname(from) === toDir) return sendError(res, 400, '源文件已在目标目录中');
      let dest = path.join(toDir, path.basename(from));
      if (fs.existsSync(dest)) {
        const ext = path.extname(dest); const stem = path.basename(dest, ext);
        let n = 1;
        while (fs.existsSync(dest)) dest = path.join(toDir, `${stem} (${n++})${ext}`);
      }
      if (mode === 'copy') await fsp.copyFile(from, dest);
      else {
        try { await fsp.rename(from, dest); }
        catch (e) {
          if (e.code !== 'EXDEV') throw e;
          await fsp.copyFile(from, dest);
          await fsp.unlink(from);
        }
      }
      console.log(`[fs-transfer] ${mode} ${from} -> ${dest}`);
      return sendJson(res, 200, { ok: true, mode, from, dest });
    }
    if (pathname === '/api/uploads/init' && method === 'POST') {
      // 独立上传（无条件落中转目录）仅管理员；普通用户只能通过分享 R2 内部上传（分享创建时生成 uploadId）
      if (!isAdmin(session)) return sendError(res, 403, '普通用户不能直接上传，请通过分享（R2）发送文件');
      const body = await readJson(req);
      const name = String(body.name || '');
      const size = Number(body.size);
      if (!name || !Number.isSafeInteger(size) || size < 0) return sendError(res, 400, '文件信息无效');
      if (MAX_FILE_SIZE > 0 && size > MAX_FILE_SIZE) return sendError(res, 413, '文件超过单文件大小上限');
      const diskErr = await diskReserveError(session, size);
      if (diskErr) return sendError(res, 413, diskErr);
      const safe = safeName(name);
      const dir = body.relativePath ? safeRel(path.posix.dirname(safeRel(String(body.relativePath)))) : '';
      if (dir.split('/').some(seg => seg.startsWith('.'))) return sendError(res, 400, '路径无效');
      const rel = userRel(session, safeRel([dir, safe].filter(Boolean).join('/')));
      const id = crypto.randomUUID();
      const peer = peerView(peerFor(req));
      const record = { id, name: safe, rel, size, chunkSize: CHUNK_SIZE, created: Date.now(), peer, owner: session.username };
      uploads.set(id, record);
      saveUploads();
      await fsp.mkdir(path.join(TMP, id), { recursive: true });
      return sendJson(res, 200, { uploadId: id, chunkSize: CHUNK_SIZE, peer });
    }
    match = /^\/api\/uploads\/([A-Za-z0-9-]+)$/.exec(pathname);
    if (match && method === 'GET') {
      const record = uploads.get(match[1]);
      if (!record || !uploadAccessOk(record, session)) return sendError(res, 404, '上传任务不存在');
      const chunks = (await fsp.readdir(path.join(TMP, record.id)).catch(() => []))
        .filter(x => /^\d+\.part$/.test(x)).map(x => Number(x.split('.')[0])).sort((a, b) => a - b);
      return sendJson(res, 200, { uploadId: record.id, size: record.size, chunkSize: record.chunkSize, chunks, peer: record.peer });
    }
    match = /^\/api\/uploads\/([A-Za-z0-9-]+)\/(\d+)$/.exec(pathname);
    if (match && method === 'PUT') {
      const record = uploads.get(match[1]);
      if (!record || !uploadAccessOk(record, session)) return sendError(res, 404, '上传任务不存在');
      const index = Number(match[2]);
      const count = Math.max(1, Math.ceil(record.size / record.chunkSize));
      if (!Number.isSafeInteger(index) || index < 0 || index >= count) return sendError(res, 400, '分块编号无效');
      const expected = Math.min(record.chunkSize, record.size - index * record.chunkSize);
      const peer = peerFor(req);
      await fsp.mkdir(path.join(TMP, record.id), { recursive: true });
      const target = path.join(TMP, record.id, `${index}.part`);
      const out = fs.createWriteStream(target);
      let received = 0;
      let overflow = false;
      // 流式计数：超过 expected 立即断开删文件，不等写满磁盘
      await new Promise((resolve) => {
        req.on('data', chunk => {
          received += chunk.length;
          if (received > expected) {
            overflow = true;
            req.pause(); // 先停读、回 400，再断连接，避免响应被一起掐掉
            out.destroy();
            resolve();
            return;
          }
          if (!out.write(chunk)) { req.pause(); out.once('drain', () => req.resume()); }
        });
        req.on('end', () => out.end());
        req.on('error', () => { out.destroy(); resolve(); });
        out.on('error', () => resolve());
        out.on('finish', resolve);
        out.on('close', resolve);
      });
      if (overflow || received !== expected) {
        await fsp.rm(target, { force: true });
        res.on('finish', () => { try { req.destroy(); } catch {} });
        return sendError(res, 400, '分块大小不符');
      }
      peer.uploaded += received;
      return sendJson(res, 200, { ok: true });
    }
    match = /^\/api\/uploads\/([A-Za-z0-9-]+)\/complete$/.exec(pathname);
    if (match && method === 'POST') {
      const record = uploads.get(match[1]);
      if (!record || !uploadAccessOk(record, session)) return sendError(res, 404, '上传任务不存在');
      let share = null;
      if (record.shareToken) {
        share = shares.get(record.shareToken);
        if (!share) {
          uploads.delete(record.id);
          saveUploads();
          await fsp.rm(path.join(TMP, record.id), { recursive: true, force: true }).catch(() => {});
          return sendError(res, 404, '分享已取消');
        }
        refreshShare(share);
        if (share.state === 'expired' || share.state === 'retained') {
          uploads.delete(record.id);
          saveUploads();
          await fsp.rm(path.join(TMP, record.id), { recursive: true, force: true }).catch(() => {});
          return sendError(res, 410, '分享已关闭');
        }
      }
      // 合并峰值占用翻倍（分块+合并副本），合并前按实际大小复查整盘保留；不通过保留分块，清理后可重试
      const diskErr = await diskReserveError(session, record.size);
      if (diskErr) return sendError(res, 413, diskErr);
      try {
        const count = Math.ceil(record.size / record.chunkSize);
        const finalRel = uniquePath(record.rel);
        const final = absFor(finalRel);
        await fsp.mkdir(path.dirname(final), { recursive: true });
        // 先合并到临时文件，全部成功再 rename，失败不留半截文件
        const merging = `${final}.merging-${record.id}`;
        const handle = await fsp.open(merging, 'wx');
        try {
          for (let i = 0; i < count; i++) {
            const part = path.join(TMP, record.id, `${i}.part`);
            const data = await fsp.readFile(part);
            await handle.write(data, 0, data.length, i * record.chunkSize);
          }
          await handle.sync();
        } catch (error) {
          await handle.close().catch(() => {});
          await fsp.rm(merging, { force: true }).catch(() => {});
          throw error;
        }
        await handle.close();
        const mergedStat = await fsp.stat(merging);
        if (mergedStat.size !== record.size) {
          await fsp.rm(merging, { force: true }).catch(() => {});
          return sendError(res, 400, '合并大小与声明不符，已拒绝');
        }
        await fsp.rename(merging, final);
        uploads.delete(record.id);
        saveUploads();
        await fsp.rm(path.join(TMP, record.id), { recursive: true, force: true });
        if (share) {
          const entry = share.files.find(file => file.uploadId === record.id);
          if (entry) { entry.state = 'ready'; entry.path = finalRel; }
          if (share.files.every(file => file.state === 'ready')) {
            share.state = 'ready';
            share.readyAt = Date.now();
          } else if (share.state === 'requested') {
            share.state = 'transferring';
          }
          saveShares();
        }
        const displayRel = (!isAdmin(session) && finalRel.startsWith(`${session.username}/`))
          ? finalRel.slice(session.username.length + 1) : finalRel;
        return sendJson(res, 200, { ok: true, path: displayRel, peer: record.peer });
      } catch (error) {
        return sendError(res, 400, '合并失败，请重试');
      }
    }
    if (pathname === '/api/shares' && method === 'GET') {
      const now = Date.now();
      const list = [...shares.values()]
        .filter(share => share.owner && share.owner === session.username && share.state !== 'retained')
        .map(share => { refreshShare(share); return ownerShareView(share, originFor(req)); })
        .sort((a, b) => b.created - a.created);
      return sendJson(res, 200, { shares: list, quota: shareQuotaView(session) });
    }
    if (pathname === '/api/shares' && method === 'POST') {
      const body = await readJson(req);
      const items = Array.isArray(body.files) ? body.files : [];
      if (!items.length) return sendError(res, 400, '请选择文件');
      const token = crypto.randomBytes(12).toString('base64url');
      const ttl = Number(body.ttlSeconds) || 0;
      const password = String(body.password || '');
      // 通路代号：kind 'live' = D 类直连（D0 同网 / D1 STUN 打洞 / R1t TURN 中继，全不落盘）；
      // 'stream' = R1h 流式中继（不落盘）；'relay' = R2 落盘中继。见 README「通路术语」。
      const kind = ['live', 'stream'].includes(body.kind) ? body.kind : 'relay';
      const share = {
        version: 5, token, owner: session.username, ownerDeviceId: peer.id, kind,
        password: password ? (() => {
          const salt = crypto.randomBytes(16).toString('hex');
          return { salt, hash: hashPassword(password, salt) };
        })() : null,
        accessKey: crypto.randomBytes(18).toString('base64url'),
        // 不落盘的两类通路都依赖分享方在线，给一个兜底有效期
        expiresAt: ttl > 0 ? Date.now() + ttl * 1000 : (kind === 'relay' ? null : Date.now() + LIVE_TTL),
        state: kind === 'relay' ? 'pending' : kind, files: [], createdAt: Date.now(), requestedAt: null, readyAt: null, hits: 0
      };
      // 先全量校验并算配额，再同步落记录：校验期有 await（stat），
      // 若边建边查，并行请求可绕过配额；检查与 shares.set 之间不得有 await。
      const descriptors = [];
      let quotaRequested = 0;
      for (const [index, item] of items.entries()) {
        if (item && item.path) {
          if (kind === 'stream') return sendError(res, 400, '流式中继需从本机文件发起，不能引用服务端已有文件');
          const rel = userRel(session, safeRel(String(item.path)));
          const st = await fsp.stat(scopeGate(req, session, 'shared', String(item.path)).target);
          if (!st.isFile()) return sendError(res, 400, `${path.basename(rel)} 不是文件`);
          descriptors.push({ index, serverRel: rel, size: st.size });
          continue;
        }
        const name = safeName(item && item.name);
        const size = Number(item && item.size);
        if (!Number.isSafeInteger(size) || size < 0) return sendError(res, 400, '文件信息无效');
        if (MAX_FILE_SIZE > 0 && size > MAX_FILE_SIZE) return sendError(res, 413, '文件超过单文件大小上限');
        descriptors.push({ index, name, size, relativePath: safeRel((item && item.relativePath) || '') });
        if (kind === 'relay') quotaRequested += size;
      }
      if (!descriptors.length) return sendError(res, 400, '没有可用文件');
      if (kind === 'relay' && quotaRequested > 0 && !isAdmin(session)) {
        const used = shareQuotaUsed(session.username);
        if (used + quotaRequested > SHARE_QUOTA_BYTES) {
          return sendError(res, 413, `分享容量不足：已用 ${fmtBytesCn(used)} / 上限 ${fmtBytesCn(SHARE_QUOTA_BYTES)}，本次需 ${fmtBytesCn(quotaRequested)}。请先吊销旧分享，或改用不落盘的直传/流式分享。`);
        }
      }
      if (kind === 'relay' && quotaRequested > 0) {
        const diskErr = await diskReserveError(session, quotaRequested);
        if (diskErr) return sendError(res, 413, diskErr);
      }
      // 同步段：建分享+上传预留记录，pending 大小即刻计入配额，防并行绕过
      const uploadDirs = [];
      for (const d of descriptors) {
        if (d.serverRel) {
          share.files.push({
            index: d.index, name: path.basename(d.serverRel), size: d.size, relativePath: d.serverRel,
            path: d.serverRel, uploadId: null, state: kind === 'live' ? 'live' : 'ready', source: 'server'
          });
          continue;
        }
        if (kind === 'live' || kind === 'stream') {
          share.files.push({
            index: d.index, name: d.name, size: d.size, relativePath: d.relativePath,
            path: null, uploadId: null, state: kind, source: 'local'
          });
          continue;
        }
        const uploadId = crypto.randomUUID();
        const rel = path.posix.join('.shares', token, `${d.index}-${d.name}`);
        uploads.set(uploadId, {
          id: uploadId, name: d.name, rel, size: d.size, chunkSize: CHUNK_SIZE, created: Date.now(),
          peer: peerView(peer), shareToken: token, shareIndex: d.index, owner: session.username
        });
        uploadDirs.push(uploadId);
        share.files.push({
          index: d.index, name: d.name, size: d.size, relativePath: d.relativePath,
          path: null, uploadId, state: 'pending', source: 'local'
        });
      }
      if (kind === 'relay' && share.files.every(file => file.state === 'ready')) {
        share.state = 'ready';
        share.readyAt = Date.now();
      }
      shares.set(token, share);
      for (const uploadId of uploadDirs) await fsp.mkdir(path.join(TMP, uploadId), { recursive: true });
      await saveUploads();
      await saveShares();
      return sendJson(res, 200, ownerShareView(share, originFor(req)));
    }
    match = /^\/api\/shares\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (match && method === 'DELETE') {
      const share = shares.get(match[1]);
      if (!share || share.owner !== session.username) return sendError(res, 404, '分享不存在');
      await retainShare(share, 'revoked');
      return sendJson(res, 200, { ok: true, retained: true });
    }
    if (match && method === 'GET') {
      const share = shares.get(match[1]);
      if (!share) return sendError(res, 404, '分享不存在');
      refreshShare(share);
      if (share.state === 'expired' || share.state === 'retained') return sendError(res, 410, '分享已关闭');
      share.hits = (share.hits || 0) + 1;
      saveShares();
      return sendJson(res, 200, publicShareView(share, String(url.searchParams.get('key') || ''), peer.id));
    }
    match = /^\/api\/shares\/([A-Za-z0-9_-]+)\/unlock$/.exec(pathname);
    if (match && method === 'POST') {
      const share = shares.get(match[1]);
      if (!share) return sendError(res, 404, '分享不存在');
      refreshShare(share);
      if (share.state === 'expired' || share.state === 'retained') return sendError(res, 410, '分享已关闭');
      if (!share.password) return sendJson(res, 200, { ok: true, key: share.accessKey });
      const failKey = `${clientIp(req)}|${share.token}`;
      if (failLocked(shareUnlockFails, failKey)) return sendError(res, 429, '密码错误次数过多，请 5 分钟后再试');
      const body = await readJson(req);
      const password = String(body.password || '');
      if (!safeEqual(hashPassword(password, share.password.salt), share.password.hash)) {
        noteFail(shareUnlockFails, failKey);
        return sendError(res, 401, '密码不正确');
      }
      clearFails(shareUnlockFails, failKey);
      // 为该接收设备签发独立访问 key + 签名 deviceId，踢除/拉黑可单独失效
      const deviceId = peer.trusted ? peer.id : mintDeviceId();
      const key = crypto.randomBytes(18).toString('base64url');
      shareGrants.set(`${share.token}:${deviceId}`, key);
      return sendJson(res, 200, { ok: true, key, deviceId });
    }
    match = /^\/api\/shares\/([A-Za-z0-9_-]+)\/request$/.exec(pathname);
    if (match && method === 'POST') {
      const share = shares.get(match[1]);
      if (!share) return sendError(res, 404, '分享不存在');
      refreshShare(share);
      if (share.state === 'expired' || share.state === 'retained') return sendError(res, 410, '分享已关闭');
      const body = await readJson(req);
      const key = String(body.key || url.searchParams.get('key') || '');
      const isOwner = session && session.username === share.owner;
      if (!shareKeyOk(share, key, peer.id) && !isOwner) return sendError(res, 401, '需要访问密码');
      if (share.state === 'pending') {
        share.state = 'requested';
        share.requestedAt = Date.now();
        saveShares();
      }
      return sendJson(res, 200, publicShareView(share, key, peer.id));
    }
    match = /^\/api\/shares\/([A-Za-z0-9_-]+)\/status$/.exec(pathname);
    if (match && method === 'GET') {
      const share = shares.get(match[1]);
      if (!share) return sendError(res, 404, '分享不存在');
      refreshShare(share);
      if (share.state === 'expired' || share.state === 'retained') return sendError(res, 410, '分享已关闭');
      const key = String(url.searchParams.get('key') || '');
      if (!shareKeyOk(share, key, peer.id)) return sendError(res, 401, '需要访问密码');
      return sendJson(res, 200, publicShareView(share, key, peer.id));
    }
    match = /^\/api\/shares\/([A-Za-z0-9_-]+)\/download$/.exec(pathname);
    if (match && method === 'GET') {
      const share = shares.get(match[1]);
      if (!share) return sendError(res, 404, '分享不存在');
      refreshShare(share);
      if (share.state === 'expired' || share.state === 'retained') return sendError(res, 410, '分享已关闭');
      if (share.kind === 'live') return sendError(res, 409, '这是临时直传分享，文件不经过服务器，请用直连下载');
      if (share.kind === 'stream') return sendError(res, 409, '这是流式中继分享，请用接收按钮触发实时管道传输');
      const key = String(url.searchParams.get('key') || '');
      if (!shareKeyOk(share, key, peer.id)) return sendError(res, 401, '需要访问密码');
      const index = Number(url.searchParams.get('index'));
      const file = Number.isInteger(index) ? share.files[index] : null;
      if (!file) return sendError(res, 404, '文件不存在');
      if (file.state !== 'ready' || !file.path) return sendError(res, 409, '文件尚未就绪');
      const full = absFor(file.path);
      const st = await fsp.stat(full);
      return serveRange(req, res, full, st.size);
    }

    /* ---------- R1h 流式中继：接收方挂起等待，分享方上传后直接管道转发 ---------- */
    match = /^\/api\/shares\/([A-Za-z0-9_-]+)\/stream\/(\d+)$/.exec(pathname);
    if (match && method === 'GET') {
      const share = streamShare(match[1]);
      if (!share) return sendError(res, 404, '流式分享不存在或已结束');
      const key = String(url.searchParams.get('key') || '');
      if (!shareKeyOk(share, key, peer.id)) return sendError(res, 401, '需要访问密码');
      const index = Number(match[2]);
      const file = share.files[index];
      if (!file) return sendError(res, 404, '文件不存在');
      const sk = streamKey(share.token, index);
      if (streamWaiters.has(sk)) return sendError(res, 409, '已有接收方在等待这份文件');
      // 挂起连接，暂时不写响应头；分享方上传到达时才写头并转发
      const waiter = { res, at: Date.now(), file, timer: null };
      waiter.timer = setTimeout(() => {
        if (streamWaiters.get(sk) !== waiter) return;
        streamWaiters.delete(sk);
        if (!res.headersSent) sendError(res, 408, '分享方未开始发送，请确认对方页面已打开');
        else { try { res.destroy(); } catch {} }
      }, STREAM_WAIT_MS);
      streamWaiters.set(sk, waiter);
      res.on('close', () => {
        if (streamWaiters.get(sk) !== waiter) return;
        clearTimeout(waiter.timer);
        streamWaiters.delete(sk);
      });
      return;
    }
    if (match && method === 'POST') {
      const share = shares.get(match[1]);
      if (!share || share.kind !== 'stream') return sendError(res, 404, '流式分享不存在');
      if (!session || session.username !== share.owner) return sendError(res, 403, '只有分享方可以发送流');
      refreshShare(share);
      if (share.state === 'expired' || share.state === 'retained') return sendError(res, 410, '分享已关闭');
      const index = Number(match[2]);
      const file = share.files[index];
      if (!file) return sendError(res, 404, '文件不存在');
      const sk = streamKey(share.token, index);
      const waiter = streamWaiters.get(sk);
      if (!waiter) return sendJson(res, 409, { ok: false, error: '接收方尚未就绪' });
      clearTimeout(waiter.timer);
      streamWaiters.delete(sk);
      let sent = 0;
      waiter.res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': file.size,
        'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'x-content-type-options': 'nosniff',
        'content-security-policy': 'sandbox',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no'
      });
      const closed = new Promise(resolve => {
        waiter.res.on('close', resolve);
        waiter.res.on('finish', resolve);
      });
      req.on('data', chunk => {
        sent += chunk.length;
        // 超出声明大小说明客户端状态不对，立刻断掉两端，避免脏数据被当成完整文件
        if (sent > file.size) { try { req.destroy(); waiter.res.destroy(); } catch {} }
      });
      req.on('error', () => { try { waiter.res.destroy(); } catch {} });
      // 接收方中途断开时，把上传方也掐掉，避免它继续白传
      waiter.res.on('close', () => { if (!req.complete) { try { req.destroy(); } catch {} } });
      req.pipe(waiter.res, { end: false });
      req.on('end', () => {
        // 字节数必须和元数据一致，否则让客户端看到失败，而不是一个被截断的"成功"文件
        if (sent === file.size) waiter.res.end();
        else { try { waiter.res.destroy(); } catch {} }
      });
      await closed;
      share.hits = (share.hits || 0) + 1;
      share.lastStreamedAt = Date.now();
      saveShares();
      if (res.writableEnded || res.destroyed) return;
      return sendJson(res, 200, { ok: sent === file.size, bytes: sent, complete: sent === file.size });
    }
    match = /^\/api\/shares\/([A-Za-z0-9_-]+)\/stream-state$/.exec(pathname);
    if (match && method === 'GET') {
      const share = shares.get(match[1]);
      if (!share || share.kind !== 'stream') return sendError(res, 404, '流式分享不存在');
      if (!session || session.username !== share.owner) return sendError(res, 403, '只有分享方可以查询流状态');
      refreshShare(share);
      if (share.state === 'expired' || share.state === 'retained') return sendError(res, 410, '分享已关闭');
      return sendJson(res, 200, {
        token: share.token, kind: share.kind, state: share.state, expiresAt: share.expiresAt,
        pending: streamPendingList(share),
        files: share.files.map(file => ({ index: file.index, name: file.name, size: file.size, state: file.state }))
      });
    }

    match = /^\/s\/([A-Za-z0-9_-]+)$/.exec(pathname);
    if (match && method === 'GET') return serveStatic(req, res, url, 'share.html');

    if (method === 'GET' || method === 'HEAD') {
      const file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      if (!file.includes('..')) return serveStatic(req, res, url, file);
    }
    return sendError(res, 404, '接口不存在');
  } catch (error) {
    if (res.headersSent) { try { res.destroy(); } catch {} return; }
    const rawMessage = String(error.message || '请求失败');
    const safeMessage = rawMessage.replaceAll(ROOT, '[storage]').replaceAll(DATA_DIR, '[data]').replaceAll(APP_DIR, '[app]');
    return sendError(res, error.status || (/ENOENT/.test(String(error.code)) ? 404 : 400), safeMessage);
  }
});

loadState().then(async () => {
  // 启动时先跑一次留存扫描：过期的转留存、留存到期的永久删除
  try { await sweepRetention(); } catch (e) { console.error('留存扫描失败:', e.message); }
  // 之后每分钟扫一次
  setInterval(() => {
    sweepRetention().catch(e => console.error('留存扫描失败:', e.message));
    sweepMemory();
  }, 60 * 1000).unref();
  server.listen(PORT, HOST, () => {
    console.log(`LAN file transfer listening on http://${HOST}:${PORT}`);
    console.log(`Storage: ${ROOT}`);
    console.log(`Allow public: ${ALLOW_PUBLIC}`);
    console.log(`Mode: ${settings.mode} | Store: ${store.DRIVER} | Mail: ${settings.mail.enabled ? settings.mail.provider : 'off'}`);
    console.log(`Admin: ${ADMIN_USERNAME} (${ADMIN_PASSWORD ? 'password from ADMIN_PASSWORD' : (ADMIN_TOKEN ? 'token available' : 'set password on first login')})`);
    console.log(`Retention: ${settings.retainDays} days`);
    console.log(`P2P ICE: STUN ${stunUrls().length ? `on (${stunUrls().length} url)` : 'off (D0 only)'} | TURN ${turnUrls().length ? `on (${turnUrls().length} url, concurrent ${turnLimits().concurrent})` : 'off'}`);
  });
}).catch(error => {
  console.error('启动失败:', error);
  process.exit(1);
});

/* ---------- 优雅退出：flush 落盘队列再关服务 ---------- */
// 落盘是异步串行队列，直接退进程会丢掉最后几笔写入（典型场景：刚点完"保存 STUN"就重启）。
// 注意 Windows 上 SIGTERM 会被直接 TerminateProcess，拦截不到；Linux 服务器部署时有效。
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, flushing store before exit...`);
  const done = () => process.exit(0);
  Promise.resolve()
    .then(() => store.flush())
    .catch(error => console.error('flush 失败:', error.message))
    .then(() => {
      try { server.close(done); } catch { done(); }
      setTimeout(done, 3000).unref();
    });
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
