// sw.js —— 加密版学习站的 Service Worker。
// 职责：把 /app/ 下的请求全部接住，从「解密后的内存文件表」里取内容返回；
// 板书帧按视频目录懒加载（第一次用到才下载那一讲的密文并解密）。
// 解密后的内容只放在内存里，从不写盘；写盘的只有密文缓存。
importScripts('lib.js?v=my6n78vj-0f441aa5a3');
const LIB = self.WN;
const SCOPE = new URL('.', self.registration.scope).pathname;   // 例如 /work-notes/
const APP = SCOPE + 'app/';
const HTMLH = { 'Content-Type': 'text/html; charset=utf-8' };
const KF_KEEP = 6;                                              // 内存里最多留几个板书帧包（每个 2–9MB）

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil((async () => { await self.clients.claim(); await pruneCipher(); })()));

let KEY = null, MAN = null, seq = 0, BRIDGE = null;   // BRIDGE：核心包里的 bridge.js，解包后留在内存里（离线时也要能给它）
const PACKS = new Map(), LOADING = new Map(), PENDING = new Map();

async function manifest() { if (!MAN) MAN = await LIB.loadManifest(); return MAN; }

// 删掉清单里已经没有的旧密文
async function pruneCipher() {
  try {
    const m = await manifest();
    const keep = new Set(Object.values(m.packs).map(u => new URL(u, self.registration.scope).href));
    const c = await caches.open(LIB.cipherCache);
    const keys = await c.keys();
    await Promise.all(keys.filter(k => !keep.has(k.url)).map(k => c.delete(k)));
  } catch (e) { /* 离线时跳过 */ }
}

// 会话模式下密钥只在页面里：向发起请求的那个页面要
function askClient(clientId) {
  return new Promise(res => {
    (async () => {
      let c = null; try { c = await self.clients.get(clientId); } catch (e) { /* 无此页面 */ }
      if (!c) return res(null);
      const id = ++seq; PENDING.set(id, res);
      try { c.postMessage({ type: 'needKey', reqId: id }); } catch (e) { PENDING.delete(id); return res(null); }
      setTimeout(() => { if (PENDING.has(id)) { PENDING.delete(id); res(null); } }, 5000);
    })();
  });
}

async function ensureKey(clientId) {
  if (KEY) return KEY;
  const o = await LIB.idbGet('key');
  if (o && o.k && o.exp > Date.now()) { KEY = await LIB.importKey(LIB.unb64(o.k)); return KEY; }
  if (o) await LIB.idbDel('key').catch(() => {});
  if (clientId) {
    const r = await askClient(clientId);
    if (r && r.key && r.key.byteLength === 32) { KEY = await LIB.importKey(r.key); return KEY; }
  }
  return null;
}

// 给应用首页注入两样：noindex（不让搜索引擎收录）和 bridge.js（响应 Service Worker 的要密钥请求）
async function patchCore(files) {
  const b = files.get('index.html'); if (!b) return;
  let s = await b.text();
  const inject = '<meta name="robots" content="noindex, nofollow"><script src="bridge.js"></script>';
  s = /<head([^>]*)>/i.test(s) ? s.replace(/<head([^>]*)>/i, '<head$1>' + inject) : inject + s;
  files.set('index.html', new Blob([s], { type: b.type || 'text/html; charset=utf-8' }));
}

async function getPack(id, clientId) {
  if (PACKS.has(id)) { const f = PACKS.get(id); if (id !== 'core') { PACKS.delete(id); PACKS.set(id, f); } return f; }
  if (LOADING.has(id)) return LOADING.get(id);
  const p = (async () => {
    const m = await manifest(); const rel = m.packs[id]; if (!rel) throw new Error('no-pack');
    const key = await ensureKey(clientId); if (!key) throw new Error('no-key');
    const buf = await LIB.fetchCipher(new URL(rel, self.registration.scope).href);
    let files;
    try { files = await LIB.openPack(key, id, buf); }
    catch (e) { if (String(e && e.message) === 'wrong-key') { KEY = null; await LIB.idbDel('key').catch(() => {}); } throw e; }
    if (id === 'core') { await patchCore(files); BRIDGE = files.get('bridge.js') || BRIDGE; }
    PACKS.set(id, files);
    const kf = [...PACKS.keys()].filter(k => k.startsWith('kf:'));   // 只淘汰板书帧包；核心包、讲义图包常驻
    for (let i = 0; i < kf.length - KF_KEEP; i++) PACKS.delete(kf[i]);
    return files;
  })();
  LOADING.set(id, p);
  try { return await p; } finally { LOADING.delete(id); }
}

async function stale() {
  const cs = await self.clients.matchAll({ type: 'window' }).catch(() => []);
  for (const c of cs) { try { c.postMessage({ type: 'keyStale' }); } catch (e) { /* 页面已关 */ } }
  return new Response('locked', { status: 423 });
}

// 直接打开 /app/：有密钥就给应用首页；没有就回解锁壳
// 回壳时不能用在 Service Worker 里做 302：请求里带不上地址栏的 #路由，解锁后就回不到原来那一页。
// 这里给一个几行的小页面，让浏览器自己把 location.hash 写进 ?to= 再跳（与未安装 Service Worker 时的 app/index.html 一样）
const SCOPE_URL = self.registration.scope;
const bounce = extra => new Response('<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex, nofollow"><title>工作笔记</title><script>location.replace(' + JSON.stringify(SCOPE_URL) + ' + "?' + extra + 'to=" + encodeURIComponent(location.hash || ""))</script>', { headers: HTMLH });
async function appNav() {
  let key = null; try { key = await ensureKey(null); } catch (e) { /* 无密钥 */ }
  if (!key) return bounce('');
  try { const core = await getPack('core', null); return new Response(core.get('index.html'), { headers: HTMLH }); }
  catch (e) {
    if (String(e && e.message) === 'wrong-key') { await stale(); return bounce('stale=1&'); }
    // 密钥在、但密文下不来（离线且这台设备没缓存过）：给一句话说明，不再跳回壳（壳离线又会跳回来，会循环）
    return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex, nofollow"><title>工作笔记</title><body style="font:17px/1.7 system-ui;padding:12vh 8vw;color:#333"><p>内容还没有下载到这台设备。</p><p>请联网后刷新；已打开过的内容在联网时打开一次，之后断网也能看。</p>', { status: 503, headers: HTMLH });
  }
}

async function appAsset(req, url, clientId) {
  let rel = ''; try { rel = decodeURIComponent(url.pathname.slice(APP.length)); } catch (e) { /* 路径编码异常 */ }
  if (rel === '' || rel === 'index.html') return req.mode === 'navigate' ? appNav() : new Response('no', { status: 404 });
  if (rel === 'bridge.js') {
    if (BRIDGE) return new Response(BRIDGE, { headers: { 'Content-Type': 'application/javascript; charset=utf-8' } });
    return fetch(new URL('bridge.js', self.registration.scope).href, { cache: 'no-cache' });
  }
  let key = null; try { key = await ensureKey(clientId); } catch (e) { /* 拿不到密钥 */ }
  if (!key) return new Response('locked', { status: 423 });
  const vid = LIB.kfVid(rel);
  try {
    const files = await getPack(vid ? 'kf:' + vid : rel.startsWith('img/') ? 'img' : 'core', clientId);
    const f = files.get(rel); if (!f) return new Response('not found', { status: 404 });
    return new Response(f, { headers: { 'Content-Type': f.type || 'application/octet-stream' } });
  } catch (e) {
    if (String(e && e.message) === 'wrong-key') return stale();
    return new Response('err', { status: 503 });
  }
}

// 解锁壳本身永远走网络（保证每次拿到最新的清单）；离线但本机记着密钥时，直接跳到 /app/（从缓存里的密文解出应用）
// 注意不能把应用首页直接放在壳的地址下：首页引用的是相对路径 data/…，只有在 /app/ 下才对得上
async function shellNav(req) {
  try { return await fetch(req, { cache: 'no-cache' }); }
  catch (e) {
    let key = null; try { key = await ensureKey(null); } catch (e2) { /* 无密钥 */ }
    if (key) return Response.redirect(new URL('app/', self.registration.scope).href, 302);
    throw e;
  }
}

async function cipherReq(req) {
  try { const buf = await LIB.fetchCipher(req.url); return new Response(buf, { headers: { 'Content-Type': 'application/octet-stream' } }); }
  catch (e) { return new Response('err', { status: 503 }); }
}

self.addEventListener('fetch', e => {
  const req = e.request; if (req.method !== 'GET') return;
  const url = new URL(req.url); if (url.origin !== self.location.origin) return;
  const path = url.pathname;
  if (path === SCOPE || path === SCOPE + 'index.html') { if (req.mode === 'navigate') e.respondWith(shellNav(req)); return; }
  if (path.startsWith(APP)) { e.respondWith(appAsset(req, url, e.clientId)); return; }
  if (path.startsWith(SCOPE + 'packs/')) { e.respondWith(cipherReq(req)); }
});

self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'key' && d.reqId && PENDING.has(d.reqId)) { const r = PENDING.get(d.reqId); PENDING.delete(d.reqId); r(d.key ? { key: d.key } : null); return; }
  const src = e.source;
  // 从哪个通道来就回哪个通道：页面经消息端口发来时回该端口，否则直接回给页面
  const port = e.ports && e.ports[0];
  const reply = m => { try { if (port) port.postMessage(m); else if (src) src.postMessage(m); } catch (err) { /* 页面已关 */ } };
  if (d.type === 'unlock' && d.key && d.key.byteLength === 32) {
    e.waitUntil((async () => {
      try {
        const k = await LIB.importKey(d.key); const m = await manifest();
        const buf = await LIB.fetchCipher(new URL(m.packs.core, self.registration.scope).href);
        const files = await LIB.openPack(k, 'core', buf); await patchCore(files);
        KEY = k; PACKS.set('core', files);
        reply({ type: 'ready' });
      } catch (err) { reply({ type: 'error', message: String(err && err.message || err) }); }
    })());
  }
  if (d.type === 'lock') {
    e.waitUntil((async () => { KEY = null; PACKS.clear(); await LIB.idbDel('key').catch(() => {}); reply({ type: 'locked' }); })());
  }
});
