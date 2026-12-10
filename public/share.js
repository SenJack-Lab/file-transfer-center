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
  } catch { return `receiver-${Date.now()}`; }
}
let DEVICE_ID = getDeviceId();
function adoptDeviceId(id) {
  if (!id || id === DEVICE_ID) return;
  DEVICE_ID = id;
  try { localStorage.setItem('lanDeviceId', id); } catch {}
}
const TOKEN = decodeURIComponent(location.pathname.split('/').filter(Boolean).pop() || '');
let shareKey = sessionStorage.getItem(`shareKey:${TOKEN}`) || '';
let timer = 0;
let requested = false;
let toastTimer = 0;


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
function esc(value) {
  return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function dateFmt(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function api(path, options = {}) {
  const headers = { 'x-device-id': DEVICE_ID, ...(options.headers || {}) };
  const response = await fetch(path, { ...options, headers });
  let data = {};
  try { data = await response.json(); } catch {}
  if (!response.ok) {
    const error = new Error(data.error || `请求失败 ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function badgeFor(value) {
  return ({
    expired: { text: '已过期', cls: 'red' },
    ready: { text: '可下载', cls: 'green' },
    transferring: { text: '传输中', cls: 'blue' },
    requested: { text: '等待传输', cls: 'blue' },
    pending: { text: '等待请求', cls: '' },
    live: { text: 'D 类直连', cls: 'blue' },
    stream: { text: 'R1h 流式', cls: 'blue' },
    locked: { text: '已加密', cls: 'blue' }
  })[value] || { text: '', cls: '' };
}
function setBadge(value) {
  const badge = badgeFor(value);
  const el = $('shareStateBadge');
  el.textContent = badge.text;
  el.className = `badge ${badge.cls}`;
}
function showLock(message) {
  $('shareLock').hidden = false;
  $('shareMain').hidden = true;
  $('shareError').hidden = true;
  $('shareLockError').textContent = message || '';
  setBadge('locked');
}
function showError(message) {
  $('shareLock').hidden = true;
  $('shareMain').hidden = true;
  $('shareError').hidden = false;
  $('shareErrorText').textContent = message;
  $('shareTitle').textContent = '分享不可用';
  setBadge('expired');
}
function statusText(data) {
  if (data.state === 'ready') return '全部文件已就绪，点击下载即可保存到本机。';
  if (data.state === 'transferring') return `分享方正在上传，已就绪 ${data.readyCount}/${data.total}，页面会自动刷新。`;
  if (data.ownerOnline) return '已通知分享方，正在等待对方开始上传，页面会自动刷新。';
  return '请求已记录，但分享方当前不在线。请让分享方打开应用，上线后会自动开始传输。';
}
function render(data) {
  if (data.kind === 'live') return renderLive(data);
  if (data.kind === 'stream') return renderStream(data);
  setBadge(data.state);
  $('shareTitle').textContent = '文件分享';
  $('shareMeta').textContent = `${data.total} 个文件 · ${data.readyCount} 个就绪`;
  $('shareExpiry').textContent = data.expiresAt ? `${dateFmt(data.expiresAt)} 到期` : '永久有效';
  $('shareStatusHint').textContent = statusText(data);
  $('shareFiles').innerHTML = (data.files || []).map(file => {
    const ready = file.state === 'ready';
    return `<div class="fileitem">
      <div class="thumb">${ready ? icon('file') : icon('clock')}</div>
      <div style="min-width:0"><div class="fname" title="${esc(file.name)}"><span>${esc(file.name)}</span></div>
      <div class="meta">${fmt(file.size)} · ${ready ? '已就绪' : '等待分享方上传'}</div></div>
      ${ready
        ? `<button class="btn primary" data-download="${file.index}" data-name="${esc(file.name)}">下载</button>`
        : '<span class="badge">等待</span>'}
    </div>`;
  }).join('');
  document.querySelectorAll('[data-download]').forEach(button => {
    button.onclick = () => downloadFile(Number(button.dataset.download), button.dataset.name, button);
  });
}
async function requestShare() {
  try {
    await api(`/api/shares/${encodeURIComponent(TOKEN)}/request`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ key: shareKey })
    });
  } catch (error) {
    if (error.status === 401) showLock('需要访问密码');
  }
}
/* ---------- 临时直传（P2P）：接收方 ---------- */
let live = null;        // { es, pc, channel, ready, jobs, current }
let liveInfo = null;    // 最近一次 /api/shares 返回的直传元数据
let liveIceServers = [];  // 服务端下发：STUN 关闭时为空 → 只收本机候选 = 纯 D0
let liveStunOn = false;

let liveTurnOn = false;        // R1t 是否可用（服务端开了 TURN 且本次拿到了凭据）
let liveRelayLimits = { sessionMB: 0, rateKBps: 0 };

function applyLiveIce(ice) {
  if (!ice) return;
  liveIceServers = Array.isArray(ice.iceServers) ? ice.iceServers : [];
  liveStunOn = !!ice.stunEnabled;
  liveTurnOn = !!(ice.relay && ice.relay.enabled);
  liveRelayLimits = {
    sessionMB: Math.max(0, Number(ice.limits && ice.limits.sessionMB) || 0),
    rateKBps: Math.max(0, Number(ice.limits && ice.limits.rateKBps) || 0)
  };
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

function setLiveStatus(text) {
  const el = $('shareStatusHint');
  if (el) el.textContent = text;
}
function liveSignal(data) {
  return api(`/api/p2p/${encodeURIComponent(TOKEN)}/signal`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ role: 'guest', data, deviceId: DEVICE_ID, key: shareKey })
  });
}
function teardownLivePeer() {
  if (!live) return;
  if (live.channel) { try { live.channel.close(); } catch {} }
  if (live.pc) { try { live.pc.close(); } catch {} }
  live.pc = null; live.channel = null; live.ready = false;
}
function connectLiveGuest() {
  if (!live || live.pc) return;
  const pc = new RTCPeerConnection({ iceServers: liveIceServers });
  live.pc = pc;
  const channel = pc.createDataChannel('file', { ordered: true });
  channel.binaryType = 'arraybuffer';
  channel.bufferedAmountLowThreshold = 1024 * 1024;
  live.channel = channel;
  channel.onopen = () => {
    live.ready = true;
    setLiveStatus('点对点直连已建立（判定通路中…）：文件字节不经过服务器、不落盘，点“接收”即可传到你本机。');
    detectLivePath(pc).then(path => {
      if (!live || live.pc !== pc) return;
      if (path === 'D0') setLiveStatus('D0 同网直连已建立：文件字节不经过服务器、不落盘，点“接收”即可传到你本机。');
      else if (path === 'D1') setLiveStatus('D1 打洞直连已建立：双方不在同一网段，经 STUN 打洞点对点传输，字节不经过服务器、不落盘。');
      else if (path === 'R1t') {
        const cap = liveRelayLimits.sessionMB ? `，本次上限 ${liveRelayLimits.sessionMB} MB` : '';
        setLiveStatus(`R1t TURN 中继已建立：双方打洞未通，字节经中继服务器转发（不落盘${cap}）。`);
      }
      else setLiveStatus('点对点通道已建立：文件字节不经过服务器、不落盘，点“接收”即可传到你本机。');
    });
  };
  channel.onclose = () => { live.ready = false; };
  channel.onmessage = event => handleLiveMessage(event.data);
  pc.onicecandidate = event => {
    if (event.candidate) liveSignal({ type: 'candidate', candidate: event.candidate.toJSON() }).catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    if (['failed', 'closed'].includes(pc.connectionState)) {
      live.ready = false;
      if (liveTurnOn) {
        setLiveStatus('直连失败：STUN 打洞未通，TURN 中继也没能分配通道（中继额度已满或 TURN 不可用）。请让对方改用“标准分享（R2）”或“流式中转（R1h）”。');
      } else if (liveStunOn) {
        setLiveStatus('直连失败：STUN 打洞也未成功（对方可能处于对称 NAT 或防火墙全禁 UDP）。请让对方改用“标准分享（R2）”或“流式中转（R1h）”。');
      } else {
        setLiveStatus('直连失败：双方不在同一可达网络内，且服务端未开启 STUN（纯 D0）。跨网请让对方改用“标准分享（R2）”或“流式中转（R1h）”；或请管理员开启 STUN / TURN 插件。');
      }
    }
  };
  (async () => {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await liveSignal({ type: 'offer', sdp: pc.localDescription.sdp });
  })().catch(error => setLiveStatus('建立直连失败：' + error.message));
}
function startLiveGuest() {
  if (live) return;
  live = { es: null, pc: null, channel: null, ready: false, jobs: new Map(), current: null };
  const query = `role=guest&key=${encodeURIComponent(shareKey)}&deviceId=${encodeURIComponent(DEVICE_ID)}`;
  const es = new EventSource(`/api/p2p/${encodeURIComponent(TOKEN)}/events?${query}`);
  live.es = es;
  es.addEventListener('hello', event => {
    let payload = {};
    try { payload = JSON.parse(event.data || '{}'); } catch {}
    applyLiveIce(payload.ice);
    if (payload.share) liveInfo = payload.share;
    if (payload.peerOnline) { setLiveStatus('正在与分享方建立点对点直连…'); connectLiveGuest(); }
    else setLiveStatus('分享方不在线：请让对方打开分享页面，链接只在对方页面打开期间有效。');
  });
  es.addEventListener('peer-joined', () => { setLiveStatus('正在与分享方建立点对点直连…'); connectLiveGuest(); });
  es.addEventListener('peer-left', () => {
    teardownLivePeer();
    setLiveStatus('分享方已离线，这个直传链接已失效。');
  });
  es.addEventListener('signal', async event => {
    let payload = {};
    try { payload = JSON.parse(event.data || '{}'); } catch { return; }
    const data = payload.data || {};
    if (!live || !live.pc) return;
    if (data.type === 'answer') await live.pc.setRemoteDescription(data).catch(() => {});
    else if (data.type === 'candidate') await live.pc.addIceCandidate(data.candidate).catch(() => {});
  });
  es.onerror = () => setLiveStatus('信令连接中断，正在自动重连…');
}
function updateLiveProgress(job) {
  if (!job.button) return;
  const total = job.total || 0;
  const percent = total ? Math.min(100, Math.round(job.received / total * 100)) : 0;
  job.button.textContent = total ? `${percent}%` : `${fmt(job.received)}`;
}
function restoreLiveButton(job) {
  if (job && job.button) { job.button.disabled = false; job.button.textContent = '接收'; }
}
function handleLiveMessage(payload) {
  if (typeof payload === 'string') {
    let message = null;
    try { message = JSON.parse(payload); } catch { return; }
    if (!message) return;
    const job = live && live.current;
    if (!job || Number(message.i) !== job.index) return;
    if (message.t === 'done') finishLiveJob(job);
    else if (message.t === 'error') {
      live.current = null;
      restoreLiveButton(job);
      toast('直传失败：' + (message.message || '分享方无法读取该文件'));
    }
    return;
  }
  const job = live && live.current;
  if (!job) return;
  job.chunks.push(payload);
  job.received += payload.byteLength;
  updateLiveProgress(job);
}
async function saveLiveBlob(blob, name) {
  const dir = await writableDir();
  if (!dir) {
    // 不模拟点击隐藏链接：内置浏览器会静默丢弃。留一个用户亲手点的「另存为」。
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url; link.download = name;
    link.className = 'btn primary';
    link.textContent = `另存为 ${name}`;
    link.style.cssText = 'position:fixed;left:16px;right:16px;bottom:24px;z-index:99;text-align:center;padding:14px';
    link.onclick = () => setTimeout(() => { link.remove(); URL.revokeObjectURL(url); }, 4000);
    document.body.appendChild(link);
    return '点页面下方「另存为」保存到手机';
  }
  const handle = await uniqueFileHandle(dir, name);
  const writer = await handle.createWritable();
  await writer.write(blob);
  await writer.close();
  return `${dir.name}/${handle.name}`;
}
async function finishLiveJob(job) {
  if (!live) return;
  live.current = null;
  if (job.button) job.button.textContent = '保存中…';
  const blob = new Blob(job.chunks, { type: 'application/octet-stream' });
  job.chunks = [];
  try {
    const where = await saveLiveBlob(blob, job.name);
    toast(where.startsWith('点页面') ? where : `已接收：${where}`);
    if (job.button) { job.button.textContent = '完成'; job.button.disabled = false; }
  } catch (error) {
    toast('保存失败：' + error.message);
    restoreLiveButton(job);
  }
}
function liveDownload(index, name, button) {
  if (!live || !live.ready || !live.channel) return toast('尚未与分享方建立直连，请稍候');
  if (live.current) return toast('正在接收另一个文件，请等它完成');
  const file = (liveInfo && liveInfo.files || []).find(item => item.index === index);
  const job = { index, name, total: file ? file.size : 0, chunks: [], received: 0, button };
  live.current = job;
  button.disabled = true;
  button.textContent = '0%';
  try {
    live.channel.send(JSON.stringify({ t: 'req', i: index }));
  } catch (error) {
    live.current = null;
    restoreLiveButton(job);
    toast('发起接收失败：' + error.message);
  }
}
function renderLive(data) {
  liveInfo = data;
  setBadge('live');
  $('shareTitle').textContent = '点对点直传';
  $('shareMeta').textContent = `${data.total} 个文件 · 直连，不落盘`;
  $('shareExpiry').textContent = data.expiresAt
    ? `${dateFmt(data.expiresAt)} 到期 · 分享方关闭页面即失效`
    : '分享方关闭页面即失效';
  $('shareFiles').innerHTML = (data.files || []).map(file => `<div class="fileitem">
      <div class="thumb">${icon('transfer')}</div>
      <div style="min-width:0"><div class="fname" title="${esc(file.name)}"><span>${esc(file.name)}</span></div>
      <div class="meta">${fmt(file.size)} · 点对点直连，不经过服务器、不落盘</div></div>
      <button class="btn primary" data-live="${file.index}">接收</button>
    </div>`).join('');
  document.querySelectorAll('[data-live]').forEach(button => {
    const index = Number(button.dataset.live);
    const file = (data.files || []).find(item => item.index === index);
    button.onclick = () => liveDownload(index, file ? file.name : `file-${index}`, button);
  });
  startLiveGuest();
  setLiveStatus(data.ownerOnline
    ? '正在与分享方建立点对点直连…'
    : '分享方不在线：请让对方打开分享页面，链接只在对方页面打开期间有效。');
}

/* ---------- R1h 流式中转：接收方 ---------- */
let streamInfo = null;
function setStreamStatus(text) {
  const el = $('shareStatusHint');
  if (el) el.textContent = text;
}
function renderStream(data) {
  streamInfo = data;
  setBadge('stream');
  $('shareTitle').textContent = 'R1h 流式中转';
  $('shareMeta').textContent = `${data.total} 个文件 · 经服务器实时转发，不落盘`;
  $('shareExpiry').textContent = data.expiresAt
    ? `${dateFmt(data.expiresAt)} 到期 · 分享方关闭页面即失效`
    : '分享方关闭页面即失效';
  $('shareFiles').innerHTML = (data.files || []).map(file => `<div class="fileitem">
      <div class="thumb">${icon('transfer')}</div>
      <div style="min-width:0"><div class="fname" title="${esc(file.name)}"><span>${esc(file.name)}</span></div>
      <div class="meta">${fmt(file.size)} · 点接收后由分享方实时推来，服务器不保存副本</div></div>
      <button class="btn primary" data-stream="${file.index}" data-name="${esc(file.name)}" data-size="${file.size}">接收</button>
    </div>`).join('');
  document.querySelectorAll('[data-stream]').forEach(button => {
    button.onclick = () => streamDownload(
      Number(button.dataset.stream), button.dataset.name, Number(button.dataset.size), button
    );
  });
  setStreamStatus(data.ownerOnline
    ? '分享方在线：点“接收”后，字节由分享方实时推来（不落盘，中断不能续传）。'
    : '分享方不在线：这个链接依赖对方页面保持打开，请让对方先打开分享页。');
}
async function streamDownload(index, name, size, button) {
  const url = `/api/shares/${encodeURIComponent(TOKEN)}/stream/${index}?key=${encodeURIComponent(shareKey)}`;
  button.disabled = true;
  button.textContent = '等待中';
  setStreamStatus('正在等待分享方开始发送…');
  try {
    // 特大文件交给浏览器原生下载：边下边写盘，不占内存
    if (size > 256 * 1024 * 1024) {
      location.href = url;
      setStreamStatus('已交给浏览器下载，传输中请勿离开本页；这份文件中断后不能续传。');
      button.textContent = '下载中';
      return;
    }
    const response = await fetch(url, { headers: { 'x-device-id': DEVICE_ID } });
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try { message = (await response.json()).error || message; } catch {}
      throw new Error(message);
    }
    const total = Number(response.headers.get('content-length')) || size || 0;
    const chunks = [];
    let received = 0;
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (total) button.textContent = `${Math.min(100, Math.round(received / total * 100))}%`;
      setStreamStatus(`正在接收 ${fmt(received)}${total ? ' / ' + fmt(total) : ''}`);
    }
    // 长度不符说明管道中途断了，不能把截断的文件当成功交给用户
    if (total && received !== total) throw new Error('传输不完整，连接可能已中断');
    const where = await saveLiveBlob(new Blob(chunks, { type: 'application/octet-stream' }), name);
    setStreamStatus(where.startsWith('点页面') ? where : '接收完成');
    button.textContent = '完成';
    button.disabled = false;
  } catch (error) {
    setStreamStatus('接收失败：' + error.message);
    button.textContent = '重试';
    button.disabled = false;
  }
}

async function load() {
  clearTimeout(timer);
  try {
    const data = await api(`/api/shares/${encodeURIComponent(TOKEN)}?key=${encodeURIComponent(shareKey)}`);
    if (data.needsPassword && !data.unlocked) { showLock(''); return; }
    $('shareLock').hidden = true;
    $('shareMain').hidden = false;
    $('shareError').hidden = true;
    render(data);
    if (data.kind === 'live' || data.kind === 'stream') return;   // 直连走 SSE；流式一次渲染后由用户手动接收，不轮询打扰
    if (!requested) { requested = true; requestShare(); }
    if (data.state !== 'ready' && data.state !== 'expired') timer = setTimeout(load, 3000);
  } catch (error) {
    if (error.status === 401) return showLock('密码不正确或尚未解锁');
    if (error.status === 410) return showError('分享已过期');
    if (error.status === 404) return showError('分享不存在或已被吊销');
    showError(error.message);
  }
}

/* ---------- 下载到本机保存位置 ---------- */
function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('lan-transfer', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('kv');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function storedDir() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const request = db.transaction('kv', 'readonly').objectStore('kv').get('downloadDir');
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } catch { return null; }
}
async function writableDir() {
  const dir = await storedDir();
  if (!dir || !dir.queryPermission) return null;
  try {
    let permission = await dir.queryPermission({ mode: 'readwrite' });
    if (permission === 'prompt') permission = await dir.requestPermission({ mode: 'readwrite' });
    return permission === 'granted' ? dir : null;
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
async function downloadFile(index, name, button) {
  const url = `/api/shares/${encodeURIComponent(TOKEN)}/download?key=${encodeURIComponent(shareKey)}&index=${index}`;
  const dir = await writableDir();
  if (!dir) {
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    return;
  }
  const label = button.textContent;
  button.disabled = true;
  button.textContent = '保存中…';
  try {
    const response = await fetch(url, { headers: { 'x-device-id': DEVICE_ID } });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || `下载失败 ${response.status}`);
    }
    const reader = response.body.getReader();
    const handle = await uniqueFileHandle(dir, name);
    const writer = await handle.createWritable();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      await writer.write(value);
    }
    await writer.close();
    toast(`已保存到 ${dir.name}/${handle.name}`);
  } catch (error) {
    toast('下载失败：' + error.message);
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

/* ---------- 事件 ---------- */
$('shareUnlockBtn').onclick = async () => {
  const password = $('sharePasswordInput').value;
  if (!password) return toast('请输入密码');
  const button = $('shareUnlockBtn');
  button.disabled = true;
  try {
    const data = await api(`/api/shares/${encodeURIComponent(TOKEN)}/unlock`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password })
    });
    shareKey = data.key;
    if (data.deviceId) adoptDeviceId(data.deviceId);
    sessionStorage.setItem(`shareKey:${TOKEN}`, shareKey);
    requested = false;
    if (live) { try { if (live.es) live.es.close(); } catch {} teardownLivePeer(); live = null; }
    $('shareLockError').textContent = '';
    toast('已解锁');
    await load();
  } catch (error) {
    $('shareLockError').textContent = error.message;
  } finally {
    button.disabled = false;
  }
};
$('sharePasswordInput').addEventListener('keydown', event => {
  if (event.key === 'Enter') $('shareUnlockBtn').click();
});
$('shareRefresh').onclick = () => load();

load();
