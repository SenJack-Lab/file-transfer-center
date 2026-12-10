'use strict';

const $ = id => document.getElementById(id);

function uuid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
function getDeviceId() {
  try {
    const saved = localStorage.getItem('lanDeviceId');
    if (saved) return saved;
    const id = uuid();
    localStorage.setItem('lanDeviceId', id);
    return id;
  } catch { return `web-${Date.now()}`; }
}
let DEVICE_ID = getDeviceId();
function adoptDeviceId(id) {
  if (!id || id === DEVICE_ID) return;
  DEVICE_ID = id;
  try {
    localStorage.setItem('lanDeviceId', id);
    document.cookie = `lan_device=${encodeURIComponent(id)};path=/;max-age=31536000;samesite=lax`;
  } catch {}
}
try {
  document.cookie = `lan_device=${encodeURIComponent(DEVICE_ID)};path=/;max-age=31536000;samesite=lax`;
} catch {}

const state = {
  source: 'server', local: [], server: [], selected: new Set(), queue: [],
  qfilter: 'all', config: null, net: null, self: null, activity: [], shares: [],
  localDirectory: null, localPicker: null, adminToken: sessionStorage.getItem('adminToken') || '',
  downloadDir: null, search: '', type: 'all', sort: 'new', busy: false,
  sessionToken: '', username: localStorage.getItem('username') || '',
  shareFiles: new Map(), shareActive: new Set(), shareMissing: new Set(),
  shareRetryAt: new Map(), shareStopped: new Set(), sharePasswords: {},
  shareHandles: new Map(), shareNeedsPermission: new Set(),
  liveSources: new Map(), liveFiles: new Map(), liveSessions: new Map(),
  streamSessions: new Map(),
  focusShareToken: '', shareQuota: null
};
let localSeq = 0;
let toastTimer = 0;

function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}
function fmt(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}
function dateFmt(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function esc(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function encode64(value) {
  const bytes = new TextEncoder().encode(String(value || ''));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function downloadUrl(path) { return `/api/download?path64=${encode64(path)}`; } // 鉴权走 HttpOnly Cookie，不进 URL

async function api(url, options = {}) {
  const headers = { 'x-device-id': DEVICE_ID, ...(options.headers || {}) };
  if (state.adminToken) headers['x-admin-token'] = state.adminToken;
  if (state.sessionToken) headers['x-session-token'] = state.sessionToken;
  const response = await fetch(url, { ...options, headers });
  let data = {};
  try { data = await response.json(); } catch {}
  if (response.status === 401 && !/\/api\/auth\//.test(url)) handleSessionExpired();
  if (!response.ok) { const error = new Error(data.error || `请求失败 ${response.status}`); error.status = response.status; error.needReauth = !!data.need_reauth; throw error; }
  return data;
}

function isImage(file) {
  return file.type ? file.type.startsWith('image/') : /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name || file.ext || '');
}
function isVideo(file) {
  return file.type ? file.type.startsWith('video/') : /\.(mp4|mov|webm|mkv)$/i.test(file.name || file.ext || '');
}
function isAudio(file) {
  return file.type ? file.type.startsWith('audio/') : /\.(mp3|wav|m4a|flac|ogg|aac)$/i.test(file.name || file.ext || '');
}
function isText(file) {
  return /\.(txt|md|csv|json|log|xml|ya?ml|ini)$/i.test(file.name || file.ext || '');
}
function isHtml(file) {
  return /\.html?$/i.test(file.name || file.ext || '');
}
function isPdf(file) {
  return /\.pdf$/i.test(file.name || file.ext || '');
}
function isOffice(file) {
  return /\.(docx?|xlsx?|pptx?|pages|numbers|key)$/i.test(file.name || file.ext || '');
}

/* ---------- 内联 SVG 图标（stroke 风格，currentColor） ---------- */
const ICON_PATHS = {
  image: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.6"/><path d="m5 17 4.5-4.5 3 3L16 12l3 3"/>',
  video: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="m10 9.5 5 2.5-5 2.5z"/>',
  archive: '<rect x="3" y="4" width="18" height="5" rx="1"/><path d="M5 9v10a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9"/><path d="M10 13h4"/>',
  app: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m9 15 3-6 3 6M10.2 13h3.6"/>',
  audio: '<path d="M9 18V6l10-2v11"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="15" r="2.5"/>',
  doc: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4M10 12h5M10 16h5"/>',
  file: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  home: '<path d="m4 11 8-7 8 7"/><path d="M6 9.5V20h12V9.5"/>',
  server: '<rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/><path d="M7.5 7.5h.01M7.5 16.5h.01"/>',
  transfer: '<path d="M4 8h13M13.5 4.5 17 8l-3.5 3.5"/><path d="M20 16H7M10.5 12.5 7 16l3.5 3.5"/>',
  share: '<circle cx="6" cy="12" r="2.5"/><circle cx="17" cy="6" r="2.5"/><circle cx="17" cy="18" r="2.5"/><path d="m8.2 10.8 6.5-3.6M8.2 13.2l6.5 3.6"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  check: '<circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.2 2.4 2.4 4.6-5"/>',
  warn: '<path d="M12 4 2.8 20h18.4z"/><path d="M12 10v4.5M12 17.2h.01"/>',
  up: '<path d="M12 19V6M6.5 11.5 12 6l5.5 5.5"/>',
  down: '<path d="M12 5v13M6.5 12.5 12 18l5.5-5.5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="m6 6 12 12M18 6 6 18"/>'
};
function icon(name, size = 20) {
  return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ICON_PATHS.file}</svg>`;
}

function fileIcon(file) {
  const ext = String(file.ext || '').replace('.', '').toLowerCase();
  if (isImage(file)) return icon('image');
  if (isVideo(file)) return icon('video');
  if (['zip', 'gz', 'tar', '7z', 'rar'].includes(ext)) return icon('archive');
  if (['deb', 'exe', 'msi', 'dmg', 'apk', 'rpm'].includes(ext)) return icon('app');
  if (['mp3', 'wav', 'm4a', 'flac'].includes(ext)) return icon('audio');
  if (['txt', 'md', 'csv', 'json', 'html', 'pdf'].includes(ext)) return icon('doc');
  return icon('file');
}
function enableLongNames(root) {
  requestAnimationFrame(() => {
    const els = [...root.querySelectorAll('.fname, .fileitem .meta')];
    const path = document.querySelector('.current-path');
    if (path && !els.includes(path)) els.push(path);
    for (const el of els) {
      let span = el.querySelector(':scope > span.marquee-inner');
      if (!span) {
        span = document.createElement('span');
        span.className = 'marquee-inner';
        span.innerHTML = el.innerHTML;
        el.innerHTML = '';
        el.appendChild(span);
      }
      el.classList.remove('marquee');
      const distance = Math.ceil(span.scrollWidth - el.clientWidth);
      if (distance > 3) {
        el.style.setProperty('--scroll-distance', `${-distance}px`);
        el.style.setProperty('--scroll-duration', `${Math.max(4, distance / 22)}s`);
        el.classList.add('marquee');
      }
    }
  });
}
function showModal(title, html, wide) {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = html;
  document.querySelector('.modal').classList.toggle('wide', !!wide);
  $('modal').classList.add('show');
}
function globMatch(pattern, text) {
  const p = String(pattern || '').trim().toLowerCase();
  if (!p) return true;
  const t = String(text || '').toLowerCase();
  if (!/[*?]/.test(p)) return t.includes(p);
  const re = new RegExp('^' + p.split('').map(ch => ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('') + '$');
  return re.test(t);
}
function closeModal() {
  const preview = document.getElementById('pickerPreview');
  if (preview && preview.dataset.url) URL.revokeObjectURL(preview.dataset.url);
  $('modal').classList.remove('show');
  $('modalBody').innerHTML = '';
}
$('modalClose').onclick = closeModal;
$('modal').onclick = event => { if (event.target === $('modal')) closeModal(); };

/* ---------- pages ---------- */
const pages = ['files', 'service', 'queue', 'share'];
const titles = { files: '文件', service: '服务', queue: '传输', share: '分享' };
function showPage(name) {
  for (const page of pages) {
    document.getElementById(`page-${page}`).classList.toggle('show', page === name);
  }
  document.querySelectorAll('.navbtn').forEach(button => button.classList.toggle('active', button.dataset.page === name));
  $('pageTitle').textContent = titles[name] || '文件';
  if (name === 'service') { renderConfig(); loadNet(); }
  if (name === 'queue') { renderQueue(); loadActivity(); loadShares(); }
  if (name === 'share') loadShares();
  if (name === 'files') loadServer();
}
document.querySelectorAll('.navbtn').forEach(button => { button.onclick = () => showPage(button.dataset.page); });

/* ---------- server files ---------- */
async function loadServer() {
  try {
    const data = await api(`/api/files?q64=${encode64(state.search)}&type=${state.type}&hidden=${state.showHidden ? 1 : 0}`);
    state.server = data.files || [];
    state.serverDir = data.storageDir;
    renderServer();
  } catch (error) {
    if (!state.server.length) $('serverList').innerHTML = `<div class="empty">读取共享目录失败：${esc(error.message)}</div>`;
    else toast('刷新失败，显示的是上次列表：' + error.message);
  }
}
function sortFiles(files) {
  const sorted = [...files];
  const byName = (a, b) => a.name.localeCompare(b.name, 'zh-CN');
  if (state.sort === 'name') sorted.sort(byName);
  else if (state.sort === 'size') sorted.sort((a, b) => b.size - a.size);
  else if (state.sort === 'ext') sorted.sort((a, b) => a.ext.localeCompare(b.ext) || byName(a, b));
  else sorted.sort((a, b) => String(b.modified).localeCompare(String(a.modified)));
  return sorted;
}

/* ============================================================
 * 统一文件管理器（一个管理器，多个范围）
 * 共享目录 / 本机选择 / 服务器目录 / 搜索结果 不是三套界面，
 * 而是同一个文件管理器在不同 scope（范围）下的入口：
 * 功能只实现一遍，能力矩阵决定谁能看到什么、能用什么。
 * 铁律：没权限的能力直接不渲染——不出现禁用按钮，
 * 不出现点进去才被拒绝的入口；后端门禁只是兜底，不是体验。
 *
 * 能力矩阵（scope × 角色）：
 *   shared       共享目录：普通用户=自己子目录，管理员=共享根
 *                详情/预览✓ 选择✓ 分享/下载/删除走选中项操作
 *   local        本机已选列表：详情✓ 选择✓（文件来自手机授权）；上传仅管理员，普通用户只有分享
 *   local-picker 本机目录选择器：打开文件夹✓ 预览(图/视频)✓ 选择✓
 *   server       服务器目录：仅管理员可见此入口
 *                详情✓ 下载✓ 复制到共享✓ 索引搜索✓ 跨目录✓
 *   search       服务器搜索结果：仅管理员（随服务器入口出现）
 *                详情✓ 下载✓ 点行跳转✓（无复制到共享）
 * 普通用户永远看不到 server/search 入口、索引搜索、敏感开关、
 * 复制到共享、移出到服务器目录——这些控件根本不生成。
 * ============================================================ */
const FM_SCOPES = {
  shared:       { adminOnly: false, detail: true,  select: true,  download: false, copyToShared: false, previewBtn: false, openBtn: false, folderClick: false, indexSearch: false, crossDir: false },
  local:        { adminOnly: false, detail: true,  select: true,  download: false, copyToShared: false, previewBtn: false, openBtn: false, folderClick: false, indexSearch: false, crossDir: false },
  'local-picker': { adminOnly: false, detail: false, select: true, download: false, copyToShared: false, previewBtn: true, openBtn: true, folderClick: false, indexSearch: false, crossDir: false },
  server:       { adminOnly: true,  detail: true,  select: false, download: true,  copyToShared: true,  previewBtn: false, openBtn: false, folderClick: true,  indexSearch: true,  crossDir: true },
  search:       { adminOnly: true,  detail: true,  select: false, download: true,  copyToShared: false, previewBtn: false, openBtn: false, folderClick: false, indexSearch: true,  crossDir: true }
};
function fmCaps(scope) {
  const caps = FM_SCOPES[scope];
  if (!caps) throw new Error('未知文件管理器范围: ' + scope);
  // 管理员专属范围：普通用户连入口都不渲染（调用方据此不生成控件）
  return { ...caps, visible: !caps.adminOnly || isAdminUi() };
}
function fmFname(entry, scope, caps, nameHtml) {
  const inner = nameHtml !== undefined ? nameHtml : esc(entry.name);
  if (entry.isDir) {
    return caps.folderClick
      ? `<div class="fname fname-click" role="button" tabindex="0" title="点击进入目录：${esc(entry.name)}" data-server-open="${esc(entry.path)}"><span>${inner}</span></div>`
      : `<div class="fname" title="${esc(entry.name)}"><span>${inner}</span></div>`;
  }
  if (!caps.detail) return `<div class="fname" title="${esc(entry.name)}"><span>${inner}</span></div>`;
  const attr = (scope === 'server' || scope === 'search')
    ? `data-fs-detail="${esc(entry.path)}"`
    : `data-detail="${esc(String(entry.key))}" data-kind="${scope}"`;
  return `<div class="fname fname-click" role="button" tabindex="0" title="点击查看详情：${esc(entry.name)}" ${attr}><span>${inner}</span></div>`;
}
function fmButtons(entry, scope, caps, opts) {
  if (opts.buttonsHtml !== undefined) return opts.buttonsHtml;
  const btns = [];
  if (entry.special) btns.push('<span class="meta">特殊文件</span>');
  else {
    if (caps.previewBtn && opts.previewIndex !== undefined && (isImage(entry) || isVideo(entry)))
      btns.push(`<button class="btn" data-local-preview="${opts.previewIndex}">预览</button>`);
    if (caps.download && !entry.isDir) btns.push(fsDownloadBtn(entry.path));
    if (caps.copyToShared && !entry.isDir) btns.push(`<button class="btn" data-fs-copy="${esc(entry.path)}">复制到共享</button>`);
    if (caps.openBtn && entry.isDir) btns.push(`<button class="btn" data-local-open="${opts.index}">打开</button>`);
  }
  if (caps.select && !entry.isDir) {
    const attr = scope === 'local-picker' ? `data-local-select="${opts.index}"` : `data-select="${esc(String(entry.key))}" data-kind="${scope}"`;
    btns.push(`<button class="check ${opts.checked ? 'on' : ''}" ${attr} aria-label="选择"></button>`);
  }
  return btns.length ? `<div class="filebuttons">${btns.join('')}</div>` : '';
}
/* 统一行渲染：所有范围的文件/文件夹行都走这里。
 * entry: {name,isDir,path,key,ext,special}；opts: {metaHtml,nameHtml,
 * thumbHtml,thumbAttrs,rowClass,rowAttrs,title,checked,index,previewIndex,buttonsHtml} */
function fmRow(entry, scope, opts = {}) {
  const caps = fmCaps(scope);
  if (!caps.visible) return ''; // 没权限的范围整行不渲染
  const thumb = opts.thumbHtml !== undefined ? opts.thumbHtml
    : entry.isDir ? icon('folder') : (scope === 'server' || scope === 'search' ? icon('file') : fileIcon(entry));
  return `<div class="fileitem${opts.rowClass ? ' ' + opts.rowClass : ''}"${opts.rowAttrs ? ' ' + opts.rowAttrs : ''}${opts.title ? ` title="${esc(opts.title)}"` : ''}><div class="thumb"${opts.thumbAttrs ? ' ' + opts.thumbAttrs : ''}>${thumb}</div>
    <div style="min-width:0">${fmFname(entry, scope, caps, opts.nameHtml)}
    ${opts.metaHtml || ''}</div>
    ${fmButtons(entry, scope, caps, opts)}</div>`;
}
/* 统一行事件接线：选择/详情/下载/打开文件夹，各范围按需传 handler */
function wireFmRows(root, handlers = {}) {
  if (!root) return;
  root.querySelectorAll('[data-select]').forEach(el => {
    el.onclick = () => handlers.onSelect && handlers.onSelect(el.dataset.select, el.dataset.kind);
  });
  root.querySelectorAll('[data-detail]').forEach(el => {
    el.onclick = () => openDetail(el.dataset.detail, el.dataset.kind);
    el.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openDetail(el.dataset.detail, el.dataset.kind); }
    };
  });
  root.querySelectorAll('[data-fs-detail]').forEach(el => {
    el.onclick = event => { event.stopPropagation(); openFsDetail(el.dataset.fsDetail); };
    el.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); openFsDetail(el.dataset.fsDetail); }
    };
  });
  root.querySelectorAll('[data-fs-download]').forEach(el => {
    el.onclick = event => event.stopPropagation();
  });
  if (handlers.onOpen) root.querySelectorAll('[data-server-open]').forEach(el => {
    el.onclick = () => handlers.onOpen(el.dataset.serverOpen);
    if (el.tagName !== 'BUTTON') el.onkeydown = event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); handlers.onOpen(el.dataset.serverOpen); }
    };
  });
}
function fmSortOptionsHtml(selected) {
  return [['default','默认'],['name','名称'],['size','大小'],['type','类型'],['time','时间']]
    .map(([v, l]) => `<option value="${v}" ${(selected || 'default') === v ? 'selected' : ''}>${l}</option>`).join('');
}
function fileRow(file, kind) {
  // kind: 'server'=共享目录范围，'local'=本机已选范围（同一管理器，范围不同）
  const scope = kind === 'local' ? 'local' : 'shared';
  const key = kind === 'local' ? String(file._id) : file.path;
  const meta = `${file.ext || '无后缀'} · ${fmt(file.size)} · ${dateFmt(file.modified || file.lastModified)}`;
  return fmRow({ name: file.name, isDir: false, key, ext: file.ext }, scope, {
    checked: state.selected.has(key),
    thumbAttrs: `data-thumb="${kind}:${esc(String(key))}"`,
    metaHtml: `<div class="meta"><span>${esc(meta)}</span></div>`
  });
}
function renderServer() {
  const files = sortFiles(state.server);
  $('serverList').innerHTML = files.length
    ? files.map(file => fileRow(file, 'server')).join('')
    : '<div class="empty">共享目录为空，可从本机上传文件</div>';
  wireRows('server', $('serverList'));
  hydrateThumbnails('server', files);
  enableLongNames($('serverList'));
  updateSelection();
}
function hydrateThumbnails(kind, files) {
  for (const el of document.querySelectorAll('.thumb[data-thumb]')) {
    const [rowKind, key] = el.dataset.thumb.split(/:(.+)/);
    if (rowKind !== kind) continue;
    const file = files.find(item => String(kind === 'server' ? item.path : item._id) === key);
    if (!file) continue;
    let url = '';
    if (kind === 'server') url = downloadUrl(file.path);
    else if (isImage(file) || isVideo(file)) url = URL.createObjectURL(file);
    if (!url) continue;
    if (isImage(file)) {
      const img = new Image();
      img.loading = 'lazy';
      img.src = url;
      img.alt = file.name;
      img.onload = () => { if (kind === 'local') URL.revokeObjectURL(url); };
      el.replaceChildren(img);
    } else if (isVideo(file) && kind === 'server') {
      const video = document.createElement('video');
      video.muted = true;
      video.preload = 'metadata';
      video.playsInline = true;
      video.src = url;
      el.replaceChildren(video);
    }
  }
}
function wireRows(kind, root) {
  wireFmRows(root, { onSelect: (key) => {
    if (state.selected.has(key)) state.selected.delete(key); else state.selected.add(key);
    renderRows(kind);
  } });
}
function renderRows(kind) {
  if (kind === 'server') renderServer(); else renderLocal();
}
function renderLocal() {
  const files = sortFiles(state.local);
  $('localList').innerHTML = files.length
    ? files.map(file => fileRow(file, 'local')).join('')
    : '<div class="empty">请打开本机文件管理器并授权目录</div>';
  wireRows('local', $('localList'));
  hydrateThumbnails('local', files);
  enableLongNames($('localList'));
  updateSelection();
}
function updateSelection() {
  const count = state.selected.size;
  $('selectionSummary').textContent = `已选 ${count} 项`;
  const hasServer = state.server.some(file => state.selected.has(file.path));
  const hasLocal = state.local.some(file => state.selected.has(String(file._id)));
  $('uploadBtn').disabled = state.source !== 'local' || !hasLocal;
  $('downloadBtn').disabled = !hasServer;
  $('shareBtn').disabled = !hasServer && !hasLocal;
  const mob = $('moveOutBtn'); if (mob) mob.disabled = !hasServer;
  const visKeys = visibleSelectionKeys();
  const allSel = visKeys.length > 0 && visKeys.every(k => state.selected.has(k));
  const sab = $('selectVisibleCheck');
  if (sab) sab.checked = allSel;
}
function visibleSelectionKeys() {
  const files = state.source === 'local' ? state.local : state.server;
  return files.map(file => state.source === 'local' ? String(file._id) : file.path);
}
function openDetail(key, kind) {
  let file;
  if (kind === 'local') file = state.local.find(item => String(item._id) === String(key));
  else file = state.server.find(item => item.path === key);
  if (!file) return;
  const url = kind === 'local' ? URL.createObjectURL(file) : downloadUrl(file.path);
  let media = '';
  if (isImage(file)) media = `<div class="picker-preview"><img src="${url}" alt="${esc(file.name)}"></div>`;
  else if (isVideo(file)) media = `<div class="picker-preview"><video src="${url}" controls playsinline></video></div>`;
  else if (isAudio(file)) media = `<div class="picker-preview"><audio src="${url}" controls></audio></div>`;
  else if (isPdf(file)) media = `<div class="picker-preview"><iframe src="${url}" title="PDF 预览" style="height:320px"></iframe></div>`;
  else if (isHtml(file)) media = `<div class="picker-preview"><iframe src="${url}" title="网页预览" sandbox="" style="height:320px;background:#fff"></iframe></div>`;
  else if (isText(file)) media = '<pre class="textpreview" id="textPreview">加载中…</pre>';
  else if (isOffice(file)) media = '<div class="hint">Office 文档无法在浏览器里直接渲染，请下载后用本地应用打开。可在线预览的是图片、视频、音频、PDF、HTML 和纯文本。</div>';
  const previewable = isImage(file) || isVideo(file) || isAudio(file) || isPdf(file) || isHtml(file) || isText(file);
  showModal(previewable ? '预览' : '文件详情', `${media}
    <div class="detailrow"><span>文件名</span><b>${esc(file.name)}</b></div>
    <div class="detailrow"><span>后缀</span><b>${esc(file.ext || '无')}</b></div>
    <div class="detailrow"><span>大小</span><b>${fmt(file.size)}</b></div>
    <div class="detailrow"><span>日期时间</span><b>${dateFmt(file.modified || file.lastModified)}</b></div>
    <div class="detailrow"><span>位置</span><b>${kind === 'local' ? '本机授权目录' : esc(file.path)}</b></div>
    ${kind === 'server' ? `<div class="actionbar" style="margin-top:12px"><a class="btn" href="${downloadUrl(file.path)}" download>下载</a><button class="btn danger" id="deleteFile">删除</button></div>` : ''}`);
  if (isText(file)) {
    const box = $('textPreview');
    if (box) {
      const source = kind === 'local' ? file.text() : fetch(downloadUrl(file.path)).then(response => response.text());
      source.then(text => { box.textContent = text.slice(0, 200000); })
        .catch(() => { box.textContent = '文本读取失败'; });
    }
  }
  if (kind === 'server') {
    $('deleteFile').onclick = async () => {
      if (!confirm(`确定删除 ${file.name}？此操作不可恢复。`)) return;
      try {
        await api(`/api/file?path64=${encode64(file.path)}`, { method: 'DELETE' });
        state.selected.delete(file.path);
        closeModal();
        toast('已删除');
        loadServer();
      } catch (error) { toast('删除失败：' + error.message); }
    };
  }
}


/* ---------- 服务器文件管理器：详情/预览 ---------- */
function fsPreviewUrl(path) { return `/api/fs/preview?path64=${encode64(path)}`; }
function fsDownloadBtn(path) {
  return `<a class="btn" href="${fsPreviewUrl(path)}&download=1" download data-fs-download title="下载此文件">下载</a>`;
}
function wireFsDownload(root) { wireFmRows(root); }
function fsFname(entry, inner, folderClickable = false) {
  // 兼容旧调用：统一走 fmFname，范围决定文件夹名是否可点
  const scope = folderClickable ? 'server' : 'search';
  return fmFname({ ...entry, isDir: !!(entry.isDir || entry.is_dir) }, scope, fmCaps(scope), inner);
}
function wireFsDetail(root) { wireFmRows(root); }
async function openFsDetail(path) {
  let info;
  try { info = await api(`/api/fs/stat?path64=${encode64(path)}`); }
  catch (e) { toast('读取详情失败：' + e.message); return; }
  const file = { name: info.name, ext: info.ext };
  const url = fsPreviewUrl(info.path);
  const canPreview = !info.isDir && !info.special;
  let media = '';
  if (canPreview && isImage(file)) media = `<div class="picker-preview"><img src="${url}" alt="${esc(info.name)}"></div>`;
  else if (canPreview && isVideo(file)) media = `<div class="picker-preview"><video src="${url}" controls playsinline></video></div>`;
  else if (canPreview && isAudio(file)) media = `<div class="picker-preview"><audio src="${url}" controls></audio></div>`;
  else if (canPreview && isPdf(file)) media = `<div class="picker-preview"><iframe src="${url}" title="PDF 预览" style="height:320px"></iframe></div>`;
  else if (canPreview && isHtml(file)) media = `<div class="picker-preview"><iframe src="${url}" title="网页预览" sandbox="" style="height:320px;background:#fff"></iframe></div>`;
  else if (canPreview && isText(file)) media = '<pre class="textpreview" id="fsTextPreview">加载中…</pre>';
  else if (canPreview && isOffice(file)) media = '<div class="hint">Office 文档无法在浏览器里直接渲染，可复制到共享目录后下载打开。</div>';
  if (info.special) media = '<div class="hint">特殊文件（设备/FIFO/套接字），仅显示信息，不读取内容。</div>';
  const previewable = !!media && !info.special;
  const typeLabel = info.isDir ? '文件夹' : info.special ? '特殊文件' : (info.ext || '无后缀');
  showModal(previewable ? '预览' : '文件详情', `${media}
    <div class="detailrow"><span>文件名</span><b>${esc(info.name)}</b></div>
    <div class="detailrow"><span>类型</span><b>${esc(typeLabel)}</b></div>
    ${info.isDir ? `<div class="detailrow"><span>内含</span><b>${info.childDirs ?? 0} 个文件夹 / ${info.childFiles ?? 0} 个文件</b></div>`
      : `<div class="detailrow"><span>大小</span><b>${fmt(info.size || 0)}</b></div>`}
    <div class="detailrow"><span>修改时间</span><b>${info.mtime ? dateFmt(info.mtime) : '—'}</b></div>
    <div class="detailrow"><span>完整路径</span><b>${esc(info.path)}</b></div>
    ${info.isSymlink ? `<div class="detailrow"><span>链接指向</span><b>${esc(info.linkTarget || '—')}</b></div>` : ''}
    <div class="actionbar" style="margin-top:12px"><button class="btn" id="fsDetailBack" type="button">返回所在目录</button></div>`, true);
  $('fsDetailBack').onclick = () => openServerDirectoryManager(info.isDir ? info.path : (info.path.slice(0, info.path.lastIndexOf('/')) || '/'));
  if (canPreview && isText(file)) {
    const box = $('fsTextPreview');
    const headers = { range: 'bytes=0-262143' };
    if (state.adminToken) headers['x-admin-token'] = state.adminToken;
    fetch(url, { headers }).then(r => { if (!r.ok && r.status !== 206) throw new Error(r.status); return r.text(); })
      .then(text => { if (box) box.textContent = text + (info.size > 262144 ? '\n…（仅预览前 256KB）' : ''); })
      .catch(() => { if (box) box.textContent = '文本读取失败'; });
  }
}

/* ---------- local authorization ---------- */
async function ensurePermission(handle) {
  let permission = await handle.queryPermission({ mode: 'read' });
  if (permission === 'prompt') permission = await handle.requestPermission({ mode: 'read' });
  if (permission !== 'granted') throw new Error('未获得目录读取授权');
}
function openLocalFallback(reason) {
  showModal('本机文件授权', `<div class="hint">${esc(reason || '当前浏览器不支持网页目录授权')}。请通过系统安全选择器授权文件或文件夹；返回后仍使用我们的文件列表预览、筛选和选择。授权本身不会上传任何内容。</div>
    <button class="btn primary wide" id="fallbackFiles">选择文件</button>
    <button class="btn wide" id="fallbackFolder">选择文件夹</button>`);
  $('fallbackFiles').onclick = () => { closeModal(); $('fileInput').click(); };
  $('fallbackFolder').onclick = () => { closeModal(); $('folderInput').click(); };
}
async function authorizeLocalDirectory() {
  if (!window.showDirectoryPicker) return openLocalFallback();
  try {
    const handle = await window.showDirectoryPicker({ mode: 'read' });
    await ensurePermission(handle);
    state.localDirectory = handle;
    state.localPicker = null;
    await openLocalManager([]);
  } catch (error) {
    if (error.name !== 'AbortError') openLocalFallback('目录授权不可用或已被浏览器限制');
  }
}
/* 本机选择器懒加载：列表只读名字/类型立刻渲染，getFile() 按需取。
 * 几百个文件时逐个串行 getFile + 全量缩略图会卡死手机，故：
 * 元信息后台限并发补、缩略图只加载可见行、选中/预览/上传时才取文件。 */
let localPickerGen = 0; // 导航/重渲染时递增，旧的后台任务据此放弃
let localThumbObserver = null;
let localThumbUrls = []; // 视频缩略图 URL，下次渲染时统一回收
function localExt(name) { return name.includes('.') ? '.' + name.split('.').pop().toLowerCase() : ''; }
async function localEntryFile(entry) {
  if (!entry.file) entry.file = await entry.handle.getFile(); // 取到后缓存
  return entry.file;
}
async function mapLimit(items, limit, fn) {
  let next = 0, done = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
      if (++done % 24 === 0) await new Promise(r => setTimeout(r, 0)); // 让出主线程
    }
  });
  await Promise.all(workers);
}
async function fillLocalMeta(picker, gen) {
  const pending = picker.entries.map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entry.kind === 'file' && !entry.file);
  await mapLimit(pending, 8, async ({ entry, index }) => {
    if (gen !== localPickerGen) return; // 已导航/重渲染，放弃
    try {
      const file = await localEntryFile(entry);
      if (gen !== localPickerGen) return;
      const el = document.querySelector(`[data-local-meta="${index}"]`);
      if (el) el.textContent = `${localExt(entry.name) || '无后缀'} · ${fmt(file.size)} · ${dateFmt(file.lastModified)}`;
    } catch {
      const el = document.querySelector(`[data-local-meta="${index}"]`);
      if (el && gen === localPickerGen) el.textContent = `${localExt(entry.name) || '无后缀'} · 读取失败`;
    }
  });
}
function setupLocalThumbs(picker, gen) {
  if (localThumbObserver) { localThumbObserver.disconnect(); localThumbObserver = null; }
  localThumbUrls.forEach(u => URL.revokeObjectURL(u)); localThumbUrls = [];
  const load = async el => {
    const entry = picker.entries[Number(el.dataset.pickerThumb)];
    if (!entry || entry.kind !== 'file') return;
    try {
      const file = await localEntryFile(entry);
      if (gen !== localPickerGen || !el.isConnected) return;
      const url = URL.createObjectURL(file);
      if (isImage(file)) {
        const img = new Image();
        img.loading = 'lazy';
        img.src = url;
        img.onload = () => URL.revokeObjectURL(url);
        el.replaceChildren(img);
      } else if (isVideo(file)) {
        const video = document.createElement('video');
        video.muted = true; video.preload = 'metadata'; video.playsInline = true;
        video.src = url;
        localThumbUrls.push(url); // 保留到下次渲染再回收，避免封面帧消失
        el.replaceChildren(video);
      } else URL.revokeObjectURL(url);
    } catch { /* 缩略图失败保留图标 */ }
  };
  const els = [...document.querySelectorAll('[data-picker-thumb]')].filter(el => {
    const entry = picker.entries[Number(el.dataset.pickerThumb)];
    return entry && entry.kind === 'file' && (isImage(entry) || isVideo(entry));
  });
  if (!('IntersectionObserver' in window)) { els.slice(0, 40).forEach(load); return; }
  localThumbObserver = new IntersectionObserver(records => {
    for (const r of records) if (r.isIntersecting) { localThumbObserver.unobserve(r.target); load(r.target); }
  }, { rootMargin: '200px' });
  els.forEach(el => localThumbObserver.observe(el));
}
async function openLocalManager(pathParts = []) {
  if (!state.localDirectory) return authorizeLocalDirectory();
  try {
    let handle = state.localDirectory;
    for (const name of pathParts) handle = await handle.getDirectoryHandle(name);
    const entries = [];
    for await (const child of handle.values()) {
      if (child.name.startsWith('.')) continue;
      // 只收集名字/类型/句柄立刻渲染；大小等元信息后台懒加载（见 fillLocalMeta）
      entries.push({ name: child.name, kind: child.kind, handle: child });
    }
    entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name, 'zh-CN') : a.kind === 'directory' ? -1 : 1);
    const selected = state.localPicker ? state.localPicker.selected : new Map();
    state.localPicker = { path: pathParts, entries, selected };
    renderLocalManager();
  } catch (error) {
    toast('读取授权目录失败：' + error.message);
  }
}
function localKey(parts, name) { return [...parts, name].join('/'); }
function renderLocalManager() {
  const picker = state.localPicker;
  if (!picker) return;
  const gen = ++localPickerGen; // 旧后台补元信息/缩略图任务全部放弃
  const crumbs = [
    `<button class="btn" data-local-nav="-1">${esc(state.localDirectory.name)}</button>`,
    ...picker.path.map((name, index) => `<button class="btn" data-local-nav="${index}">${esc(name)}</button>`)
  ].join('<span> / </span>');
  const rows = picker.entries.map((entry, index) => {
    if (entry.kind === 'directory') {
      return fmRow({ name: entry.name, isDir: true }, 'local-picker', {
        rowClass: 'picker-item', index, metaHtml: '<div class="meta">文件夹</div>'
      });
    }
    const key = localKey(picker.path, entry.name);
    const ext = localExt(entry.name);
    const meta = entry.file
      ? `${ext || '无后缀'} · ${fmt(entry.file.size)} · ${dateFmt(entry.file.lastModified)}`
      : `${ext || '无后缀'} · 读取中…`;
    return fmRow({ name: entry.name, isDir: false, ext }, 'local-picker', {
      rowClass: 'picker-item', index, previewIndex: index, checked: picker.selected.has(key),
      thumbAttrs: `data-picker-thumb="${index}"`,
      metaHtml: `<div class="meta" data-local-meta="${index}">${esc(meta)}</div>`
    });
  }).join('');
  showModal('本机文件管理器', `<div class="hint">已授权目录：${esc(state.localDirectory.name)} · 只读。不会自动上传整个目录，只有确认加入并手动上传的文件才会传输。</div>
    <div class="picker-crumbs">${crumbs}</div>
    <div id="pickerPreview" class="picker-preview"></div>
    <div class="actionbar"><button class="btn" id="localSelectAll">全选当前文件</button><button class="btn" id="localClear">清空选择</button><span class="small muted">已选 ${picker.selected.size} 项</span></div>
    <div id="localPickerList" class="filelist picker-list">${rows || '<div class="empty">此目录没有可显示的文件或子目录</div>'}</div>
    <button class="btn primary wide" id="localAdd" ${picker.selected.size ? '' : 'disabled'}>加入待传列表（${picker.selected.size}）</button>`, true);

  document.querySelectorAll('[data-local-nav]').forEach(button => {
    button.onclick = () => {
      const index = Number(button.dataset.localNav);
      openLocalManager(index < 0 ? [] : picker.path.slice(0, index + 1));
    };
  });
  document.querySelectorAll('[data-local-open]').forEach(button => {
    button.onclick = () => {
      const entry = picker.entries[Number(button.dataset.localOpen)];
      openLocalManager([...picker.path, entry.name]);
    };
  });
  document.querySelectorAll('[data-local-select]').forEach(button => {
    button.onclick = async () => {
      const entry = picker.entries[Number(button.dataset.localSelect)];
      const key = localKey(picker.path, entry.name);
      if (picker.selected.has(key)) { picker.selected.delete(key); renderLocalManager(); return; }
      try {
        const file = await localEntryFile(entry); // 选中时才取文件
        picker.selected.set(key, { file, relativePath: key, handle: entry.handle });
      } catch (error) { toast('读取文件失败：' + error.message); return; }
      renderLocalManager();
    };
  });
  document.querySelectorAll('[data-local-preview]').forEach(button => {
    button.onclick = async () => {
      let file;
      try { file = await localEntryFile(picker.entries[Number(button.dataset.localPreview)]); }
      catch (error) { toast('读取文件失败：' + error.message); return; }
      const url = URL.createObjectURL(file);
      const preview = $('pickerPreview');
      if (preview.dataset.url) URL.revokeObjectURL(preview.dataset.url);
      preview.dataset.url = url;
      preview.innerHTML = isImage(file)
        ? `<img src="${url}" alt="${esc(file.name)}">`
        : `<video src="${url}" controls playsinline></video>`;
    };
  });
  $('localSelectAll').onclick = async () => {
    const btn = $('localSelectAll');
    const files = picker.entries.filter(entry => entry.kind === 'file');
    btn.disabled = true;
    let done = 0, failed = 0;
    await mapLimit(files, 8, async entry => {
      try {
        const file = await localEntryFile(entry);
        const key = localKey(picker.path, entry.name);
        picker.selected.set(key, { file, relativePath: key, handle: entry.handle });
      } catch { failed++; }
      btn.textContent = `读取中 ${++done}/${files.length}`;
    });
    if (failed) toast(`${failed} 个文件读取失败，已跳过`);
    renderLocalManager();
  };
  $('localClear').onclick = () => { picker.selected.clear(); renderLocalManager(); };
  $('localAdd').onclick = async () => {
    const btn = $('localAdd');
    btn.disabled = true;
    try {
      await mapLimit([...picker.selected.values()].filter(item => !item.file), 8, async item => {
        item.file = await item.handle.getFile();
      });
    } catch (error) { toast('读取文件失败：' + error.message); btn.disabled = false; return; }
    const files = [...picker.selected.values()].map(item => {
      item.file._relativePath = item.relativePath;
      if (item.handle) item.file._handle = item.handle;
      return item.file;
    });
    closeModal();
    addPicked(files);
  };
  setupLocalThumbs(picker, gen); // 缩略图只加载可见行
  fillLocalMeta(picker, gen); // 大小/时间后台限并发补，不阻塞列表
  enableLongNames($('localPickerList'));
}
function addPicked(list) {
  for (const file of list) {
    file._id = ++localSeq;
    file.ext = file.name.includes('.') ? '.' + file.name.split('.').pop().toLowerCase() : '';
    state.local.push(file);
  }
  switchSource('local');
  renderLocal();
  toast(`已添加 ${list.length} 个本机文件，尚未上传`);
}
async function pickIndividualFiles() {
  if (window.showOpenFilePicker) {
    try {
      const handles = await window.showOpenFilePicker({ multiple: true });
      const files = [];
      for (const handle of handles) {
        const file = await handle.getFile();
        file._handle = handle;
        files.push(file);
      }
      if (files.length) addPicked(files);
      return;
    } catch (error) {
      if (error.name === 'AbortError') return;
    }
  }
  $('fileInput').click();
}
$('pickFiles').style.display = 'none';
$('pickFolder').style.display = 'none';
$('pickFiles').onclick = pickIndividualFiles;
$('pickFolder').onclick = () => {
  if (window.showDirectoryPicker) return authorizeLocalDirectory();
  toast('正在打开系统文件夹选择器…若无反应，说明当前浏览器不支持选文件夹，请改用“选择本机文件”');
  $('folderInput').click();
};
function wireDropTarget(el) {
  el.addEventListener('dragover', event => { event.preventDefault(); el.classList.add('dragover'); });
  el.addEventListener('dragleave', () => el.classList.remove('dragover'));
  el.addEventListener('drop', event => {
    event.preventDefault();
    el.classList.remove('dragover');
    const files = [...(event.dataTransfer ? event.dataTransfer.files : [])];
    if (files.length) addPicked(files);
  });
}
wireDropTarget($('localList'));
$('fileInput').onchange = event => { addPicked([...event.target.files]); event.target.value = ''; };
$('folderInput').onchange = event => { addPicked([...event.target.files]); event.target.value = ''; };

function switchSource(source) {
  state.source = source;
  $('pickFiles').style.display = source === 'local' ? '' : 'none';
  $('pickFolder').style.display = source === 'local' ? '' : 'none';
  document.querySelectorAll('[data-source]').forEach(button => button.classList.toggle('active', button.dataset.source === source));
  $('localPanel').hidden = source !== 'local';
  $('serverPanel').hidden = source !== 'server';
  updateSelection();
}
document.querySelectorAll('[data-source]').forEach(button => {
  button.onclick = () => switchSource(button.dataset.source);
});
$('selectVisibleCheck').onchange = () => {
  const keys = visibleSelectionKeys();
  const allSel = keys.length > 0 && keys.every(k => state.selected.has(k));
  if (allSel) { for (const k of keys) state.selected.delete(k); }
  else { for (const k of keys) state.selected.add(k); }
  renderRows(state.source);
};
$('clearSelection').onclick = () => {
  state.selected.clear();
  state.search = ''; $('searchInput').value = '';
  state.type = 'all'; $('typeFilter').value = 'all';
  state.showHidden = false; $('showHidden').checked = false;
  state.sort = 'new'; $('sortSelect').value = 'new';
  clearTimeout(state._searchTimer);
  loadServer();
  renderRows(state.source);
};
$('searchInput').oninput = () => {
  state.search = $('searchInput').value.trim();
  clearTimeout(state._searchTimer);
  state._searchTimer = setTimeout(loadServer, 250);
};
const confirmFileSearch = () => {
  state.search = $('searchInput').value.trim();
  clearTimeout(state._searchTimer);
  loadServer();
};
$('searchConfirm').onclick = confirmFileSearch;
$('searchInput').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); confirmFileSearch(); }
});
$('typeFilter').onchange = () => { state.type = $('typeFilter').value; loadServer(); };
$('showHidden').onchange = () => { state.showHidden = $('showHidden').checked; loadServer(); };
$('sortSelect').onchange = () => { state.sort = $('sortSelect').value; renderRows(state.source); };
$('refreshBtn').onclick = () => { loadServer(); loadActivity(); if ($('page-service').classList.contains('show')) loadNet(); };

/* ---------- queue ---------- */
function taskPeer(task) {
  const peer = task.peer || state.self;
  if (!peer) return '对端信息获取中…';
  return `${peer.system || peer.os || '未知系统'} · ${peer.ip || '未知 IP'}`;
}
function renderQueue() {
  const active = state.queue.filter(t => t.status === 'running').length;
  const waiting = state.queue.filter(t => ['queued', 'paused'].includes(t.status)).length;
  const done = state.queue.filter(t => t.status === 'done').length;
  $('activeNum').textContent = active;
  $('waitingNum').textContent = waiting;
  $('doneNum').textContent = done;
  let rows = state.queue;
  if (state.qfilter === 'running') rows = rows.filter(t => t.status === 'running');
  if (state.qfilter === 'paused') rows = rows.filter(t => t.status === 'paused');
  if (state.qfilter === 'done') rows = rows.filter(t => t.status === 'done');
  if (state.qfilter === 'error') rows = rows.filter(t => t.status === 'error');
  $('queueList').innerHTML = rows.length ? rows.map(taskRow).join('') : '<div class="empty">暂无符合条件的传输任务</div>';
  document.querySelectorAll('[data-pause]').forEach(button => { button.onclick = () => changeTask(button.dataset.pause, 'paused'); });
  document.querySelectorAll('[data-resume]').forEach(button => { button.onclick = () => changeTask(button.dataset.resume, 'queued'); });
  document.querySelectorAll('[data-retry]').forEach(button => { button.onclick = () => changeTask(button.dataset.retry, 'queued'); });
  document.querySelectorAll('[data-cancel]').forEach(button => { button.onclick = () => { changeTask(button.dataset.cancel, 'cancelled'); toast('已停止'); }; });
  document.querySelectorAll('[data-remove]').forEach(button => { button.onclick = () => { state.queue = state.queue.filter(t => t.id !== button.dataset.remove); renderQueue(); }; });
}
function taskRow(task) {
  const progress = Math.max(0, Math.min(100, task.progress || 0));
  const speed = task.speedBps ? `${fmt(task.speedBps)}/s` : (task.status === 'running' ? '正在测速' : '速度待测');
  const eta = task.status === 'ready' ? '点「另存为」保存到手机'
    : task.status === 'done' ? '已完成'
    : task.status === 'running' ? `预计剩余 ${Math.max(1, Math.ceil(task.etaSeconds || 0))} 秒`
    : ({ queued: '等待传输', paused: '已暂停', error: '可重试', cancelled: '已取消' })[task.status] || '';
  const badge = ({ queued: '排队中', running: '传输中', paused: '已暂停', ready: '待保存', done: '已完成', error: '失败', cancelled: '已取消' })[task.status] || '';
  return `<div class="task">
    <div class="row spread"><div style="min-width:0"><b class="task-name" title="${esc(task.name)}">${esc(task.name)}</b>
    <div class="meta">${task.kind === 'upload' ? (task.shareToken ? '分享上传' : '上传到中转目录') : '从中转目录下载'} · ${fmt(task.size)}</div></div>
    <span class="badge ${['done', 'running'].includes(task.status) ? 'green' : ''}">${badge}</span></div>
    <div class="transfer-summary"><span>${fmt(task.doneBytes || 0)} / ${fmt(task.size)} · ${speed}</span><b>${eta}</b></div>
    <div class="progress-row"><div class="progress"><i style="width:${progress}%"></i></div><strong class="progress-number">${Math.round(progress)}<small>%</small></strong></div>
    <div class="peerline"><span>${esc(taskPeer(task))}</span><b>${task.status === 'done' ? '已落盘' : task.status === 'ready' ? '待你保存' : 'TCP'}</b></div>
    ${task.error ? `<div class="task-error">${esc(task.error)}</div>` : ''}
    ${task.savedTo ? `<div class="meta" style="margin-top:6px">保存位置：${esc(task.savedTo)}</div>` : ''}
    <div class="filebuttons" style="margin-top:8px">
      ${task.status === 'running' ? `<button class="btn" data-pause="${task.id}">暂停</button>` : ''}
      ${['paused', 'queued'].includes(task.status) ? `<button class="btn" data-resume="${task.id}">继续</button>` : ''}
      ${task.status === 'error' ? `<button class="btn" data-retry="${task.id}">重试</button>` : ''}
      ${task.status === 'ready' ? `<a class="btn primary" href="${downloadUrl(task.path)}" download="${esc(task.name)}">另存为</a>` : ''}
      ${!['done', 'cancelled', 'ready'].includes(task.status) ? `<button class="btn danger" data-cancel="${task.id}">停止</button>` : `<button class="btn" data-remove="${task.id}">移除记录</button>`}
    </div></div>`;
}
function abortTask(task) {
  if (task._xhr) { try { task._xhr.abort(); } catch {} }
  if (task._reader) { try { task._reader.cancel(); } catch {} }
}
function changeTask(id, status) {
  const task = state.queue.find(t => t.id === id);
  if (!task) return;
  if (['paused', 'cancelled'].includes(status)) {
    task._stop = true;
    abortTask(task);
    if (task.shareToken && task.uploadId) state.shareStopped.add(task.uploadId);
  }
  if (status === 'queued' && task.shareToken && task.uploadId) {
    state.shareStopped.delete(task.uploadId);
  }
  task.status = status;
  if (status === 'cancelled') toast('已停止');
  renderQueue();
  renderShareFocus();
  pump();
}
function touch(task, doneBytes) {
  const now = Date.now();
  task.doneBytes = doneBytes;
  task.progress = task.size ? Math.min(100, (doneBytes / task.size) * 100) : 0;
  if (!task._lastAt) { task._lastAt = now; task._lastBytes = doneBytes; }
  const elapsed = (now - task._lastAt) / 1000;
  if (elapsed >= 0.45) {
    const speed = (doneBytes - task._lastBytes) / elapsed;
    if (speed >= 0) task.speedBps = speed;
    task.etaSeconds = speed > 0 ? (task.size - doneBytes) / speed : 0;
    task._lastAt = now;
    task._lastBytes = doneBytes;
  }
  renderQueue();
}
function pump() {
  if (state.busy) return;
  const task = state.queue.find(t => t.status === 'queued');
  if (!task) return;
  state.busy = true;
  task.status = 'running';
  task.error = '';
  task._stop = false;
  task.speedBps = 0;
  renderQueue();
  (task.kind === 'upload' ? doUpload(task) : doDownload(task))
    .catch(error => {
      if (task._stop || ['paused', 'cancelled'].includes(task.status)) return;
      task.status = 'error';
      task.error = error.message;
    })
    .finally(() => {
      state.busy = false;
      task.speedBps = 0;
      if (task.shareToken && task.uploadId) {
        state.shareActive.delete(task.uploadId);
        if (task.status === 'error') state.shareRetryAt.set(task.uploadId, Date.now() + 15000);
      }
      renderQueue();
      loadServer();
      if (task.shareToken) setTimeout(() => loadShares(), 300);
      pump();
    });
}
$('uploadBtn').onclick = () => {
  const files = state.local.filter(file => state.selected.has(String(file._id)));
  if (!files.length) return toast('请先选择本机文件');
  for (const file of files) {
    state.queue.push({
      id: uuid(), kind: 'upload', name: file.name, size: file.size, file,
      relativePath: file._relativePath || file.webkitRelativePath || '',
      peer: state.self, status: 'queued', progress: 0, doneBytes: 0
    });
  }
  state.selected.clear();
  renderLocal();
  showPage('queue');
  pump();
};
$('downloadBtn').onclick = () => {
  const files = state.server.filter(file => state.selected.has(file.path));
  if (!files.length) return toast('请选择共享目录中的文件');
  for (const file of files) {
    state.queue.push({ id: uuid(), kind: 'download', name: file.name, path: file.path, size: file.size, peer: state.self, status: 'queued', progress: 0, doneBytes: 0 });
  }
  state.selected.clear();
  renderServer();
  showPage('queue');
  pump();
};
/* ---------- 临时直传（P2P）：发送方 ---------- */
const LIVE_CHUNK = 64 * 1024;
const LIVE_HIGH_WATER = 4 * 1024 * 1024;
// D1（STUN）/ R1t（TURN）的 ICE 配置都由服务端下发；STUN+TURN 全关时为空 → 只收本机候选 = 严格纯 D0。
let liveIceServers = [];
let liveIceLimits = { sessionMB: 0, rateKBps: 0, concurrent: 0 };  // R1t 流量护栏（服务端裁决）

function applyLiveIce(ice) {
  if (!ice) return;
  liveIceServers = Array.isArray(ice.iceServers) ? ice.iceServers : [];
  state.liveStun = !!ice.stunEnabled;
  liveIceLimits = {
    sessionMB: Math.max(0, Number(ice.limits && ice.limits.sessionMB) || 0),
    rateKBps: Math.max(0, Number(ice.limits && ice.limits.rateKBps) || 0),
    concurrent: Math.max(0, Number(ice.limits && ice.limits.concurrent) || 0)
  };
  state.liveRelay = ice.relay || null;
}

// 用选中的候选对判定实际通路：host=D0 同网直连，srflx/prflx=D1 打洞直连，relay=R1t 中继。
async function detectLivePath(pc) {
  try {
    const stats = await pc.getStats();
    let pair = null;
    stats.forEach(item => {
      if (item.type === 'candidate-pair' && (item.state === 'succeeded' || item.nominated)) pair = item;
    });
    if (!pair) return '';
    const local = stats.get(pair.localCandidateId);
    const type = (local && local.candidateType) || '';
    if (type === 'host') return 'D0';
    if (type === 'srflx' || type === 'prflx') return 'D1';
    if (type === 'relay') return 'R1t';
  } catch {}
  return '';
}

function liveSource(token, index) {
  return (state.liveSources.get(token) || [])[index] || null;
}
async function liveReadChunk(token, index, offset, length) {
  const source = liveSource(token, index);
  if (!source) throw new Error('文件不在本机，无法直传');
  if (source.file) return source.file.slice(offset, offset + length).arrayBuffer();
  const url = `/api/download?path64=${encode64(source.meta.path)}`;
  const response = await fetch(url, { headers: { range: `bytes=${offset}-${offset + length - 1}` } });
  if (!response.ok) throw new Error(`读取文件失败 ${response.status}`);
  return response.arrayBuffer();
}
function liveWaitDrain(channel) {
  return new Promise(resolve => {
    const done = () => { channel.removeEventListener('bufferedamountlow', done); resolve(); };
    channel.addEventListener('bufferedamountlow', done);
  });
}
// R1t 流量护栏的"客户端执行"部分：字节不经过应用服务器，服务端只能记账+裁决，
// 所以单次上限与带宽上限由发送端在这里逐块执行，并把用量定期上报给服务端。
function liveSleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function reportRelayUsage(token, bytes) {
  return api(`/api/p2p/${encodeURIComponent(token)}/usage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'host', path: 'R1t', bytes, deviceId: DEVICE_ID })
  });
}
async function liveThrottle(relay, rateKBps) {
  if (!rateKBps) return;
  const expectMs = relay.bytes / (rateKBps * 1024) * 1000;
  const actualMs = Date.now() - relay.startAt;
  if (expectMs > actualMs) await liveSleep(Math.min(1000, expectMs - actualMs));
}
async function liveServeFile(token, channel, index, entry) {
  const source = liveSource(token, index);
  if (!source) {
    try { channel.send(JSON.stringify({ t: 'error', i: index, message: '文件不在分享方本机' })); } catch {}
    return;
  }
  const size = Number(source.meta.size) || 0;
  let offset = 0;
  const relay = (entry && (entry.relay || (entry.relay = { bytes: 0, pending: 0, cut: false, startAt: Date.now(), lastReport: 0 })));
  const limitBytes = Math.max(0, Number(liveIceLimits.sessionMB) || 0) * 1024 * 1024;
  const rateKBps = Math.max(0, Number(liveIceLimits.rateKBps) || 0);
  let path = (entry && entry.path) || '';
  const abortRelay = message => {
    try { channel.send(JSON.stringify({ t: 'error', i: index, message })); } catch {}
    toast(message);
  };
  try {
    while (offset < size) {
      if (channel.readyState !== 'open') return;
      if (!path && entry && entry.pc) path = await detectLivePath(entry.pc) || '';
      const onRelay = path === 'R1t';
      if (onRelay && relay) {
        if (relay.cut || (limitBytes > 0 && relay.bytes >= limitBytes)) {
          return abortRelay(`已达单次中继上限 ${liveIceLimits.sessionMB} MB，传输已停止。请改用标准分享（R2）或流式中转（R1h）。`);
        }
      }
      if (channel.bufferedAmount > LIVE_HIGH_WATER) await liveWaitDrain(channel);
      const length = Math.min(LIVE_CHUNK, size - offset);
      const buffer = await liveReadChunk(token, index, offset, length);
      channel.send(buffer);
      offset += buffer.byteLength;
      if (onRelay && relay) {
        relay.bytes += buffer.byteLength;
        relay.pending += buffer.byteLength;
        if (Date.now() - relay.lastReport > 2000) {
          const sent = relay.pending;
          relay.pending = 0;
          relay.lastReport = Date.now();
          reportRelayUsage(token, sent).then(result => {
            if (result && result.cutoff) relay.cut = true;
          }).catch(() => {});
        }
        await liveThrottle(relay, rateKBps);
      }
    }
    if (path === 'R1t' && relay && relay.pending) {
      reportRelayUsage(token, relay.pending).catch(() => {});
      relay.pending = 0;
    }
    channel.send(JSON.stringify({ t: 'done', i: index }));
  } catch (error) {
    try { channel.send(JSON.stringify({ t: 'error', i: index, message: error.message })); } catch {}
  }
}
function liveSignal(token, role, data) {
  return api(`/api/p2p/${encodeURIComponent(token)}/signal`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role, data, deviceId: DEVICE_ID })
  });
}
/* R1h 流式中继：轮询接收方请求，收到后把本机文件实时推给服务器（不落盘） */
function startStreamShare(token) {
  if (state.streamSessions.has(token)) return state.streamSessions.get(token);
  const session = { token, timer: null, uploading: new Set(), stopped: false };
  state.streamSessions.set(token, session);
  const tick = async () => {
    if (session.stopped) return;
    try {
      const data = await api(`/api/shares/${encodeURIComponent(token)}/stream-state`);
      for (const item of data.pending || []) {
        if (session.uploading.has(item.index)) continue;
        const file = state.liveFiles.get(`${token}:${item.index}`);
        if (!file) continue;
        session.uploading.add(item.index);
        sendStreamFile(token, item.index, file)
          .then(result => {
            if (result === 'sent') toast(`已实时发完：${file.name}`);
            else if (result === 'size-mismatch') toast(`发送中断：${file.name} 字节数不一致，请让对方重试`);
          })
          .catch(error => toast('实时发送失败：' + error.message))
          .finally(() => session.uploading.delete(item.index));
      }
    } catch {}
    if (!session.stopped) session.timer = setTimeout(tick, 1500);
  };
  session.timer = setTimeout(tick, 800);
  return session;
}
function sendStreamFile(token, index, file) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/shares/${encodeURIComponent(token)}/stream/${index}`);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-device-id', DEVICE_ID);
    if (state.sessionToken) xhr.setRequestHeader('x-session-token', state.sessionToken);
    xhr.onload = () => {
      if (xhr.status === 409) return resolve('not-ready');
      if (xhr.status < 200 || xhr.status >= 300) return reject(new Error(`HTTP ${xhr.status}`));
      let data = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
      resolve(data.complete === false ? 'size-mismatch' : 'sent');
    };
    xhr.onerror = () => reject(new Error('网络错误'));
    xhr.onabort = () => reject(new Error('已取消'));
    xhr.send(file);
  });
}
function stopStreamShare(token) {
  const session = state.streamSessions.get(token);
  if (!session) return;
  session.stopped = true;
  clearTimeout(session.timer);
  state.streamSessions.delete(token);
}

function startLiveShare(token) {
  if (state.liveSessions.has(token)) return state.liveSessions.get(token);
  const session = { token, es: null, peers: new Map() };
  state.liveSessions.set(token, session);
  const query = 'role=host'; // SSE 鉴权走 Cookie
  const es = new EventSource(`/api/p2p/${encodeURIComponent(token)}/events?${query}`);
  session.es = es;
  es.addEventListener('hello', event => {
    let payload = {};
    try { payload = JSON.parse(event.data || '{}'); } catch {}
    applyLiveIce(payload.ice);
  });
  es.addEventListener('signal', async event => {
    let payload = {};
    try { payload = JSON.parse(event.data || '{}'); } catch { return; }
    const id = payload.deviceId || 'guest';
    const data = payload.data || {};
    let entry = session.peers.get(id);
    try {
      if (data.type === 'offer') {
        if (entry && entry.pc) { try { entry.pc.close(); } catch {} }
        const pc = new RTCPeerConnection({ iceServers: liveIceServers });
        entry = { pc, channel: null };
        session.peers.set(id, entry);
        pc.onicecandidate = ev => {
          if (ev.candidate) liveSignal(token, 'host', { type: 'candidate', candidate: ev.candidate.toJSON() }).catch(() => {});
        };
        pc.onconnectionstatechange = () => {
          if (pc.connectionState === 'connected') {
            detectLivePath(pc).then(path => {
              if (!path) return;
              entry.path = path;
              if (path === 'R1t') {
                const cap = liveIceLimits.sessionMB ? `，单次上限 ${liveIceLimits.sessionMB} MB` : '';
                toast(`点对点通道已建立（R1t TURN 中继 · 不落盘${cap}）`);
              } else toast(`点对点通道已建立（${path}）`);
            });
          }
          if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) {
            try { pc.close(); } catch {}
            session.peers.delete(id);
          }
        };
        pc.ondatachannel = ev => {
          const channel = ev.channel;
          channel.binaryType = 'arraybuffer';
          channel.bufferedAmountLowThreshold = 1024 * 1024;
          entry.channel = channel;
          channel.onmessage = message => {
            let request = null;
            try { request = JSON.parse(message.data); } catch { return; }
            if (request && request.t === 'req') liveServeFile(token, channel, Number(request.i), entry);
          };
        };
        await pc.setRemoteDescription(data);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        await liveSignal(token, 'host', { type: 'answer', sdp: pc.localDescription.sdp });
      } else if (data.type === 'candidate' && entry && entry.pc) {
        await entry.pc.addIceCandidate(data.candidate).catch(() => {});
      }
    } catch (error) {
      console.warn('live signal error', error);
    }
  });
  es.onerror = () => { /* EventSource 自动重连 */ };
  return session;
}
function stopLiveShare(token) {
  const session = state.liveSessions.get(token);
  if (!session) return;
  try { session.es && session.es.close(); } catch {}
  for (const entry of session.peers.values()) { try { entry.pc && entry.pc.close(); } catch {} }
  state.liveSessions.delete(token);
}

function copyText(text) {
  if (navigator.clipboard) {
    navigator.clipboard.writeText(text).then(() => toast('链接已复制')).catch(() => toast(text));
  } else toast(text);
}
$('shareBtn').onclick = () => {
  const localFiles = state.local.filter(file => state.selected.has(String(file._id)));
  const serverFiles = state.server.filter(file => state.selected.has(file.path));
  if (!localFiles.length && !serverFiles.length) return toast('请选择要分享的文件');
  const sources = [
    ...localFiles.map(file => ({
      file,
      meta: { name: file.name, size: file.size, relativePath: file._relativePath || file.webkitRelativePath || '' }
    })),
    ...serverFiles.map(file => ({
      file: null,
      meta: { name: file.name, size: file.size, path: file.path }
    }))
  ];
  const rows = sources.map(source => `<div class="fileitem">
      <div class="thumb">${source.file ? icon('home') : icon('server')}</div>
      <div style="min-width:0"><div class="fname" title="${esc(source.meta.name)}"><span>${esc(source.meta.name)}</span></div>
      <div class="meta">${source.file ? '本机文件 · 待上传到服务器' : '中转目录 · 已就绪'} · ${fmt(source.meta.size)}</div></div></div>`).join('');
  showModal('创建分享', `<div class="hint">链接生成后即保存在服务器上，默认永久有效，直到你手动吊销。<br><b>标准分享（R2）</b>：创建后立即把本机文件传到服务器落盘，传完链接即自包含，之后关闭浏览器、关机都不影响对方下载。<br><b>按需传输（R2）</b>：创建时不上传，对方请求后才传，省流量，但传输那一刻需本应用在线。<br><b>点对点直传（D 类）</b>：文件字节完全不经过服务器、不落盘。同网走 D0 直连；跨网时若管理员开了 STUN，会自动用 D1 打洞直连。本页关闭链接即失效。<br><b>流式中转（R1h）</b>：跨网也能不落盘——接收方点接收时，本页把字节实时推给服务器，服务器边收边转，不写磁盘。要求双方同时在线，断了不能续传。</div>
    <div class="filelist picker-list" style="max-height:200px">${rows}</div>
    <div class="hint" id="shareQuotaHint" hidden></div>
    <div class="field"><label>传输方式</label><select id="shareMode">
      <option value="immediate" selected>标准分享（R2 落盘 · 创建即上传，传完可关闭浏览器）</option>
      <option value="ondemand">按需传输（R2 落盘 · 对方请求后才上传，需应用在线）</option>
      <option value="live">点对点直传（D0/D1 直连 · 不落盘 · 需保持本页打开）</option>
      <option value="stream">流式中转（R1h 经服务器不落盘 · 双方需同时在线，不可续传）</option></select></div>
    <div class="field"><label>访问密码（可选）</label><input id="sharePassword" type="text" placeholder="留空表示无需密码" autocomplete="new-password"></div>
    <div class="field"><label>有效期</label><select id="shareTtl">
      <option value="0" selected>永久有效</option><option value="3600">1 小时</option>
      <option value="86400">1 天</option><option value="604800">7 天</option></select></div>
    <button class="btn primary wide" id="createShareBtn">生成分享链接</button>`);
  { // 普通用户显示分享容量用量（管理员不限，不显示）
    const localBytes = sources.filter(x => x.file).reduce((n, x) => n + (x.meta.size || 0), 0);
    const showQuota = () => {
      const el = $('shareQuotaHint'); const q = state.shareQuota;
      if (!el || state.role === 'admin' || !q || q.exempt) { if (el) el.hidden = true; return; }
      el.hidden = false;
      el.textContent = `分享容量：已用 ${fmt(q.used)} / ${fmt(q.limit)}；本次 R2 落盘需 ${fmt(localBytes)}（直传/流式不占容量，吊销旧分享可释放）`;
    };
    showQuota();
    api('/api/shares').then(data => { state.shareQuota = data.quota || null; showQuota(); }).catch(() => {});
  }
  $('createShareBtn').onclick = async () => {
    const password = $('sharePassword').value.trim();
    const ttlSeconds = Number($('shareTtl').value) || 0;
    const mode = $('shareMode').value;
    const isLive = mode === 'live';
    const isStream = mode === 'stream';
    const immediate = mode === 'immediate';
    const button = $('createShareBtn');
    button.disabled = true;
    try {
      const data = await api('/api/shares', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ files: sources.map(source => source.meta), password, ttlSeconds, kind: isLive ? 'live' : isStream ? 'stream' : 'relay' })
      });
      data.files.forEach((item, index) => {
        const source = sources[index];
        if (!source || !source.file || !item.uploadId) return;
        state.shareFiles.set(item.uploadId, source.file);
        if (source.file._handle) {
          state.shareHandles.set(item.uploadId, source.file._handle);
          store.set(`shareFile:${item.uploadId}`, source.file._handle).catch(() => {});
        }
      });
      if (isLive || isStream) {
        state.liveSources.set(data.token, sources);
        sources.forEach((source, index) => {
          if (source.file) state.liveFiles.set(`${data.token}:${index}`, source.file);
        });
      }
      if (password) state.sharePasswords[data.token] = password;
      state.focusShareToken = data.token;
      state.selected.clear();
      closeModal();
      renderLocal();
      renderServer();
      if (immediate && data.files.some(item => item.uploadId)) {
        await api(`/api/shares/${data.token}/request`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
        }).catch(() => {});
      }
      if (isLive) startLiveShare(data.token);
      if (isStream) startStreamShare(data.token);
      await loadShares();
      showPage('share');
      toast(isLive ? '直传链接已创建，保持本页打开，对方在同一局域网即可点对点接收'
        : isStream ? '流式链接已创建，保持本页打开；对方点接收时会把字节实时推过去（不落盘）'
        : immediate ? '分享已创建，正在上传到中转，完成后可关闭页面' : '分享已创建，对方请求后才会开始上传');
    } catch (error) {
      toast('创建分享失败：' + error.message);
      button.disabled = false;
    }
  };
};

async function putChunk(url, blob, onProgress, task) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.setRequestHeader('x-device-id', DEVICE_ID);
    if (state.sessionToken) xhr.setRequestHeader('x-session-token', state.sessionToken);
    xhr.upload.onprogress = event => { if (event.lengthComputable) onProgress(event.loaded); };
    xhr.onload = () => {
      task._xhr = null;
      (xhr.status >= 200 && xhr.status < 300) ? resolve() : reject(new Error(`上传失败 HTTP ${xhr.status}`));
    };
    xhr.onerror = () => { task._xhr = null; reject(new Error('网络错误')); };
    xhr.onabort = () => { task._xhr = null; reject(new Error('传输已停止')); };
    task._xhr = xhr;
    xhr.send(blob);
  });
}
async function doUpload(task) {
  let uploadId = task.uploadId || '';
  let chunk = 8 * 1024 * 1024;
  let uploaded = new Set();
  if (uploadId) {
    const info = await api(`/api/uploads/${uploadId}`);
    chunk = info.chunkSize || chunk;
    task.peer = info.peer || task.peer || state.self;
    uploaded = new Set(info.chunks || []);
  } else {
    const init = await api('/api/uploads/init', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: task.name, size: task.size, relativePath: task.relativePath })
    });
    uploadId = init.uploadId;
    task.uploadId = uploadId;
    chunk = init.chunkSize;
    task.peer = init.peer || task.peer || state.self;
  }
  const count = Math.ceil(task.size / chunk) || 1;
  let done = 0;
  for (const index of uploaded) {
    done += Math.max(0, Math.min(chunk, task.size - index * chunk));
  }
  if (done) touch(task, done); else renderQueue();
  for (let index = 0; index < count; index++) {
    if (task._stop) throw new Error('传输已停止');
    if (uploaded.has(index)) continue;
    const start = index * chunk;
    const end = Math.min(task.size, start + chunk);
    const blob = task.file.slice(start, end);
    await putChunk(`/api/uploads/${uploadId}/${index}`, blob, loaded => touch(task, done + loaded), task);
    done += end - start;
  }
  const result = await api(`/api/uploads/${uploadId}/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  task.peer = result.peer || task.peer;
  task.resultPath = result.path;
  task.status = 'done';
  task.progress = 100;
  task.doneBytes = task.size;
}
async function writableDir() {
  const handle = state.downloadDir;
  if (!handle) return null;
  try {
    let permission = await handle.queryPermission({ mode: 'readwrite' });
    if (permission === 'prompt') permission = await handle.requestPermission({ mode: 'readwrite' });
    return permission === 'granted' ? handle : null;
  } catch { return null; }
}
async function uniqueFileHandle(dir, name) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let index = 0; index < 500; index++) {
    const candidate = index ? `${stem} (${index})${ext}` : name;
    try { await dir.getFileHandle(candidate); } catch { return dir.getFileHandle(candidate, { create: true }); }
  }
  return dir.getFileHandle(`${stem}-${Date.now()}${ext}`, { create: true });
}
async function doDownload(task) {
  const dir = await writableDir();
  if (!dir) {
    // 手机浏览器没有可写目录时不要整包进内存再模拟点击下载：
    // 内置浏览器会静默丢弃 blob 下载却报成功。改为停在待保存，
    // 由用户点任务里的「另存为」走服务端附件流式下载。
    task.status = 'ready';
    task.progress = 0;
    task.doneBytes = 0;
    toast('点任务里的「另存为」保存到手机');
    renderQueue();
    return;
  }
  const response = await fetch(downloadUrl(task.path), { headers: { 'x-device-id': DEVICE_ID } });
  if (!response.ok) throw new Error(`下载失败 HTTP ${response.status}`);
  const total = Number(response.headers.get('content-length')) || task.size;
  const reader = response.body.getReader();
  task._reader = reader;
  const handle = await uniqueFileHandle(dir, task.name);
  const writer = await handle.createWritable();
  const savedName = handle.name;
  let received = 0;
  task._lastAt = Date.now();
  task._lastBytes = 0;
  try {
    for (;;) {
      if (task._stop) throw new Error('传输已停止');
      const { value, done } = await reader.read();
      if (done) break;
      await writer.write(value);
      received += value.length;
      touch(task, received);
    }
    await writer.close();
  } catch (error) {
    try { await reader.cancel(); } catch {}
    try { await writer.abort(); } catch {}
    throw error;
  }
  task.savedTo = `${dir.name}/${savedName}`;
  const activity = await api('/api/activity').catch(() => null);
  if (activity) { state.self = activity.self; state.activity = activity.devices; renderActivity(); }
  task.status = 'done';
  task.progress = 100;
  task.doneBytes = total;
  toast(`已保存到 ${task.savedTo}`);
}
document.querySelectorAll('[data-qfilter]').forEach(button => {
  button.onclick = () => {
    state.qfilter = button.dataset.qfilter;
    document.querySelectorAll('[data-qfilter]').forEach(item => item.classList.toggle('active', item === button));
    renderQueue();
  };
});

/* ---------- devices ---------- */
function roleBadge(device) {
  if (device.role === 'server') return '<span class="badge blue">服务端</span>';
  if (device.role === 'sharer') return `<span class="badge green">分享方${device.username ? ' · ' + esc(device.username) : ''}</span>`;
  return '<span class="badge">接收方</span>';
}
function scopeBadge(device) {
  if (device.ipScope === 'lan') return '<span class="badge">局域网</span>';
  if (device.ipScope === 'public') return '<span class="badge blue">公网</span>';
  return '';
}
function renderActivity() {
  const devices = state.activity;
  const online = devices.filter(device => device.online && device.role !== 'server').length;
  $('deviceCount').textContent = `${online} 台在线 · 每 3 秒刷新`;
  const selfId = state.self && state.self.id;
  $('deviceList').innerHTML = devices.length ? devices.map(device => {
    const isServer = device.role === 'server';
    const isSelf = device.id === selfId;
    const title = isServer ? '服务端（本服务器）' : `${esc(device.system)} · ${esc(device.browser)}`;
    const actions = isServer ? '<span class="small muted">存储 ' + esc(device.storageDir || '') + '</span>'
      : isSelf ? '<span class="small muted">本机</span>'
      : device.blacklisted
        ? `<button class="btn" data-unblock="${esc(device.id)}">解除拉黑</button><button class="btn danger" data-del-device="${esc(device.id)}">删除</button>`
        : `<button class="btn" data-kick="${esc(device.id)}">踢掉</button><button class="btn danger" data-block="${esc(device.id)}">拉黑</button><button class="btn" data-del-device="${esc(device.id)}">删除</button>`;
    return `<div class="device-row">
      <span class="presence ${device.online ? 'online' : ''}" title="${device.online ? '在线' : '离线'}"></span>
      <div class="device-main"><b>${title}${isSelf && !isServer ? ' <em>本机</em>' : ''}</b>
      <div class="meta">${roleBadge(device)}${scopeBadge(device)}${device.blacklisted ? '<span class="badge red">已拉黑</span>' : ''}</div>
      <div class="meta">${esc(device.deviceType)} · ${esc(device.ip)} · ${device.online ? '在线' : '离线'} · ${icon('up', 11)}${fmt(device.uploaded || 0)} ${icon('down', 11)}${fmt(device.downloaded || 0)}</div></div>
      <div class="device-actions">${actions}</div>
    </div>`;
  }).join('') : '<div class="empty">暂无连接设备</div>';
  wireDeviceActions();
}
function wireDeviceActions() {
  document.querySelectorAll('[data-kick]').forEach(b => b.onclick = async () => {
    try { await api(`/api/devices/${b.dataset.kick}/kick`, { method: 'POST' }); toast('已踢掉该设备'); loadActivity(); } catch (e) { toast(e.message); }
  });
  document.querySelectorAll('[data-block]').forEach(b => b.onclick = async () => {
    if (!confirm('拉黑后该设备无法访问，直到你解除。确定？')) return;
    try { await api(`/api/devices/${b.dataset.block}/blacklist`, { method: 'PUT' }); toast('已拉黑'); loadActivity(); } catch (e) { toast(e.message); }
  });
  document.querySelectorAll('[data-unblock]').forEach(b => b.onclick = async () => {
    try { await api(`/api/devices/${b.dataset.unblock}/blacklist`, { method: 'DELETE' }); toast('已解除拉黑'); loadActivity(); } catch (e) { toast(e.message); }
  });
  document.querySelectorAll('[data-del-device]').forEach(b => b.onclick = async () => {
    if (!confirm('从列表删除该设备？（不影响账号和已建分享）')) return;
    try { await api(`/api/devices/${b.dataset.delDevice}`, { method: 'DELETE' }); toast('已删除'); loadActivity(); } catch (e) { toast(e.message); }
  });
}
let activityBusy = false;
function isAdminUi() { return state.role === 'admin' || !!state.adminToken; }
function applyRoleUi() {
  // 没权限的入口直接不显示（hidden + CSS display:none!important），
  // 不是禁用按钮、不是点进去再拒绝；后端门禁只是兜底。
  const serverVisible = fmCaps('server').visible;
  document.querySelectorAll('.admin-only').forEach(el => { el.hidden = !serverVisible; });
}
async function loadActivity() {
  if (!isAdminUi() || activityBusy) return;
  activityBusy = true;
  try {
    const data = await api('/api/activity');
    state.self = data.self;
    state.activity = data.devices;
    renderActivity();
  } catch {
    $('deviceCount').textContent = '设备数据暂不可用';
  } finally { activityBusy = false; }
}

/* ---------- service ---------- */
async function loadNet() {
  if (!isAdminUi()) return;
  try { state.net = await api('/api/net'); renderConfig(); }
  catch (error) { $('networkUrls').textContent = '访问地址读取失败：' + error.message; }
}
function renderDiskBanner() {
  const el = $('diskBanner');
  if (!el) return;
  const disk = state.config && state.config.disk;
  // 仅管理员看磁盘告警；普通用户不显示磁盘细节（分享被拒时只提示已通知管理员）
  if (!isAdminUi() || !disk || disk.freeBytes === null || (!disk.low && !disk.warning)) { el.hidden = true; return; }
  el.hidden = false;
  el.className = 'disk-banner' + (disk.low ? ' critical' : '');
  el.textContent = disk.low
    ? `磁盘空间告警：剩余 ${fmt(disk.freeBytes)}，已低于整盘保留 ${fmt(disk.reserveBytes)}。新建 R2 分享与上传已被限制，请清理空间。`
    : `磁盘空间提醒：剩余 ${fmt(disk.freeBytes)}，接近整盘保留 ${fmt(disk.reserveBytes)}，跌破后将限制新建 R2 分享与上传。`;
}
async function refreshDiskBanner() {
  if (!isAdminUi()) return;
  try { state.config = await api('/api/config'); renderDiskBanner(); } catch {}
}
function renderConfig() {
  if (!state.config) return;
  renderDiskBanner();
  if (typeof setModeUi === 'function' && state.config.mode) setModeUi(state.config.mode);
  $('storageText').textContent = state.config.storageDir;
  if (!$('storagePathInput').value) $('storagePathInput').value = state.config.storageDir;
  $('adminTokenInput').value = state.adminToken;
  $('portText').textContent = state.config.port;
  $('pidText').textContent = state.net ? state.net.pid : '读取中…';
  const hosts = [location.origin];
  if (state.net) {
    for (const item of state.net.addresses) {
      if (item.internal) continue;
      const ip = item.family === 'IPv6' || item.family === '6' ? `[${item.address}]` : item.address;
      hosts.push(`http://${ip}:${state.net.port}`);
    }
  }
  $('networkUrls').innerHTML = [...new Set(hosts)].map(url => `<div><a href="${esc(url)}" target="_blank" rel="noreferrer">${esc(url)}</a></div>`).join('');
}
async function openServerDirectoryManager(target, opts) {
  try {
    const data = await api(`/api/fs/list?path64=${encode64(target || state.config.storageDir)}`);
    renderServerDirectoryManager(data, opts || {});
  } catch (error) { toast('打开服务器目录失败：' + error.message); }
}
function renderServerDirectoryManager(data, opts = {}) {
  state.serverFs = data;
  const crumbs = data.crumbs.map((crumb, i) => `${i > 1 ? '<span> / </span>' : ''}<button class="btn" data-server-nav="${esc(crumb.path)}">${esc(crumb.name)}</button>`).join('');
  showModal('服务器文件管理器', `<div class="hint">管理员可浏览整个服务器文件系统；文件可下载或复制到共享目录。当前目录共 ${data.entries.length} 项。</div>
    <div class="picker-crumbs">${crumbs}</div>
    <div class="actionbar">${data.parent ? '<button class="btn" id="serverParent">返回上级</button>' : ''}${state.searchReturn && !opts.restoreSearch ? '<button class="btn" id="searchReturn">返回搜索结果</button>' : ''}<span class="small muted current-path">当前：${esc(data.path)}</span></div>
    <div class="fs-toolbar fs-search-row">
      <input type="search" id="fsSearch" placeholder="搜索当前目录，支持通配符 *.log / a?c">
      <button class="btn primary" id="fsConfirm" type="button">确认</button>
      <button class="btn" id="fsToggleTools" type="button" aria-expanded="false">筛选</button>
    </div>
    <div class="fs-toolbar fs-tools-row" id="fsTools" hidden>
      <select id="fsFilter" aria-label="筛选"><option value="all" ${state.fsFilter === 'all' || !state.fsFilter ? 'selected' : ''}>全部</option><option value="dir" ${state.fsFilter === 'dir' ? 'selected' : ''}>只看文件夹</option><option value="file" ${state.fsFilter === 'file' ? 'selected' : ''}>只看文件</option></select>
      <label class="toggle-chip"><input type="checkbox" id="fsShowHidden" ${state.fsShowHidden ? 'checked' : ''}>显示隐藏</label>
      <label class="toggle-chip"><input type="checkbox" id="fsRecursive" ${state.fsRecursive ? 'checked' : ''}>跨目录搜索</label>
      <select id="fsSort" aria-label="排序" title="排序：默认（相关度）/名称/大小/类型/时间">${fmSortOptionsHtml(state.fsSort)}</select>
    </div>
    <div id="idxTools" hidden>
      <div class="fs-toolbar fs-tools-row">
        <select id="idxMode" aria-label="搜索模式"><option value="all">全能（名/路径+内容）</option><option value="substring">子串（名/路径）</option><option value="glob">通配符</option><option value="regex">正则</option><option value="content">仅搜内容</option></select>
        <select id="idxMatchFilter" aria-label="命中过滤"><option value="all">全部命中</option><option value="name">文件名命中</option><option value="content">内容命中</option></select>
        <button class="btn" id="idxRefresh" type="button" title="强制刷新索引">刷新</button>
      </div>
      <div class="fs-toolbar fs-tools-row">
        <label class="toggle-chip"><input type="checkbox" id="idxHidden" checked>含隐藏</label>
        <label class="toggle-chip"><input type="checkbox" id="idxCase">大小写</label>
        <label class="toggle-chip" title="深扫依赖目录（仅文件名）"><input type="checkbox" id="idxHeavy">深扫依赖</label>
        <label class="toggle-chip" title="勾选需二次鉴权；取消即锁定"><input type="checkbox" id="idxSensitive">敏感内容</label>
      </div>
      <div class="fs-toolbar fs-tools-row">
        <input type="search" id="idxLocalFilter" placeholder="二次过滤词（在已搜结果中本地再筛）">
      </div>
    </div>
    <div class="hint" id="idxStatus"></div>
    <div class="hint" id="fsCounts"></div>
    <div id="serverPickerList" class="filelist picker-list"></div>
    <button class="btn primary wide" id="serverChoose">${state.fsPickFor ? '移动到此目录' : '选择当前目录为共享目录'}</button>`, true);
  if (opts.highlightPath) {
    state.fsFilter = 'all';
    if ((opts.highlightPath.split('/').pop() || '').startsWith('.')) state.fsShowHidden = true;
  }
  document.querySelectorAll('[data-server-nav]').forEach(button => { button.onclick = () => openServerDirectoryManager(button.dataset.serverNav); });
  const searchReturnBtn = $('searchReturn');
  if (searchReturnBtn) searchReturnBtn.onclick = () => {
    const snap = state.searchReturn; state.searchReturn = null;
    if (snap) openServerDirectoryManager(snap.rootPath, { restoreSearch: snap });
  };
  // 两种搜索（索引/跨目录）共用返回机制，靠 snap.type 区分恢复哪份结果
  const saveSearchReturn = (snap) => { state.searchReturn = snap; };
  const jumpFromSearch = (target, isDir) => {
    openServerDirectoryManager(isDir ? target : (target.slice(0, target.lastIndexOf('/')) || '/'),
      isDir ? {} : { highlightPath: target });
  };
  const highlight = (text, q) => {
    const safe = esc(text);
    if (!q || /[*?\\^$|()[\]{}]/.test(q)) return safe;
    const i = safe.toLowerCase().indexOf(esc(q).toLowerCase());
    return i < 0 ? safe : safe.slice(0, i) + '<mark>' + safe.slice(i, i + esc(q).length) + '</mark>' + safe.slice(i + esc(q).length);
  };
  let fsResults = [], fsCounts = null, fsTruncated = false, fsSeq = 0;
  const sortEntries = (list, get) => {
    const sort = $('fsSort').value;
    if (sort === 'default') return list;
    const ext = n => (n.includes('.') ? n.split('.').pop().toLowerCase() : '');
    return [...list].sort((a, b) => {
      const x = get(a), y = get(b);
      if (sort === 'size') return (y.size || 0) - (x.size || 0);
      if (sort === 'time') return (y.mtime || 0) - (x.mtime || 0);
      if (sort === 'type') return ((y.isDir ? 1 : 0) - (x.isDir ? 1 : 0)) || ext(x.name).localeCompare(ext(y.name)) || x.name.localeCompare(y.name, 'zh-CN');
      return x.name.localeCompare(y.name, 'zh-CN');
    });
  };
  const renderFsResults = () => {
    const q = $('fsSearch').value;
    $('fsCounts').textContent = fsCounts
      ? `跨目录搜索：${fsCounts.dirs} 个文件夹 / ${fsCounts.files} 个文件${fsTruncated ? '（结果过多，只显示前 500）' : ''}` : '';
    $('serverPickerList').innerHTML = sortEntries(fsResults, e => e).map(entry => {
      const parent = entry.path.slice(0, entry.path.lastIndexOf('/')) || '/';
      return fmRow(entry, 'search', {
        rowClass: 'picker-item idx-result',
        rowAttrs: `data-fs-jump="${esc(entry.path)}" data-fs-isdir="${entry.isDir ? 1 : 0}"`,
        title: entry.isDir ? '点击进入目录' : '点击跳转到所在目录',
        nameHtml: highlight(entry.name, q),
        metaHtml: `<div class="meta">${esc(entry.path)} · ${entry.isDir ? '目录' : fmt(entry.size || 0)}</div>`
          + (entry.isDir ? '' : `<div class="meta">所在目录：${esc(parent)}</div>`),
        buttonsHtml: entry.isDir || entry.special ? '' : `<div class="filebuttons">${fsDownloadBtn(entry.path)}</div>`
      });
    }).join('') || '<div class="empty">没有找到</div>';
    document.querySelectorAll('[data-fs-jump]').forEach(row => { row.onclick = () => {
      saveSearchReturn({ type: 'fs', rootPath: data.path, q: $('fsSearch').value, recursive: true,
        filter: $('fsFilter').value, sort: $('fsSort').value, showHidden: state.fsShowHidden,
        results: fsResults, counts: fsCounts, truncated: fsTruncated,
        scrollTop: $('serverPickerList').scrollTop });
      jumpFromSearch(row.dataset.fsJump, row.dataset.fsIsdir === '1');
    }; });
    wireFsDetail($('serverPickerList'));
    wireFsDownload($('serverPickerList'));
    enableLongNames($('serverPickerList'));
  };
  if (data.parent) $('serverParent').onclick = () => openServerDirectoryManager(data.parent);
  const drawRows = async () => {
    const q = $('fsSearch').value;
    if ($('fsRecursive').checked && q) {
      const seq = ++fsSeq;
      try {
        const r = await api(`/api/fs/search?path64=${encode64(data.path)}&q64=${encode64(q)}`);
        if (seq !== fsSeq) return; // 旧请求结果丢弃
        fsResults = r.results; fsCounts = r.counts; fsTruncated = !!r.truncated;
        renderFsResults();
      } catch (e) { if (seq === fsSeq) toast('搜索失败：' + e.message); }
      return;
    }
    const filter = $('fsFilter').value;
    const sort = $('fsSort').value;
    let entries = data.entries.filter(e => (state.fsShowHidden || !e.name.startsWith('.')) && globMatch(q, e.name) && (filter === 'all' || (filter === 'dir') === !!e.isDir));
    entries = sort === 'default'
      ? [...entries].sort((x, y) => x.name.localeCompare(y.name, 'zh-CN'))
      : sortEntries(entries, e => e);
    $('fsCounts').textContent = `当前目录：${entries.filter(e => e.isDir).length} 个文件夹 / ${entries.filter(e => !e.isDir).length} 个文件`;
    $('serverPickerList').innerHTML = entries.map(entry => fmRow(entry, 'server', {
      rowClass: 'picker-item' + (opts.highlightPath === entry.path ? ' idx-highlight' : ''),
      rowAttrs: `data-entry-path="${esc(entry.path)}"` + (entry.isDir ? ` data-folder-row="${esc(entry.path)}"` : ''),
      title: entry.isDir ? '点击进入目录' : undefined,
      metaHtml: entry.isDir
        ? `<div class="meta">服务器文件夹 · 内含 ${entry.childDirs ?? 0} 个文件夹 / ${entry.childFiles ?? 0} 个文件</div>`
        : `<div class="meta">${fmt(entry.size || 0)}</div>`
    })).join('') || '<div class="empty">没有符合条件的项目</div>';
    wireFmRows($('serverPickerList'), { onOpen: (path) => openServerDirectoryManager(path) });
    document.querySelectorAll('[data-fs-copy]').forEach(button => {
      button.onclick = async () => {
        const from = button.dataset.fsCopy;
        try {
          const r = await api('/api/fs/transfer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from, toDir: state.config.storageDir, mode: 'copy' }) });
          toast(`已复制到共享目录：${r.dest.split('/').pop()}`);
          loadServer();
        } catch (error) { toast('操作失败：' + error.message); }
      };
    });
    document.querySelectorAll('[data-folder-row]').forEach(row => {
      row.onclick = event => {
        if (event.target.closest('[data-server-open]')) return; // 文件夹名点击已处理，避免重复打开
        openServerDirectoryManager(row.dataset.folderRow);
      };
    });
    wireFsDetail($('serverPickerList'));
    wireFsDownload($('serverPickerList'));
    enableLongNames($('serverPickerList'));
  };
  $('fsSearch').oninput = drawRows;
  $('fsFilter').onchange = () => { state.fsFilter = $('fsFilter').value; drawRows(); };
  $('fsSort').onchange = () => { state.fsSort = $('fsSort').value; if (!$('idxTools').hidden && idxResults.length) renderIdx(); else drawRows(); };
  $('fsShowHidden').onchange = () => { state.fsShowHidden = $('fsShowHidden').checked; drawRows(); };
  $('fsRecursive').onchange = () => { state.fsRecursive = $('fsRecursive').checked; drawRows(); };
  $('fsToggleTools').onclick = () => { const t = $('fsTools'); t.hidden = !t.hidden; $('idxTools').hidden = t.hidden; $('fsToggleTools').classList.toggle('active', !t.hidden); $('fsToggleTools').setAttribute('aria-expanded', String(!t.hidden)); };

  // ---- 索引搜索 ----
  state.idxSensitive = false; state.reauthPw = null; // 每次打开管理器敏感开关重置为关并锁定
  let idxAbort = null, idxTimer = null, idxResults = [], idxShown = 100, idxMeta = null;
  const idxCache = state.idxCache || (state.idxCache = new Map());
  const renderIdx = () => {
    const mf = $('idxMatchFilter').value, lf = $('idxLocalFilter').value.toLowerCase();
    let list = idxResults.filter(it => (mf === 'all' || it.matched_by === mf)
      && (!lf || it.path.toLowerCase().includes(lf) || (it.snippet || '').toLowerCase().includes(lf)));
    list = sortEntries(list, it => ({ name: it.name, size: it.size, mtime: it.mtime, isDir: !!it.is_dir }));
    const q = $('fsSearch').value;
    $('serverPickerList').innerHTML = list.slice(0, idxShown).map(it => fmRow(
      { ...it, isDir: !!it.is_dir }, 'search', {
        rowClass: 'picker-item idx-result',
        rowAttrs: `data-idx-jump="${esc(it.path)}" data-idx-isdir="${it.is_dir ? 1 : 0}"`,
        title: it.is_dir ? '点击进入目录' : '点击跳转到所在目录',
        nameHtml: highlight(it.name, q),
        metaHtml: `<div class="meta">${esc(it.path)} · ${it.is_dir ? '目录' : fmt(it.size)} · ${it.matched_by === 'name' ? '文件名命中' : '内容命中'}${it.sensitive ? ' · 敏感' : ''}${it.heavy ? ' · 依赖目录' : ''}</div>`
          + (it.snippet ? `<div class="meta">${highlight(it.snippet, q)}</div>` : (it.sensitive && !it.is_dir && !state.idxSensitive ? '<div class="meta">需二次鉴权看内容</div>' : '')),
        buttonsHtml: it.is_dir ? '' : `<div class="filebuttons">${fsDownloadBtn(it.path)}</div>`
      })).join('')
      || '<div class="empty">没有找到</div>';
    if (list.length > idxShown) $('serverPickerList').innerHTML += '<button class="btn wide" id="idxMore">加载更多</button>';
    const more = $('idxMore'); if (more) more.onclick = () => { idxShown += 100; renderIdx(); };
    document.querySelectorAll('[data-idx-jump]').forEach(row => { row.onclick = () => {
      // 保存搜索现场，跳转后可原样返回（不重新查询）
      saveSearchReturn({ type: 'idx', rootPath: data.path, q: $('fsSearch').value, mode: $('idxMode').value,
        case: $('idxCase').checked, hidden: $('idxHidden').checked, heavy: $('idxHeavy').checked,
        sensitive: state.idxSensitive, matchFilter: $('idxMatchFilter').value,
        localFilter: $('idxLocalFilter').value, sort: $('fsSort').value,
        shown: idxShown, results: idxResults, meta: idxMeta,
        scrollTop: $('serverPickerList').scrollTop });
      jumpFromSearch(row.dataset.idxJump, row.dataset.idxIsdir === '1');
    }; });
    wireFsDetail($('serverPickerList'));
    wireFsDownload($('serverPickerList'));
    if (idxMeta) $('idxStatus').textContent = `索引搜索：共 ${idxMeta.total_matched} 条 · ${idxMeta.from_cache ? '缓存命中' : '实时查询'} · 同步 ${idxMeta.sync_info ? idxMeta.sync_info.sync_ms + 'ms' : '跳过'} · 查询 ${idxMeta.query_ms}ms`;
    enableLongNames($('serverPickerList'));
  };
  const runIdxSearch = async (force) => {
    const q = $('fsSearch').value;
    if (!q) { drawRows(); return; }
    const params = { root: data.path, q, mode: $('idxMode').value, case: $('idxCase').checked,
      hidden: $('idxHidden').checked, heavy: $('idxHeavy').checked, sensitive: state.idxSensitive };
    const cacheKey = JSON.stringify(params);
    if (!force && idxCache.has(cacheKey) && Date.now() - idxCache.get(cacheKey).at < 60000) {
      const c = idxCache.get(cacheKey).data; idxResults = c.items; idxMeta = { ...c, from_cache: true }; idxShown = 100; renderIdx(); return;
    }
    if (idxAbort) idxAbort.abort();
    idxAbort = new AbortController();
    const qs = new URLSearchParams({ root64: encode64(params.root), q64: encode64(q), mode: params.mode,
      case_sensitive: params.case ? 1 : 0, include_hidden: params.hidden ? 1 : 0,
      include_heavy_dirs: params.heavy ? 1 : 0, include_sensitive: params.sensitive ? 1 : 0,
      force_refresh: force ? 1 : 0, limit: 500 });
    try {
      const headers = {};
      if (params.sensitive && state.reauthPw) headers['x-reauth-password'] = state.reauthPw;
      const r = await api('/api/search?' + qs, { signal: idxAbort.signal, headers });
      idxResults = r.items; idxMeta = r; idxShown = 100;
      idxCache.set(cacheKey, { at: Date.now(), data: r });
      renderIdx();
    } catch (e) {
      if (e.name === 'AbortError') return;
      if (e.needReauth) { state.idxSensitive = false; $('idxSensitive').checked = false; toast('需要二次鉴权，敏感开关已关闭'); return; }
      toast('搜索失败：' + e.message);
    }
  };
  const debouncedIdx = () => { clearTimeout(idxTimer); idxTimer = setTimeout(() => runIdxSearch(false), 250); };
  let lastConfirmAt = 0;
  const confirmSearch = () => {
    const now = Date.now();
    if (now - lastConfirmAt < 350) return;
    lastConfirmAt = now;
    const useIdx = !$('idxTools').hidden;
    clearTimeout(idxTimer);
    if (useIdx) runIdxSearch(false); else drawRows();
    $('fsTools').hidden = true; $('idxTools').hidden = true;
    $('fsToggleTools').classList.remove('active');
    $('fsToggleTools').setAttribute('aria-expanded', 'false');
  };
  $('fsConfirm').onclick = confirmSearch;
  $('fsSearch').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); confirmSearch(); }
  });
  $('fsSearch').addEventListener('search', confirmSearch);
  $('fsSearch').oninput = () => { if ($('idxMode').value && !$('idxTools').hidden) debouncedIdx(); else drawRows(); };
  ['idxMode','idxCase','idxHidden','idxHeavy'].forEach(id => { $(id).onchange = debouncedIdx; });
  $('idxMatchFilter').onchange = renderIdx;
  $('idxLocalFilter').oninput = renderIdx;
  $('idxRefresh').onclick = () => runIdxSearch(true);
  $('idxSensitive').onchange = async () => {
    if (!$('idxSensitive').checked) { state.idxSensitive = false; state.reauthPw = null; toast('已锁定'); debouncedIdx(); return; }
    if (state.reauthPw) { state.idxSensitive = true; debouncedIdx(); return; }
    const pw = prompt('输入二次鉴权口令以开启敏感内容搜索');
    if (!pw) { $('idxSensitive').checked = false; return; }
    try {
      await api('/api/search/reauth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: pw }) });
      state.reauthPw = pw; state.idxSensitive = true; toast('二次鉴权通过'); debouncedIdx();
    } catch (e) { $('idxSensitive').checked = false; state.idxSensitive = false; toast('二次鉴权失败，开关保持关闭'); }
  };
  if (opts.restoreSearch && opts.restoreSearch.type === 'fs') {
    const snap = opts.restoreSearch;
    $('fsSearch').value = snap.q;
    $('fsRecursive').checked = true; state.fsRecursive = true;
    $('fsFilter').value = snap.filter; state.fsFilter = snap.filter;
    $('fsSort').value = ['default','name','size','type','time'].includes(snap.sort) ? snap.sort : 'default'; state.fsSort = $('fsSort').value;
    $('fsShowHidden').checked = snap.showHidden; state.fsShowHidden = snap.showHidden;
    // 保持工具栏折叠：选择已恢复在控件/state 中，继续输入仍走跨目录搜索
    $('fsTools').hidden = true; $('idxTools').hidden = true; $('fsToggleTools').classList.remove('active'); $('fsToggleTools').setAttribute('aria-expanded', 'false');
    fsResults = snap.results; fsCounts = snap.counts; fsTruncated = snap.truncated;
    renderFsResults(); // 直接渲染已存结果，不重新查询
    requestAnimationFrame(() => { $('serverPickerList').scrollTop = snap.scrollTop || 0; });
  } else if (opts.restoreSearch && opts.restoreSearch.type === 'idx') {
    const snap = opts.restoreSearch;
    $('fsSearch').value = snap.q; $('idxMode').value = snap.mode;
    $('idxCase').checked = snap.case; $('idxHidden').checked = snap.hidden;
    $('idxHeavy').checked = snap.heavy; $('idxSensitive').checked = snap.sensitive;
    state.idxSensitive = snap.sensitive;
    $('idxMatchFilter').value = snap.matchFilter; $('idxLocalFilter').value = snap.localFilter;
    $('fsSort').value = snap.sort === 'mtime' ? 'time' : (snap.sort || 'default'); state.fsSort = $('fsSort').value;
    $('fsTools').hidden = false; $('idxTools').hidden = false; $('fsToggleTools').classList.add('active'); $('fsToggleTools').setAttribute('aria-expanded', 'true');
    idxResults = snap.results; idxMeta = snap.meta; idxShown = snap.shown;
    renderIdx();
    requestAnimationFrame(() => { $('serverPickerList').scrollTop = snap.scrollTop || 0; });
  } else {
    drawRows();
    if (opts.highlightPath) requestAnimationFrame(() => {
      document.querySelectorAll('[data-entry-path]').forEach(el => {
        if (el.dataset.entryPath === opts.highlightPath) el.scrollIntoView({ block: 'center' });
      });
    });
  }
  $('serverChoose').onclick = async () => {
    if (state.fsPickFor) {
      const rels = state.fsPickFor; state.fsPickFor = null;
      let done = 0;
      for (const rel of rels) {
        try {
          await api('/api/fs/transfer', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: state.config.storageDir.replace(/\/+$/, '') + '/' + rel, toDir: data.path, mode: 'move' }) });
          done++;
        } catch (error) { toast(`移动失败 ${rel}：` + error.message); }
      }
      closeModal();
      if (done) toast(`已移出 ${done} 个文件到 ${data.path}`);
      state.selected.clear();
      loadServer();
      return;
    }
    $('storagePathInput').value = data.path;
    closeModal();
    toast('目录已选择，请点击“保存共享目录”应用');
  };
}
$('browseStoragePath').onclick = () => { state.fsPickFor = null; openServerDirectoryManager($('storagePathInput').value || state.config.storageDir); };
$('moveOutBtn').onclick = () => {
  const rels = state.server.filter(file => state.selected.has(file.path)).map(file => file.path);
  if (!rels.length) return toast('请选择共享目录中的文件');
  state.fsPickFor = rels;
  openServerDirectoryManager('/');
};
$('saveStoragePath').onclick = async () => {
  const target = $('storagePathInput').value.trim();
  if (!target) return toast('请先选择目录');
  try {
    const data = await api('/api/config/storage', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: target }) });
    state.config.storageDir = data.storageDir;
    state.selected.clear();
    await loadNet();
    renderConfig();
    loadServer();
    toast('共享目录已切换');
  } catch (error) { toast('保存失败：' + error.message); }
};
$('saveAdminToken').onclick = async () => {
  state.adminToken = $('adminTokenInput').value.trim();
  sessionStorage.setItem('adminToken', state.adminToken);
  toast('管理员令牌已保存到当前浏览器会话');
  applyRoleUi();
  await refreshAdminPanel();
};

/* ---------- 管理控制台：模式 / 审批 / 邮件 ---------- */
let adminSummary = null;
function setModeUi(mode) {
  const isPublic = mode === 'public';
  $('modeLan').classList.toggle('primary', !isPublic);
  $('modePublic').classList.toggle('primary', isPublic);
  $('modeHint').textContent = isPublic
    ? '公网版：注册需邮箱验证码 + 管理员审批；激活后可直连公网。'
    : '局域网版：注册后管理员本地审批即可激活，无需邮件。';
  $('adminModeBadge').textContent = isPublic ? '公网版' : '局域网版';
  $('adminModeBadge').className = 'badge ' + (isPublic ? 'blue' : 'green');
}
function renderPendingUsers(summary) {
  const pending = (summary.users || []).filter(u => u.status === 'pending');
  $('pendingUsers').innerHTML = pending.length
    ? pending.map(u => `<div class="fileitem" style="margin-top:6px">
        <div style="min-width:0;flex:1">
          <div class="fname"><span>${esc(u.username)}</span></div>
          <div class="meta">${u.email ? '邮箱 ' + esc(u.email) + (u.emailVerified ? ' · 已验证' : ' · 未验证') : '局域网注册 · 无邮箱'}</div>
        </div>
        <button class="btn green" data-approve="${esc(u.username)}">通过</button>
        <button class="btn red" data-reject="${esc(u.username)}">驳回</button>
      </div>`).join('')
    : '<div class="empty">暂无待审批注册</div>';
  document.querySelectorAll('[data-approve]').forEach(b => b.onclick = () => reviewUser(b.dataset.approve, 'approve'));
  document.querySelectorAll('[data-reject]').forEach(b => b.onclick = () => reviewUser(b.dataset.reject, 'reject'));
}
function renderP2pConfig(summary) {
  const stun = (summary.p2p && summary.p2p.stun) || {};
  $('stunEnabled').checked = !!stun.enabled;
  const raw = stun.rawUrls || stun.urls || [];
  $('stunUrls').value = (Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/)).filter(Boolean).join('\n');
  $('stunProbeResult').textContent = '';
  renderTurnConfig(summary.p2p && summary.p2p.turn);
}
function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024 * 1024) return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB';
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
  return n + ' B';
}
function renderTurnConfig(turn) {
  const cfg = turn || {};
  $('turnEnabled').checked = !!cfg.enabled;
  const raw = cfg.rawUrls || cfg.urls || [];
  $('turnUrls').value = (Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/)).filter(Boolean).join('\n');
  $('turnSecret').value = cfg.secretSet ? '********' : '';
  $('turnUser').value = cfg.usernameSet ? '********' : '';
  $('turnCred').value = cfg.usernameSet ? '********' : '';
  $('turnTtl').value = Number(cfg.ttlSeconds) || 600;
  const limits = cfg.limits || {};
  $('turnSessionMB').value = Number(limits.sessionMB) || 0;
  $('turnConcurrent').value = Number(limits.concurrent) || 3;
  $('turnRateKBps').value = Number(limits.rateKBps) || 0;
  $('turnProbeResult').textContent = '';
  const usage = cfg.usage || {};
  const modeText = cfg.mode === 'secret' ? '短时凭据（coturn REST）' : (cfg.mode === 'fixed' ? '固定账号' : '未配置凭据');
  $('turnUsage').textContent = cfg.enabled
    ? `当前中继会话 ${cfg.active || 0} / ${cfg.concurrent || 0} 路 · 今日中继流量 ${fmtBytes(usage.bytes)} · 今日会话 ${usage.sessions || 0} · ${modeText}`
    : 'TURN 未开启：点对点分享只走 D0（可加 D1），跨网请用 R2 / R1h。';
}
function parseTurnUrls() {
  return $('turnUrls').value.split(/[\s,]+/).map(item => item.trim()).filter(item => /^turns?:[^\s]+$/i.test(item));
}
async function saveTurnConfig() {
  const urls = parseTurnUrls();
  const payload = {
    turn: {
      enabled: $('turnEnabled').checked, urls,
      ttlSeconds: Number($('turnTtl').value) || 600,
      limits: {
        sessionMB: Number($('turnSessionMB').value) || 0,
        concurrent: Number($('turnConcurrent').value) || 3,
        rateKBps: Number($('turnRateKBps').value) || 0
      }
    }
  };
  if ($('turnEnabled').checked && !urls.length) return toast('开启 TURN 需至少填写一条 turn: 地址');
  const secret = $('turnSecret').value.trim();
  if (secret && secret !== '********') payload.turn.secret = secret;
  const user = $('turnUser').value.trim();
  if (user && user !== '********') payload.turn.username = user;
  const cred = $('turnCred').value.trim();
  if (cred && cred !== '********') payload.turn.credential = cred;
  try {
    const data = await api('/api/admin/p2p', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload)
    });
    renderP2pConfig(data);
    toast($('turnEnabled').checked ? '已开启 R1t 中继（TURN）' : '已关闭 TURN，点对点分享不再走中继');
  } catch (error) {
    toast('保存失败：' + error.message);
  }
}
// 自检：向服务端要一条临时凭据，强制 iceTransportPolicy=relay，能采到 relay 候选就说明 coturn 真的可用。
async function probeTurn() {
  const out = $('turnProbeResult');
  out.textContent = '正在申请中继通道…';
  let data = null;
  try {
    data = await api('/api/admin/p2p/turn-probe', { method: 'POST' });
  } catch (error) {
    out.innerHTML = icon('warn', 13) + ' ' + esc(error.message);
    return;
  }
  const pc = new RTCPeerConnection({ iceServers: data.iceServers, iceTransportPolicy: 'relay' });
  let relay = null;
  try {
    pc.createDataChannel('probe');
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 10000);
      pc.onicecandidate = event => {
        if (!event.candidate) { clearTimeout(timer); resolve(); return; }
        if (!relay && event.candidate.type === 'relay') relay = event.candidate;
      };
      pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => { clearTimeout(timer); resolve(); });
    });
  } finally {
    try { pc.close(); } catch {}
  }
  out.textContent = relay
    ? `TURN 可用：中继地址 ${relay.address}:${relay.port}（R1t 兜底通路就绪）`
    : '未分配到 relay 候选：coturn 未运行、密钥不匹配、或 3478/5349 端口未放行。';
}
function parseStunUrls() {
  return $('stunUrls').value.split(/[\s,]+/).map(item => item.trim()).filter(item => /^stuns?:[^\s]+$/i.test(item));
}
async function saveStunConfig() {
  const urls = parseStunUrls();
  if ($('stunEnabled').checked && !urls.length) return toast('开启 STUN 需至少填写一条 stun: 地址');
  try {
    const data = await api('/api/admin/p2p', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: $('stunEnabled').checked, urls })
    });
    renderP2pConfig(data);
    toast($('stunEnabled').checked ? '已开启 D1 打洞直连（STUN）' : '已关闭 STUN，点对点分享只走 D0');
  } catch (error) {
    toast('保存失败：' + error.message);
  }
}
// 自检：用填写的 STUN 起一个探测连接，能采到 srflx 候选就说明 STUN 真的可用。
async function probeStun() {
  const out = $('stunProbeResult');
  const urls = parseStunUrls();
  if (!urls.length) { out.textContent = '请先填写至少一条 stun: 地址'; return; }
  out.textContent = '正在探测…';
  const pc = new RTCPeerConnection({ iceServers: [{ urls }] });
  let found = null;
  try {
    pc.createDataChannel('probe');
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 8000);
      pc.onicecandidate = event => {
        if (!event.candidate) { clearTimeout(timer); resolve(); return; }
        if (!found && (event.candidate.type === 'srflx' || event.candidate.type === 'prflx')) found = event.candidate;
      };
      pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => { clearTimeout(timer); resolve(); });
    });
  } finally {
    try { pc.close(); } catch {}
  }
  out.textContent = found
    ? `STUN 可用：已采到公网映射 ${found.address}:${found.port}（D1 打洞可用）`
    : '未采到 srflx 候选：STUN 地址可能失效，或本地网络拦截了 3478/UDP。';
}
function renderMailConfig(summary) {
  const mail = summary.mail || {};
  $('mailEnabled').checked = !!mail.enabled;
  $('mailProvider').value = mail.provider || '';
  $('mailFrom').value = mail.from || '';
  $('mailApiKey').value = mail.apiKeySet ? '********' : '';
  $('smtpHost').value = mail.smtp ? (mail.smtp.host || '') : '';
  $('smtpPort').value = mail.smtp ? (mail.smtp.port || 587) : 587;
  $('smtpUser').value = mail.smtp && mail.smtp.userSet ? '********' : '';
  $('smtpPass').value = mail.smtp && mail.smtp.passSet ? '********' : '';
  $('smtpSecure').checked = !!(mail.smtp && mail.smtp.secure);
  toggleMailFields();
}
function toggleMailFields() {
  const p = $('mailProvider').value;
  $('resendFields').hidden = p !== 'resend';
  $('smtpFields').hidden = p !== 'smtp';
}
function fmtDate(ts) { if (!ts) return '—'; try { return new Date(ts).toLocaleString(); } catch { return '—'; } }
async function loadRetained() {
  try {
    const data = await api('/api/admin/retained');
    const days = Number(data.retainDays) || 7;
    $('retainDays').value = days;
    const box = $('retainedList');
    const list = data.shares || [];
    if (!list.length) {
      box.innerHTML = '<div class="small muted" style="padding:8px">留存区为空</div>';
      return;
    }
    box.innerHTML = list.map(s => {
      const names = (s.files || []).map(f => esc(f.name)).join('、');
      const reason = s.reason === 'revoked' ? '手动吊销' : '到期过期';
      const gone = s.retainUntil && Date.now() > s.retainUntil;
      return `<div class="file-item" style="flex-direction:column;align-items:stretch;gap:6px">
        <div class="row spread"><span class="small"><b>${names || '（无文件）'}</b></span><span class="badge">${reason}</span></div>
        <div class="small muted">原主人：${esc(s.owner || '—')} ｜ 留存至：${fmtDate(s.retainUntil)}${gone ? '（即将清理）' : ''}${s.hadPassword ? ' ｜ 原带密码' : ''}</div>
        <div class="row">
          <button class="btn primary" data-restore="${esc(s.token)}">恢复为新分享</button>
          <button class="btn danger" data-purge="${esc(s.token)}">永久删除</button>
        </div>
      </div>`;
    }).join('');
  } catch (error) {
    $('retainedList').innerHTML = `<div class="small muted" style="padding:8px">加载失败：${esc(error.message)}</div>`;
  }
}
let adminEventSource = null;
function connectAdminEvents() {
  if (adminEventSource) return; // 已连接，EventSource 自带重连
  if (state.role !== 'admin') return; // SSE 走 HttpOnly Cookie，仅管理员会话
  const url = '/api/admin/events';
  try {
    adminEventSource = new EventSource(url);
    adminEventSource.addEventListener('pending', (e) => {
      let info = {};
      try { info = JSON.parse(e.data); } catch {}
      const u = info.user || {};
      const label = u.email ? `${u.username}（${u.email}）` : u.username;
      toast(`新注册待审批：${label || '有人注册'}`);
      try { if (typeof notifyApproval === 'function') notifyApproval(label); } catch {}
      refreshAdminPanel();
    });
    adminEventSource.addEventListener('reviewed', () => refreshAdminPanel());
    adminEventSource.onerror = () => { /* EventSource 自动重连，不打断审批 */ };
  } catch (error) {
    console.warn('实时通道不可用，退回手动刷新', error);
  }
}

async function refreshAdminPanel() {
  try {
    const summary = await api('/api/admin/summary');
    adminSummary = summary;
    setModeUi(summary.mode);
    renderPendingUsers(summary);
    renderMailConfig(summary);
    renderP2pConfig(summary);
    if (summary.retainDays) $('retainDays').value = summary.retainDays;
    loadRetained();
    $('adminPanel').hidden = false;
    connectAdminEvents();
  } catch (error) {
    $('adminPanel').hidden = true;
    $('adminModeBadge').textContent = '需管理员令牌';
    toast('管理面板加载失败：' + error.message);
  }
}
async function reviewUser(username, action) {
  try {
    await api(`/api/admin/users/${encodeURIComponent(username)}/${action}`, { method: 'POST' });
    toast(action === 'approve' ? `已通过 ${username}` : `已驳回 ${username}`);
    await refreshAdminPanel();
  } catch (error) { toast('操作失败：' + error.message); }
}
async function switchMode(mode) {
  try {
    const data = await api('/api/admin/mode', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode }) });
    setModeUi(data.mode);
    if (state.config) state.config.mode = data.mode;
    if (state.config) state.config.emailRequired = data.mode === 'public';
    toast(data.mode === 'public' ? '已切换为公网版：注册需邮箱验证码' : '已切换为局域网版：仅本地审批');
  } catch (error) { toast('切换失败：' + error.message); }
}
$('adminRefresh').onclick = refreshAdminPanel;
$('modeLan').onclick = () => switchMode('lan');
$('modePublic').onclick = () => switchMode('public');
$('retentionRefresh').onclick = loadRetained;
$('stunSave').onclick = saveStunConfig;
$('stunProbe').onclick = probeStun;
$('turnSave').onclick = saveTurnConfig;
$('turnProbe').onclick = probeTurn;
$('retainDaysSave').onclick = async () => {
  const days = Number($('retainDays').value) || 7;
  try {
    await api('/api/admin/retained/retention', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ retainDays: days }) });
    toast(`留存天数已设为 ${days} 天`);
    await loadRetained();
  } catch (error) { toast('保存失败：' + error.message); }
};
$('retainedList').addEventListener('click', async (e) => {
  const restoreBtn = e.target.closest('[data-restore]');
  const purgeBtn = e.target.closest('[data-purge]');
  if (restoreBtn) {
    const token = restoreBtn.dataset.restore;
    const password = prompt('给新分享设置访问密码（留空则无密码）：', '');
    if (password === null) return;
    const ttlRaw = prompt('新链接有效期天数（0 = 永久）：', '7');
    if (ttlRaw === null) return;
    const ttl = Math.max(0, Number(ttlRaw) || 0);
    try {
      const data = await api('/api/admin/retained/restore', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, password, ttlSeconds: ttl * 86400 }) });
      toast('已恢复为新分享，原链接已失效');
      const url = data.share && data.share.url;
      if (url) { try { await navigator.clipboard.writeText(url); toast('新链接已复制：' + url); } catch {} }
      await loadRetained();
    } catch (error) { toast('恢复失败：' + error.message); }
  } else if (purgeBtn) {
    if (!confirm('永久删除后无法恢复，确定？')) return;
    try {
      await api(`/api/admin/retained/${encodeURIComponent(purgeBtn.dataset.purge)}`, { method: 'DELETE' });
      toast('已永久删除');
      await loadRetained();
    } catch (error) { toast('删除失败：' + error.message); }
  }
});
$('mailProvider').onchange = toggleMailFields;
$('mailSave').onclick = async () => {
  const body = {
    enabled: $('mailEnabled').checked,
    provider: $('mailProvider').value,
    from: $('mailFrom').value.trim(),
    apiKey: $('mailApiKey').value.trim(),
    smtp: {
      host: $('smtpHost').value.trim(), port: Number($('smtpPort').value) || 587,
      user: $('smtpUser').value.trim(), pass: $('smtpPass').value.trim(), secure: $('smtpSecure').checked
    }
  };
  try {
    await api('/api/admin/mail', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    toast('邮件配置已保存');
    await refreshAdminPanel();
  } catch (error) { toast('保存失败：' + error.message); }
};
$('mailTest').onclick = async () => {
  const wrap = $('mailTestEmailWrap');
  wrap.hidden = false;
  const to = $('mailTestTo').value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) { $('mailTestTo').focus(); return toast('请先填写有效测试收件邮箱'); }
  try {
    const data = await api('/api/admin/mail/test', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to }) });
    toast(data.message || '测试邮件已发送');
  } catch (error) { toast('发送失败：' + error.message); }
};

/* ---------- download location ---------- */
const store = {
  open() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('lan-transfer', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('kv');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  },
  async get(key) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const request = db.transaction('kv', 'readonly').objectStore('kv').get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  },
  async set(key, value) {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const request = db.transaction('kv', 'readwrite').objectStore('kv').put(value, key);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
    });
  }
};
function renderDownloadDir() {
  $('downloadDirText').textContent = state.downloadDir ? `${state.downloadDir.name}（本机）` : '浏览器默认下载目录';
}
async function chooseDownloadDir() {
  if (!window.showDirectoryPicker) {
    showModal('下载保存位置', `<div class="hint">当前浏览器（多为手机浏览器）不支持网页指定下载目录，文件会保存到浏览器默认下载位置。这是浏览器限制，不是设置失效。在电脑版 Chrome/Edge 打开本页即可指定目录。</div>
      <button class="btn primary wide" id="dlDirOk">知道了</button>`);
    $('dlDirOk').onclick = closeModal;
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({ mode: 'readwrite' });
    let permission = await handle.queryPermission({ mode: 'readwrite' });
    if (permission === 'prompt') permission = await handle.requestPermission({ mode: 'readwrite' });
    if (permission !== 'granted') throw new Error('未获得写入授权');
    state.downloadDir = handle;
    await store.set('downloadDir', handle);
    renderDownloadDir();
    toast(`下载将保存到 ${handle.name}`);
  } catch (error) {
    if (error.name !== 'AbortError') toast('设置失败：' + error.message);
  }
}
$('chooseDownloadDir').onclick = chooseDownloadDir;

/* ---------- shares ---------- */
function shareStateBadge(share) {
  if (share.kind === 'live') return share.ownerOnline ? { text: '直传在线', cls: 'green' } : { text: '直传·待连接', cls: 'blue' };
  if (share.kind === 'stream') return state.sessionToken ? { text: '等待接收 · 不落盘', cls: 'blue' } : { text: '离线', cls: '' };
  if (share.state === 'expired') return { text: '已过期', cls: 'red' };
  if (share.state === 'ready') return { text: '可下载', cls: 'green' };
  if (share.state === 'transferring') return { text: '传输中', cls: 'blue' };
  if (share.state === 'requested') return { text: '等待上传', cls: 'blue' };
  return { text: '待对方请求', cls: '' };
}
function shareExpiryText(share) {
  if ((share.kind === 'live' || share.kind === 'stream') && !share.expiresAt) return '本页关闭即失效';
  return share.expiresAt ? `${dateFmt(new Date(share.expiresAt).toISOString())} 到期` : '永久有效';
}
function shareFileProgress(share) {
  if (share.kind === 'live') return `${share.files.length} 个文件 · 点对点直传`;
  if (share.kind === 'stream') return `${share.files.length} 个文件 · 流式实时转发`;
  const ready = share.files.filter(file => file.state === 'ready').length;
  return `${ready}/${share.files.length} 个文件就绪`;
}
function shareNames(share) {
  const names = share.files.map(file => file.name);
  return names.slice(0, 3).join('、') + (names.length > 3 ? ` 等 ${names.length} 个文件` : '');
}
function renderShareRow(share) {
  const badge = shareStateBadge(share);
  return `<div class="share-row">
    <div class="row spread"><b>${esc(shareNames(share))}</b><span class="badge ${badge.cls}">${badge.text}</span></div>
    <div class="meta">${dateFmt(share.created)} · ${shareExpiryText(share)} · ${shareFileProgress(share)}${share.passwordSet ? ' · 有密码' : ''}${share.kind === 'live' ? ' · D 类直连（不落盘）' : share.kind === 'stream' ? ' · R1h 流式中转（不落盘）' : ' · R2 中继（落盘）'}</div>
    <div class="share-actions">
      <button class="btn" data-show-share="${esc(share.token)}">链接/二维码</button>
      <button class="btn" data-copy="${esc(share.url)}">复制链接</button>
      <a class="btn" href="${esc(share.url)}" target="_blank" rel="noreferrer">打开</a>
      <button class="btn danger" data-del-share="${esc(share.token)}">吊销</button>
    </div></div>`;
}
function renderShareFocus() {
  const card = $('shareFocus');
  if (!card) return;
  const share = state.shares.find(item => item.token === state.focusShareToken);
  if (!share) { card.hidden = true; card.innerHTML = ''; return; }
  const badge = shareStateBadge(share);
  const password = state.sharePasswords[share.token] || '';
  const stopped = share.files.some(file => file.uploadId && state.shareStopped.has(file.uploadId));
  const missing = share.files.some(file => file.uploadId && state.shareMissing.has(file.uploadId));
  const needsPermission = share.files.some(file => file.uploadId && state.shareNeedsPermission.has(file.uploadId));
  const pendingLocal = share.files.some(file => file.state !== 'ready' && file.uploadId);
  let hint = '文件已就绪，对方可随时下载，本页可以关闭。';
  if (share.kind === 'live') {
    hint = '点对点直传（D 类）：文件字节不经过服务器、不落盘，对方打开链接后会与你的浏览器建立直连（同网 D0；跨网且开启 STUN 时 D1 打洞）。请保持本页打开，关闭即失效。';
    if (!state.liveSources.has(share.token)) hint += '（本页刷新后直传通道已断开，如需继续请重新创建直传分享。）';
  } else if (share.kind === 'stream') {
    hint = 'R1h 流式中转：对方点“接收”时，本页把字节实时推给服务器，服务器边收边转、不落盘。双方必须同时在线，断了不能续传。请保持本页打开。';
    if (!state.liveSources.has(share.token)) hint += '（本页刷新后已拿不到本机文件，如需继续请重新创建流式分享。）';
  } else if (share.state === 'expired') hint = '分享已过期。';
  else if (pendingLocal && share.state === 'pending') {
    hint = '这是按需分享（R2 中继落盘）：此刻还未上传。对方打开链接并请求后，本应用在线时会自动上传，无需停留在分享页。链接本身一直保存在服务器上，直到你吊销。若希望创建后即上传、传完可关闭浏览器，请改用“标准分享（R2）”。';
  } else if (pendingLocal) {
    hint = '正在按需上传，可在“传输”页查看进度；上传完成后本页可以关闭。';
  }
  let qrHtml = '';
  try { qrHtml = window.qrSvg ? window.qrSvg(share.url, 150) : ''; } catch { qrHtml = ''; } // 本地生成，不外发链接
  card.hidden = false;
  card.innerHTML = `
    <div class="row spread"><b>分享链接与二维码</b><span class="badge ${badge.cls}">${badge.text}</span></div>
    <div class="share-focus">
      <div class="share-focus-main">
        <div class="detailrow"><span>分享链接</span><b><a href="${esc(share.url)}" target="_blank" rel="noreferrer">打开</a></b></div>
        <div class="copyline"><input readonly value="${esc(share.url)}" onclick="this.select()" aria-label="分享链接"><button class="btn primary" data-copy="${esc(share.url)}">复制链接</button></div>
        <div class="detailrow"><span>访问密码</span><b>${share.passwordSet ? esc(password || '已设置') : '无密码'}</b></div>
        <div class="detailrow"><span>有效期</span><b>${esc(shareExpiryText(share))}</b></div>
        <div class="detailrow"><span>传输状态</span><b>${esc(shareFileProgress(share))}</b></div>
        <div class="hint">${hint}</div>
        ${needsPermission ? `<div class="hint">浏览器需要重新授权读取本机文件，授权后会继续上传。</div>
          <div class="share-actions"><button class="btn primary" data-grant-share="1">重新授权并继续</button></div>` : ''}
        <div class="share-actions">
          <button class="btn primary" data-copy="${esc(share.url)}">复制链接</button>
          <a class="btn" href="${esc(share.url)}" target="_blank" rel="noreferrer">预览接收页</a>
          ${stopped ? `<button class="btn" data-resume-share="${esc(share.token)}">继续上传</button>` : ''}
        </div>
        ${missing ? '<div class="task-error">本机文件句柄已失效，无法自动上传。请重新创建分享，或改用“标准分享（R2）”。</div>' : ''}
      </div>
      <div class="qr-box">
        ${qrHtml || '<div class="qr-fallback">二维码生成失败<br>可直接复制链接</div>'}
      </div>
    </div>`;
  wireShareRows();
}
function wireShareRows() {
  document.querySelectorAll('[data-copy]').forEach(button => {
    button.onclick = () => copyText(button.dataset.copy);
  });
  document.querySelectorAll('[data-del-share]').forEach(button => {
    button.onclick = async () => {
      const target = state.shares.find(item => item.token === button.dataset.delShare);
      const message = target && target.kind === 'live'
        ? '关闭直传分享后链接立即失效，确定？'
        : '吊销后链接立即失效，已上传的分享文件会移入管理员留存区（可恢复或永久删除），确定？';
      if (!confirm(message)) return;
      try {
        stopLiveShare(button.dataset.delShare);
        stopStreamShare(button.dataset.delShare);
        await api(`/api/shares/${button.dataset.delShare}`, { method: 'DELETE' });
        if (state.focusShareToken === button.dataset.delShare) state.focusShareToken = '';
        await loadShares();
        toast('分享已吊销');
      } catch (error) { toast('吊销失败：' + error.message); }
    };
  });
  document.querySelectorAll('[data-show-share]').forEach(button => {
    button.onclick = () => {
      state.focusShareToken = button.dataset.showShare;
      renderShareFocus();
      const card = $('shareFocus');
      if (card) card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    };
  });
  document.querySelectorAll('[data-grant-share]').forEach(button => {
    button.onclick = () => grantShareFiles();
  });
  document.querySelectorAll('[data-resume-share]').forEach(button => {
    button.onclick = () => {
      const share = state.shares.find(item => item.token === button.dataset.resumeShare);
      if (!share) return;
      for (const task of state.queue) {
        if (task.shareToken === share.token && ['paused', 'cancelled'].includes(task.status)) {
          changeTask(task.id, 'queued');
        }
      }
      for (const file of share.files) if (file.uploadId) state.shareStopped.delete(file.uploadId);
      processShareRequests();
      pump();
      toast('已继续上传');
    };
  });
}
function renderShareQuota() {
  const el = $('shareQuotaLine');
  if (!el) return;
  const q = state.shareQuota;
  if (state.role === 'admin' || !q || q.exempt) { el.hidden = true; el.textContent = ''; return; }
  el.hidden = false;
  el.textContent = `分享容量：已用 ${fmt(q.used)} / ${fmt(q.limit)}（R2 落盘分享合计，吊销后释放）`;
}
function clearShareState() {
  state.shares = [];
  state.shareQuota = null;
  state._sharesSig = '';
  state.focusShareToken = '';
  renderShares();
}
function renderShares() {
  renderShareQuota();
  const html = state.shares.length ? state.shares.map(renderShareRow).join('') : '<div class="empty">暂无分享</div>';
  for (const id of ['shareList', 'queueShares']) {
    const el = $(id);
    if (el) el.innerHTML = html;
  }
  renderShareFocus();
  wireShareRows();
}
async function shareHandle(uploadId) {
  if (state.shareHandles.has(uploadId)) return state.shareHandles.get(uploadId);
  const handle = await store.get(`shareFile:${uploadId}`).catch(() => null);
  if (handle && handle.getFile) state.shareHandles.set(uploadId, handle);
  return handle && handle.getFile ? handle : null;
}
async function restoreShareFile(uploadId) {
  try {
    const handle = await shareHandle(uploadId);
    if (!handle) return null;
    let permission = 'granted';
    if (handle.queryPermission) permission = await handle.queryPermission({ mode: 'read' });
    if (permission === 'prompt') { state.shareNeedsPermission.add(uploadId); return null; }
    if (permission !== 'granted') return null;
    return await handle.getFile();
  } catch { return null; }
}
async function grantShareFiles() {
  let granted = 0;
  for (const uploadId of [...state.shareNeedsPermission]) {
    const handle = state.shareHandles.get(uploadId);
    if (!handle || !handle.requestPermission) continue;
    try {
      if (await handle.requestPermission({ mode: 'read' }) === 'granted') {
        state.shareNeedsPermission.delete(uploadId);
        granted++;
      }
    } catch {}
  }
  if (granted) {
    await processShareRequests();
    toast('已重新授权，继续上传');
  } else {
    toast('未获得文件读取授权');
  }
  renderShareFocus();
}
let shareProcessing = false;
async function processShareRequests() {
  if (shareProcessing) return;
  shareProcessing = true;
  try {
    const now = Date.now();
    let queued = false;
    for (const share of state.shares) {
      if (!['requested', 'transferring'].includes(share.state)) continue;
      for (const file of share.files) {
        if (file.state === 'ready' || !file.uploadId) continue;
        if (state.shareStopped.has(file.uploadId)) continue;
        if (state.shareActive.has(file.uploadId)) continue;
        if (now < (state.shareRetryAt.get(file.uploadId) || 0)) continue;
        if (state.queue.some(task => task.uploadId === file.uploadId && ['queued', 'running', 'paused'].includes(task.status))) continue;
        const failedTask = state.queue.find(task => task.uploadId === file.uploadId && task.status === 'error');
        if (failedTask) {
          failedTask.status = 'queued';
          failedTask.error = '';
          state.shareActive.add(file.uploadId);
          queued = true;
          continue;
        }
        let source = state.shareFiles.get(file.uploadId);
        if (!source) {
          source = await restoreShareFile(file.uploadId);
          if (source) state.shareFiles.set(file.uploadId, source);
        }
        if (!source) {
          if (!state.shareNeedsPermission.has(file.uploadId)) state.shareMissing.add(file.uploadId);
          continue;
        }
        state.shareMissing.delete(file.uploadId);
        state.shareActive.add(file.uploadId);
        state.queue.push({
          id: uuid(), kind: 'upload', name: file.name, size: file.size, file: source,
          uploadId: file.uploadId, shareToken: share.token, shareIndex: file.index,
          relativePath: '', peer: state.self, status: 'queued', progress: 0, doneBytes: 0
        });
        queued = true;
      }
    }
    if (state.shareNeedsPermission.size) {
      if (!state._permNotified) {
        state._permNotified = true;
        toast('有分享需要重新授权读取本机文件，请在分享页处理');
      }
    } else state._permNotified = false;
    if (queued) {
      renderQueue();
      if (!$('page-queue').classList.contains('show')) {
        renderShares();
        toast('对方已请求分享，正在后台按需上传');
      }
    }
    pump();
    renderShareFocus();
  } finally { shareProcessing = false; }
}
let sharesBusy = false;
async function loadShares() {
  if (sharesBusy) return;
  sharesBusy = true;
  try {
    const data = await api('/api/shares');
    state.shareQuota = data.quota || null;
    state.shares = (data.shares || []).map(share => ({ ...share, url: `${location.origin}/s/${share.token}` }));
    for (const share of state.shares) {
      // 直传分享：只要本页还持有文件引用，就恢复发送方信令通道
      if (share.kind === 'live' && state.liveSources.has(share.token)) startLiveShare(share.token);
      // 流式中转：只要本页还持有文件引用，就恢复接收方请求轮询
      if (share.kind === 'stream' && state.liveSources.has(share.token)) startStreamShare(share.token);
    }
    const sig = JSON.stringify([state.username, state.role, state.shares.map(x => [x.token, x.state, x.hits, x.ownerOnline]), state.shareQuota && [state.shareQuota.used, state.shareQuota.limit, state.shareQuota.exempt]]);
    if (sig !== state._sharesSig) { state._sharesSig = sig; renderShares(); }
    await processShareRequests();
  } catch (error) {
    if (error.status === 401) {
      // api() 已触发登录弹窗；清掉上一账号的列表/配额，不再显示自动重试错误
      clearShareState();
    } else {
      // 网络抖动/隧道 502 时保留旧列表，不闪烁成错误页；仅首次无数据才提示
      const el = $('shareList');
      if (el && !state.shares.length) el.innerHTML = `<div class="empty">读取分享失败：${esc(error.message)}（自动重试中）</div>`;
    }
  } finally { sharesBusy = false; }
}

/* ---------- auth & init ---------- */
let appStarted = false;
function updateAuthUi() {
  $('whoami').textContent = state.username ? `分享方：${state.username}` : '';
  $('authBtn').textContent = state.username ? '退出' : '登录';
}
function handleSessionExpired() {
  if (!state.sessionToken && !state.username) return;
  state.sessionToken = '';
  state.username = '';
  state.role = '';
  localStorage.removeItem('sessionToken');
  localStorage.removeItem('username');
  clearShareState();
  updateAuthUi();
  applyRoleUi();
  openAuthModal('login', '登录已失效，请重新登录');
}
function openAuthModal(mode = 'login', message = '') {
  const isLogin = mode === 'login';
  const emailRequired = !!(state.config && state.config.emailRequired);
  const mailEnabled = !!(state.config && state.config.mailEnabled);
  const modeLabel = state.config && state.config.mode === 'public' ? '公网版' : '局域网版';
  document.body.classList.remove('auth-pending');
  document.body.classList.add('locked');
  $('authTitle').textContent = isLogin ? '登录' : '注册';
  $('authIntro').innerHTML = message
    ? `<div class="hint">${esc(message)}</div>`
    : `<div class="hint">${isLogin ? '登录后即可创建/管理分享。接收方打开分享链接无需登录。' : '注册后需管理员审核，通过后即可登录使用。'}</div>`;
  $('authEmailWrap').hidden = !( !isLogin && emailRequired );
  if (!isLogin && emailRequired) {
    if (!mailEnabled) $('authIntro').innerHTML += '<div class="hint"><b>邮件验证尚未开启，暂时无法注册，请联系管理员。</b></div>';
  }
  $('authFoot').textContent = '';
  $('authUser').value = '';
  $('authPass').value = '';
  $('authPass').autocomplete = isLogin ? 'current-password' : 'new-password';
  $('authPass').placeholder = isLogin ? '密码' : '至少 8 位，含字母和数字';
  $('authError').textContent = '';
  $('authSubmit').textContent = isLogin ? '登录' : '提交注册';
  $('authSwitch').textContent = isLogin ? '没有账号，去注册' : '已有账号，去登录';
  $('authSwitch').onclick = () => openAuthModal(isLogin ? 'register' : 'login');
  if (!isLogin && emailRequired) {
    $('sendCodeBtn').onclick = async () => {
      const email = $('authEmail').value.trim().toLowerCase();
      if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(email) || email.includes('..')) return ($('authError').textContent = '邮箱格式不正确');
      $('sendCodeBtn').disabled = true;
      try {
        const data = await api('/api/auth/email/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
        toast(data.message || '验证码已发送');
      } catch (error) { $('authError').textContent = error.message; }
      finally { $('sendCodeBtn').disabled = false; }
    };
  }
  const submit = async () => {
    const username = $('authUser').value.trim().toLowerCase();
    const password = $('authPass').value;
    if (!isLogin) {
      if (!/^[a-z0-9][a-z0-9_.-]{3,31}$/.test(username) || username.includes('..')) { $('authError').textContent = '用户名需 4-32 位小写字母/数字/._-'; return; }
      if (password.length < 8 || !/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) { $('authError').textContent = '密码需至少 8 位，且同时包含字母和数字'; return; }
    }
    const payload = { username, password };
    if (!isLogin && emailRequired) {
      payload.email = $('authEmail').value.trim().toLowerCase();
      const code = $('authCode').value.trim();
      if (!code) { $('authError').textContent = '请填写邮箱验证码'; return; }
      // 先校验验证码，通过后再提交注册
      try {
        const verified = await api('/api/auth/email/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: payload.email, code }) });
        payload.emailToken = verified.emailToken;
      } catch (error) { $('authError').textContent = error.message; return; }
    }
    $('authSubmit').disabled = true;
    $('authError').textContent = '';
    try {
      const data = await api(`/api/auth/${isLogin ? 'login' : 'register'}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (data.pending) {
        showModal('注册已提交', `<div class="hint">账号 <b>${esc(data.username)}</b> 已创建，等待管理员审批。审批通过后即可登录使用${emailRequired ? '（公网版）' : '（局域网版）'}。</div>
          <div class="hint" id="pendingStatus">正在等待管理员审批，请保持页面开启…</div>
          <button class="btn primary wide" id="pendingOk">知道了</button>`);
        $('pendingOk').onclick = () => openAuthModal('login');
        // 轮询审批结果：通过后直接提示登录
        let pollTimer = setInterval(async () => {
          if (!$('pendingStatus')) { clearInterval(pollTimer); return; }
          try {
            const status = await api(`/api/auth/status?username=${encodeURIComponent(data.username)}`);
            if (status.status === 'active') {
              clearInterval(pollTimer);
              $('pendingStatus').innerHTML = '<b>审批已通过，现在可以登录了</b>';
              toast('管理员已通过你的注册');
            } else if (status.status === 'rejected') {
              clearInterval(pollTimer);
              $('pendingStatus').innerHTML = '<b>注册已被驳回，请联系管理员</b>';
            }
          } catch {}
        }, 3000);
        return;
      }
      if (data.deviceId) adoptDeviceId(data.deviceId);
      state.sessionToken = data.token;
      state.username = data.username;
      state.role = data.role || 'user';
      localStorage.removeItem('sessionToken');
      localStorage.setItem('username', data.username);
      clearShareState();
      updateAuthUi();
      applyRoleUi();
      document.body.classList.remove('locked'); document.body.classList.remove('auth-pending');
      toast(isLogin ? '已登录' : '注册成功');
      startApp();
      if (state.role === 'admin' || state.adminToken) refreshAdminPanel();
    } catch (error) {
      $('authError').textContent = error.message;
      $('authSubmit').disabled = false;
    }
  };
  $('authSubmit').onclick = submit;
  $('authPass').addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
}
async function checkAuth() {
  if (!state.sessionToken && !state.username) return false;
  try {
    const me = await api('/api/auth/me');
    if (me && me.username) {
      if (me.deviceId) adoptDeviceId(me.deviceId);
      if (state.username !== me.username) clearShareState();
      state.username = me.username;
      state.role = me.role || 'user';
      renderShareQuota();
      updateAuthUi();
      applyRoleUi();
      return true;
    }
  } catch {}
  state.sessionToken = '';
  state.username = '';
  state.role = '';
  clearShareState();
  updateAuthUi();
  applyRoleUi();
  return false;
}
function startApp() {
  if (appStarted) { loadServer(); loadActivity(); loadShares(); return; }
  appStarted = true;
  initData();
}
async function initData() {
  try {
    state.config = await api('/api/config');
    await Promise.all([loadNet(), loadActivity(), loadShares()]);
    renderConfig();
    renderQueue();
    store.get('downloadDir').then(handle => {
      if (handle) { state.downloadDir = handle; renderDownloadDir(); }
    }).catch(() => {});
    setInterval(loadActivity, 3000);
    setInterval(refreshDiskBanner, 60000);
    setInterval(loadShares, 3000);
  } catch (error) {
    toast('初始化失败：' + error.message);
  }
  loadServer();
}
$('authBtn').onclick = async () => {
  if (state.username) {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch {}
    state.sessionToken = '';
    state.username = '';
    state.role = '';
    localStorage.removeItem('sessionToken');
    localStorage.removeItem('username');
    appStarted = false;
    clearShareState();
    updateAuthUi();
    applyRoleUi();
    openAuthModal('login');
  } else openAuthModal('login');
};
(async function init() {
  applyRoleUi(); // 登录前先藏好管理员入口，避免闪现
  updateAuthUi();
  // 注册弹窗需要在登录前知道当前模式（公网版需邮箱验证码）
  try { state.config = await api('/api/config'); } catch {}
  const ok = await checkAuth();
  if (ok) { document.body.classList.remove('locked'); document.body.classList.remove('auth-pending'); startApp(); }
  else openAuthModal('login');
  // 管理面板：admin 会话或管理员令牌任一即可自动加载
  if (state.role === 'admin' || state.adminToken) refreshAdminPanel();
})();
