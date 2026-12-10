'use strict';
/* 文件搜索模块：SQLite 增量索引 + 查询缓存 + 二次鉴权。100% 只读目标文件。
 * 设计原则（2026-12-09 纠偏）：
 * - 权限与范围分离：范围（深扫）决定扫哪些目录，权限（敏感开关+二次鉴权）决定能返回什么内容。
 * - 名字/路径搜索在管理员主鉴权内永远放行，敏感文件照常显示并标记，内容摘要按权限 withheld。
 * - 敏感摘录永不落索引库；鉴权通过后内容匹配时临时读取。
 * - 深扫依赖目录仅建路径/文件名索引，不灌文本摘录；内容模式不匹配依赖目录内部。
 * - 按需加载：同步不载入旧摘录、分批写入并让出事件循环；查询走 SQL 分页，
 *   excerpt 仅在内容匹配或当前页 snippet 时按需处理，严禁全量载入内存。 */
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const CACHE_DIR = process.env.FILE_SEARCH_CACHE_DIR || '/home/hatch/.cache/file_search';
const DB_PATH = path.join(CACHE_DIR, 'search_index.sqlite3');
const REAUTH_PATH = path.join(CACHE_DIR, 'reauth.key');
const HEAVY_DIRS = new Set(['.git', 'node_modules', '__pycache__', '.venv', 'venv', '.cache']);
const VIRTUAL_DIRS = new Set(['/proc', '/sys', '/dev', '/run']);
const EXCERPT_MAX = 131072;
const BATCH = 500;               // 同步分批写入条数
const BATCH_BYTES = 8 * 1024 * 1024; // 或摘录累计字节上限，先到先刷
const yieldLoop = () => new Promise(r => setImmediate(r));

let db = null;
function getDb() {
  if (db) return db;
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  db = new DatabaseSync(DB_PATH);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
  // 旧库无 heavy 列则整表重建（索引可再生，不迁移数据）
  const cols = db.prepare("PRAGMA table_info(files)").all().map(r => r.name);
  if (cols.length && !cols.includes('heavy')) db.exec('DROP TABLE IF EXISTS files');
  db.exec(`CREATE TABLE IF NOT EXISTS files(
    path TEXT PRIMARY KEY, root TEXT, name TEXT, size INTEGER, mtime INTEGER,
    is_hidden INTEGER, excerpt TEXT, sensitive INTEGER DEFAULT 0,
    heavy INTEGER DEFAULT 0, has_excerpt INTEGER DEFAULT 0, is_dir INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
  // 目录索引迁移：旧库加 is_dir 列，不丢数据，下次同步补齐目录记录
  const cols2 = db.prepare("PRAGMA table_info(files)").all().map(r => r.name);
  if (!cols2.includes('is_dir')) db.exec('ALTER TABLE files ADD COLUMN is_dir INTEGER DEFAULT 0');
  db.exec(`DROP INDEX IF EXISTS idx_files_cover;
    CREATE INDEX IF NOT EXISTS idx_files_cover2
      ON files(root, heavy, is_hidden, is_dir, path, name, size, mtime, sensitive, has_excerpt);`);
  return db;
}
function metaGet(k) { const r = getDb().prepare('SELECT v FROM meta WHERE k=?').get(k); return r ? r.v : null; }
function metaSet(k, v) { getDb().prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v)); }
function indexVersion(root) { return Number(metaGet('index_version:' + root) || 0); }
function lastSyncAt(root, includeHeavyDirs) {
  if (includeHeavyDirs === undefined) return Number(metaGet('last_sync:' + root) || 0);
  return Number(metaGet('last_sync:' + root + ':' + (includeHeavyDirs ? 1 : 0)) || 0);
}

function isSensitive(p) {
  const segs = p.split(path.sep);
  if (segs.includes('.ssh')) return true;
  const name = path.basename(p).toLowerCase();
  return name.startsWith('.env') || name.includes('secret') || name.includes('credential')
    || name.endsWith('.pem') || name.endsWith('.key')
    || name.startsWith('id_rsa') || name.startsWith('id_ed25519');
}
function isHiddenPath(p) {
  return p.split(path.sep).some(s => s.startsWith('.') && s.length > 1) ? 1 : 0;
}
async function readExcerpt(p, size) {
  if (!size) return '';
  let fh;
  try {
    fh = await fsp.open(p, 'r');
    const head = Buffer.alloc(Math.min(4096, size));
    await fh.read(head, 0, head.length, 0);
    if (head.includes(0)) return '';
    const buf = Buffer.alloc(Math.min(EXCERPT_MAX, size));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch { return ''; }
  finally { if (fh) await fh.close().catch(() => {}); }
}

const queryCache = new Map();
const QUERY_CACHE_MAX = 50;
let syncing = null;
let syncingKey = null;

async function syncIndex(root, opts = {}) {
  const includeHeavyDirs = !!opts.includeHeavyDirs;
  const key = root + ':' + (includeHeavyDirs ? 1 : 0);
  if (syncing) {
    if (syncingKey === key) return syncing;
    await syncing.catch(() => {}); // 不同范围的同步排队，避免深扫请求被非深扫结果冒充
    return syncIndex(root, opts);
  }
  syncingKey = key;
  syncing = (async () => {
    const t0 = Date.now();
    const d = getDb();
    // 仅载入元数据判断增量，严禁载入旧 excerpt
    const existing = new Map();
    for (const r of d.prepare(
      'SELECT path,size,mtime,sensitive,heavy,has_excerpt,is_dir FROM files WHERE root=?').all(root))
      existing.set(r.path, r);
    const seen = new Set();
    let pending = [], pendingBytes = 0;
    let scanned = 0, added = 0, updated = 0, unchanged = 0;
    const upStmt = d.prepare(`INSERT INTO files(path,root,name,size,mtime,is_hidden,excerpt,sensitive,heavy,has_excerpt,is_dir)
      VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET root=excluded.root,name=excluded.name,
      size=excluded.size,mtime=excluded.mtime,is_hidden=excluded.is_hidden,excerpt=excluded.excerpt,
      sensitive=excluded.sensitive,heavy=excluded.heavy,has_excerpt=excluded.has_excerpt,is_dir=excluded.is_dir`);
    async function flush() {
      if (!pending.length) return;
      const batch = pending; pending = []; pendingBytes = 0;
      d.exec('BEGIN');
      try { for (const u of batch) upStmt.run(...u); d.exec('COMMIT'); }
      catch (e) { d.exec('ROLLBACK'); throw e; }
      await yieldLoop();
    }
    async function consider(p, name, st, heavyFlag, forceSensitive, isDir) {
      scanned++;
      seen.add(p);
      const mtime = Math.round(st.mtimeMs);
      const size = isDir ? 0 : st.size;
      const sensitive = forceSensitive !== undefined ? forceSensitive : (isSensitive(p) ? 1 : 0);
      const old = existing.get(p);
      // 摘录只给非敏感、非依赖目录文件；目录与敏感摘录永不落库
      const wantExcerpt = !isDir && !sensitive && !heavyFlag && st.size > 0;
      if (old && old.size === size && old.mtime === mtime
        && old.sensitive === sensitive && old.heavy === heavyFlag && old.is_dir === (isDir ? 1 : 0)
        && (!wantExcerpt || old.has_excerpt)) {
        unchanged++;
      } else {
        const excerpt = wantExcerpt ? await readExcerpt(p, st.size) : '';
        pending.push([p, root, name, size, mtime, isHiddenPath(p),
          excerpt, sensitive, heavyFlag, wantExcerpt ? 1 : 0, isDir ? 1 : 0]);
        pendingBytes += excerpt.length;
        if (old) updated++; else added++;
        if (pending.length >= BATCH || pendingBytes >= BATCH_BYTES) await flush();
      }
      if (scanned % 200 === 0) await yieldLoop();
    }
    async function walk(dir, inHeavy) {
      let items;
      try { items = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of items) {
        const p = path.join(dir, e.name);
        if (e.isSymbolicLink()) continue;
        if (p === CACHE_DIR || p.startsWith(CACHE_DIR + path.sep)) continue; // 索引目录自身不索引
        if (e.isDirectory()) {
          if (VIRTUAL_DIRS.has(p)) continue;
          const heavyDir = HEAVY_DIRS.has(e.name);
          // 目录本身建索引（is_dir=1 可分辨）；依赖目录本身 heavy=0，非深扫也能搜到目录，
          // 但非深扫不进其内部，内部条目 heavy=1 仅深扫可见
          let st;
          try { st = await fsp.stat(p); } catch { continue; }
          await consider(p, e.name, st, inHeavy ? 1 : 0, undefined, true);
          if (heavyDir && !inHeavy && !includeHeavyDirs) continue; // 非深扫不进依赖子树
          await walk(p, inHeavy || heavyDir);
          continue;
        }
        if (!e.isFile()) continue;
        let st;
        try { st = await fsp.stat(p); } catch { continue; }
        await consider(p, e.name, st, inHeavy ? 1 : 0, undefined, false);
      }
    }
    await walk(root, false);
    // reauth.key 例外：名字/路径可搜（heavy=0），内容仍受二次鉴权管；只取元数据，不读内容
    if (REAUTH_PATH === root || REAUTH_PATH.startsWith(root + path.sep)) {
      try {
        const st = await fsp.stat(REAUTH_PATH);
        if (st.isFile()) await consider(REAUTH_PATH, path.basename(REAUTH_PATH), st, 0, 1, false);
      } catch { /* 口令文件不存在则跳过 */ }
    }
    await flush();
    // 删除失效记录，分批并让出事件循环；非深扫保留已有依赖目录索引，避免开关来回翻时反复重扫
    let deleted = 0;
    const delStmt = d.prepare('DELETE FROM files WHERE path=?');
    let delBatch = [];
    async function flushDeletes() {
      if (!delBatch.length) return;
      const batch = delBatch; delBatch = [];
      d.exec('BEGIN');
      try { for (const p of batch) delStmt.run(p); d.exec('COMMIT'); }
      catch (e) { d.exec('ROLLBACK'); throw e; }
      await yieldLoop();
    }
    for (const [p, old] of existing) {
      if (seen.has(p)) continue;
      if (!includeHeavyDirs && old.heavy) continue;
      delBatch.push(p); deleted++;
      if (delBatch.length >= BATCH) await flushDeletes();
    }
    await flushDeletes();
    metaSet('index_version:' + root, indexVersion(root) + 1);
    metaSet('last_sync:' + root, Date.now());
    metaSet('last_sync:' + root + ':' + (includeHeavyDirs ? 1 : 0), Date.now());
    queryCache.clear();
    return { scanned, added, updated, unchanged, deleted, sync_ms: Date.now() - t0 };
  })();
  try { return await syncing; } finally { syncing = null; syncingKey = null; }
}

function globToRe(q, caseSensitive) {
  const esc = q.split('').map(c => c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('');
  return new RegExp('^' + esc + '$', caseSensitive ? '' : 'i');
}
function snippetOf(text, q, caseSensitive) {
  const hay = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? q : q.toLowerCase();
  const i = hay.indexOf(needle);
  if (i < 0) return '';
  return text.slice(Math.max(0, i - 50), i + q.length + 50).replace(/\s+/g, ' ');
}
function cleanSnippet(s) { return (s || '').replace(/\s+/g, ' '); }

// 范围过滤：隐藏/依赖目录是范围问题；敏感不在此过滤（权限只管内容）
function scopeWhere(includeHidden, includeHeavyDirs) {
  let sql = 'root=?';
  if (!includeHidden) sql += ' AND is_hidden=0';
  if (!includeHeavyDirs) sql += ' AND heavy=0';
  return sql;
}
function fetchMetaPage(paths) {
  if (!paths.length) return new Map();
  const ph = paths.map(() => '?').join(',');
  const rows = getDb().prepare(
    `SELECT path,name,size,mtime,is_hidden,sensitive,heavy,is_dir FROM files WHERE path IN (${ph})`).all(...paths);
  return new Map(rows.map(r => [r.path, r]));
}
function toItem(meta, matchedBy, snippet) {
  return { name: meta.name, path: meta.path, size: meta.size, mtime: meta.mtime,
    is_hidden: meta.is_hidden, sensitive: meta.sensitive, heavy: meta.heavy, is_dir: meta.is_dir,
    matched_by: matchedBy, snippet: cleanSnippet(snippet) };
}

// 内容命中：非敏感摘录走 SQL instr 分块扫描（只回命中路径+snippet 窗口）；
// 敏感文件仅在鉴权通过后临时读取匹配，摘录不落库。依赖目录内容永不匹配。
async function contentMatches(root, q, caseSensitive, includeHidden, includeSensitive) {
  const d = getDb();
  const found = new Map(); // path -> snippet
  const posExpr = caseSensitive ? 'instr(excerpt,?)' : 'instr(lower(excerpt),lower(?))';
  const maxRow = d.prepare('SELECT COALESCE(MAX(rowid),0) AS m FROM files WHERE root=?').get(root).m;
  const CHUNK = 2000;
  for (let lo = 0; lo < maxRow; lo += CHUNK) {
    const rows = d.prepare(
      `SELECT path, substr(excerpt, CASE WHEN ${posExpr} > 50 THEN ${posExpr} - 50 ELSE 1 END, length(?) + 100) AS snippet
       FROM files WHERE root=? AND is_dir=0 AND sensitive=0 AND heavy=0 AND has_excerpt=1
         AND rowid>? AND rowid<=?${includeHidden ? '' : ' AND is_hidden=0'} AND ${posExpr} > 0`)
      .all(q, q, q, root, lo, lo + CHUNK, q);
    for (const r of rows) found.set(r.path, r.snippet);
    await yieldLoop();
  }
  if (includeSensitive) {
    const cands = d.prepare(
      `SELECT path,size FROM files WHERE root=? AND is_dir=0 AND sensitive=1 AND heavy=0${includeHidden ? '' : ' AND is_hidden=0'}`)
      .all(root);
    let i = 0;
    for (const c of cands) {
      const text = await readExcerpt(c.path, c.size);
      const sn = text ? snippetOf(text, q, caseSensitive) : '';
      if (sn) found.set(c.path, sn);
      if (++i % 20 === 0) await yieldLoop();
    }
  }
  return found;
}

async function search(opts) {
  const { root, q, mode = 'all', caseSensitive = false, includeHidden = true,
    includeHeavyDirs = false, includeSensitive = false, limit = 500, offset = 0 } = opts;
  const key = crypto.createHash('sha256').update(JSON.stringify(
    [root, q, mode, caseSensitive, includeHidden, includeHeavyDirs, includeSensitive,
     limit, offset, indexVersion(root)])).digest('hex');
  const hit = queryCache.get(key);
  if (hit && Date.now() - hit.at < 60000) return { ...hit.data, from_cache: true };
  let re = null;
  if (mode === 'regex') {
    try { re = new RegExp(q, caseSensitive ? '' : 'i'); }
    catch (e) { const err = new Error('正则表达式无效：' + e.message); err.code = 'BAD_REGEX'; throw err; }
  }
  const d = getDb();
  const scope = scopeWhere(includeHidden, includeHeavyDirs);
  let items = [], total = 0;

  if (mode === 'substring') {
    // 纯名字/路径：SQL 计数 + LIMIT/OFFSET 分页，覆盖索引不读摘录页
    const cond = caseSensitive
      ? '(instr(name,?)>0 OR instr(path,?)>0)'
      : '(instr(lower(name),lower(?))>0 OR instr(lower(path),lower(?))>0)';
    total = d.prepare(`SELECT COUNT(*) AS c FROM files WHERE ${scope} AND ${cond}`).get(root, q, q).c;
    const rows = d.prepare(
      `SELECT path,name,size,mtime,is_hidden,sensitive,heavy,is_dir FROM files
       WHERE ${scope} AND ${cond} ORDER BY is_dir DESC, path LIMIT ? OFFSET ?`).all(root, q, q, limit, offset);
    items = rows.map(r => toItem(r, 'name', ''));
  } else if (mode === 'glob' || mode === 'regex') {
    // 只扫名字/路径列，收集命中路径后按页取元数据
    const globRe = mode === 'glob' ? globToRe(q, caseSensitive) : null;
    const matched = [];
    let n = 0;
    for (const r of d.prepare(
      `SELECT path,name FROM files WHERE ${scope} ORDER BY is_dir DESC, path`).iterate(root)) {
      const ok = globRe ? globRe.test(r.name) : (re.test(r.name) || re.test(r.path));
      if (ok) matched.push(r.path);
      if (++n % 2000 === 0) await yieldLoop();
    }
    total = matched.length;
    const page = matched.slice(offset, offset + limit);
    const meta = fetchMetaPage(page);
    items = page.filter(p => meta.has(p)).map(p => toItem(meta.get(p), 'name', ''));
  } else if (mode === 'content') {
    const found = await contentMatches(root, q, caseSensitive, includeHidden, includeSensitive);
    const paths = [...found.keys()].sort();
    total = paths.length;
    const page = paths.slice(offset, offset + limit);
    const meta = fetchMetaPage(page);
    items = page.filter(p => meta.has(p)).map(p => toItem(meta.get(p), 'content', found.get(p)));
  } else { // all：名字命中优先，内容命中补充
    const cond = caseSensitive
      ? '(instr(name,?)>0 OR instr(path,?)>0)'
      : '(instr(lower(name),lower(?))>0 OR instr(lower(path),lower(?))>0)';
    const namePaths = [];
    let n = 0;
    for (const r of d.prepare(
      `SELECT path FROM files WHERE ${scope} AND ${cond} ORDER BY is_dir DESC, path`).iterate(root, q, q)) {
      namePaths.push(r.path);
      if (++n % 2000 === 0) await yieldLoop();
    }
    const nameSet = new Set(namePaths);
    const found = await contentMatches(root, q, caseSensitive, includeHidden, includeSensitive);
    const contentPaths = [...found.keys()].filter(p => !nameSet.has(p)).sort();
    const ordered = [
      ...namePaths.map(p => ({ p, by: 'name', sn: found.get(p) || '' })),
      ...contentPaths.map(p => ({ p, by: 'content', sn: found.get(p) })),
    ];
    total = ordered.length;
    const page = ordered.slice(offset, offset + limit);
    const meta = fetchMetaPage(page.map(x => x.p));
    items = page.filter(x => meta.has(x.p)).map(x => toItem(meta.get(x.p), x.by, x.sn));
  }

  const data = { items, total_matched: total, from_cache: false };
  if (queryCache.size >= QUERY_CACHE_MAX) queryCache.delete(queryCache.keys().next().value);
  queryCache.set(key, { at: Date.now(), data });
  return data;
}

function ensureReauthKey() {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  if (!fs.existsSync(REAUTH_PATH)) {
    fs.writeFileSync(REAUTH_PATH, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  }
  try { fs.chmodSync(REAUTH_PATH, 0o600); } catch {}
  return fs.readFileSync(REAUTH_PATH, 'utf8').trim();
}
function verifyReauth(pw) {
  if (!pw) return false;
  const expected = crypto.createHash('sha256').update(ensureReauthKey()).digest();
  const actual = crypto.createHash('sha256').update(String(pw)).digest();
  return crypto.timingSafeEqual(expected, actual);
}

module.exports = { syncIndex, search, verifyReauth, lastSyncAt, CACHE_DIR, DB_PATH };
