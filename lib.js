// lib.js —— 加密版学习站的公共库：页面（解锁壳）与 Service Worker 通用，不碰 DOM。
// 数据包格式（每个 .bin）：iv(12 字节) || AES-256-GCM 密文 || tag(16 字节)
//   明文 = u32 头长度(大端) + 头 JSON + 各文件内容首尾相接
//   头 JSON：{ "files": [[路径, 偏移, 长度, 是否gzip(0/1)], ...] }
//   密钥：PBKDF2-SHA256(口令, salt, iters) → 32 字节；AAD = "wn-pack:" + 包 id
(function (root) {
  'use strict';
  const LIB = {};
  LIB.cipherCache = 'wn-cipher-v1';
  LIB.rememberDays = 30;

  // ---- base64（用于 32 字节密钥的存储；btoa/atob 在 Window 与 Worker 里都有）----
  LIB.b64 = function (buf) {
    const u = new Uint8Array(buf); let s = '';
    for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
    return btoa(s);
  };
  LIB.unb64 = function (s) {
    const bin = atob(s); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return u.buffer;
  };

  // ---- 密钥：PBKDF2 直接导出 32 字节原始密钥（ArrayBuffer）；需要 CryptoKey 时再 importKey ----
  LIB.deriveRaw = async function (password, saltB64, iterations) {
    const enc = new TextEncoder();
    const base = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    return crypto.subtle.deriveBits({ name: 'PBKDF2', salt: LIB.unb64(saltB64), iterations: iterations, hash: 'SHA-256' }, base, 256);
  };
  LIB.importKey = function (raw) { return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']); };

  // ---- 解包 → Map(路径 → Blob)。口令不对时抛 wrong-key ----
  const TYPES = { html: 'text/html; charset=utf-8', js: 'application/javascript; charset=utf-8', json: 'application/json; charset=utf-8', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', svg: 'image/svg+xml', css: 'text/css; charset=utf-8', md: 'text/markdown; charset=utf-8' };
  const typeOf = p => TYPES[String(p).split('.').pop().toLowerCase()] || 'application/octet-stream';
  LIB.openPack = async function (cryptoKey, id, buf) {
    const bytes = new Uint8Array(buf);
    if (bytes.length < 32) throw new Error('bad-pack');
    const aad = new TextEncoder().encode('wn-pack:' + id);
    let plain;
    try {
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: aad, tagLength: 128 }, cryptoKey, bytes.subarray(12));
    } catch (e) { throw new Error('wrong-key'); }
    const p = new Uint8Array(plain);
    const hl = (p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3];
    if (hl < 0 || 4 + hl > p.length) throw new Error('bad-pack');
    const header = JSON.parse(new TextDecoder().decode(p.subarray(4, 4 + hl)));
    const base = 4 + hl;
    const out = new Map();
    const jobs = [];
    for (const f of header.files) {
      const slice = p.slice(base + f[1], base + f[1] + f[2]);
      const type = typeOf(f[0]);
      if (f[3] === 1) {
        // 文本类文件打包时 gzip 过，这里在浏览器里解开
        jobs.push(new Response(new Blob([slice]).stream().pipeThrough(new DecompressionStream('gzip'))).blob()
          .then(b => { out.set(f[0], b.type ? b : new Blob([b], { type })); })
          .catch(() => out.set(f[0], new Blob([slice], { type }))));
      } else {
        out.set(f[0], new Blob([slice], { type }));
      }
    }
    await Promise.all(jobs);
    return out;
  };

  // ---- 取密文：先查本地密文缓存（URL 带内容哈希，内容变了 URL 就变），没有再走网络 ----
  // 跨境网络对几 MB 的包常会偶发失败：失败后间隔重试，最多 3 次，免得一页图因一次抖动全部变成坏图
  LIB.fetchCipher = async function (url) {
    const c = await caches.open(LIB.cipherCache);
    const hit = await c.match(url);
    if (hit) return hit.arrayBuffer();
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await fetch(url, { cache: 'no-cache' });
        if (!r.ok) throw new Error('http-' + r.status);
        const buf = await r.arrayBuffer();
        try { await c.put(url, new Response(buf, { headers: { 'Content-Type': 'application/octet-stream' } })); } catch (e) { /* 隐私模式等场景缓存不可用时忽略 */ }
        return buf;
      } catch (e) {
        last = e;
        if (attempt < 2) await new Promise(res => setTimeout(res, 800 * (attempt + 1)));
      }
    }
    throw last;
  };
  LIB.loadManifest = async function () {
    const r = await fetch('manifest.json', { cache: 'no-cache' });
    if (!r.ok) throw new Error('manifest-' + r.status);
    return r.json();
  };

  // ---- 路径工具 ----
  LIB.kfVid = function (rel) { const m = /^data\/keyframes\/([A-Za-z0-9]+)\//.exec(rel); return m ? m[1] : null; };

  // ---- IndexedDB（记住的密钥放这里，Service Worker 冷启动时自己能读到）----
  LIB.idb = function () {
    return new Promise((res, rej) => {
      const q = indexedDB.open('wn', 1);
      q.onupgradeneeded = () => { q.result.createObjectStore('kv'); };
      q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
    });
  };
  const idbTx = async function (mode, fn) {
    const d = await LIB.idb();
    return new Promise((res, rej) => {
      const t = d.transaction('kv', mode); const st = t.objectStore('kv');
      const r = fn(st);
      t.oncomplete = () => res(r && r.result); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  };
  LIB.idbGet = k => idbTx('readonly', st => st.get(k)).catch(() => undefined);
  LIB.idbSet = (k, v) => idbTx('readwrite', st => st.put(v, k));
  LIB.idbDel = k => idbTx('readwrite', st => st.delete(k));

  root.WN = LIB;
})(typeof self !== 'undefined' ? self : this);
