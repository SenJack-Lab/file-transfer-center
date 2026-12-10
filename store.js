'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

const DRIVER = String(process.env.STORE_DRIVER || 'file').toLowerCase();
const STORE_URL = String(process.env.STORE_URL || '').replace(/\/+$/, '');
const STORE_TOKEN = String(process.env.STORE_TOKEN || '');
const COLLECTIONS = ['users', 'sessions', 'shares', 'uploads', 'blacklist', 'settings'];

let DATA_DIR = '';
let queue = Promise.resolve();

function setDataDir(dir) { DATA_DIR = dir; }

function localPath(name) { return path.join(DATA_DIR, `${name}.json`); }

async function load(name) {
  if (DRIVER === 'http') {
    if (!STORE_URL) throw new Error('外部存储已启用但未设置 STORE_URL');
    const res = await fetch(`${STORE_URL}/${encodeURIComponent(name)}`, {
      headers: STORE_TOKEN ? { authorization: `Bearer ${STORE_TOKEN}` } : {}
    });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`外部存储读取失败：${res.status}`);
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  }
  let raw;
  try {
    raw = await fsp.readFile(localPath(name), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return name === 'settings' ? {} : [];
    throw error;
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    // 数据文件损坏：先改名备份保留现场，再返回空，绝不静默清零后覆盖原文件
    const backup = `${localPath(name)}.corrupt-${Date.now()}`;
    await fsp.rename(localPath(name), backup).catch(() => {});
    console.error(`[store] ⚠️ 数据文件 ${name}.json 解析失败（${error.message}），已备份为 ${backup}，将以空数据启动，请人工检查！`);
    return name === 'settings' ? {} : [];
  }
}

async function writeLocal(name, value) {
  const file = localPath(name);
  const tmp = `${file}.tmp`;
  const handle = await fsp.open(tmp, 'w', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync(); // fsync 后再 rename，防掉电丢数据
  } finally { await handle.close(); }
  await fsp.rename(tmp, file);
  await fsp.chmod(file, 0o600).catch(() => {}); // 含密钥/令牌哈希，限制权限
}

async function writeHttp(name, value) {
  if (!STORE_URL) throw new Error('外部存储已启用但未设置 STORE_URL');
  const res = await fetch(`${STORE_URL}/${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      ...(STORE_TOKEN ? { authorization: `Bearer ${STORE_TOKEN}` } : {})
    },
    body: JSON.stringify(value)
  });
  if (!res.ok) throw new Error(`外部存储写入失败：${res.status}`);
}

function persist(name, value) {
  queue = queue.then(() => (DRIVER === 'http' ? writeHttp(name, value) : writeLocal(name, value)))
    .catch(error => console.error(`[store] 保存 ${name} 失败: ${error.message}`));
  return queue;
}

async function init() {
  if (!DATA_DIR) throw new Error('存储未初始化 DATA_DIR');
  if (DRIVER === 'file') await fsp.mkdir(DATA_DIR, { recursive: true });
  if (!['file', 'http'].includes(DRIVER)) throw new Error(`未知存储驱动：${DRIVER}`);
  const result = {};
  for (const name of COLLECTIONS) result[name] = await load(name);
  return result;
}

// 等待所有排队的落盘完成（优雅退出时用）
function flush() { return queue; }

module.exports = { init, load, persist, flush, setDataDir, DRIVER };
