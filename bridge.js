// bridge.js —— 由 Service Worker 注入到解密后的应用首页最前面。
// 作用：① Service Worker 被浏览器回收后重启时，向它补交本次会话的密钥；
//      ② 记住当前路由（刷新后回到原处）；③ 记录页面报错，方便排查；④ 提供 window.WN.lock() 手动锁定。
(function () {
  'use strict';
  // 不依赖 lib.js：应用首页只注入了本文件
  const unb64 = s => { const bin = atob(s); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u.buffer; };
  window.__wnErrs = [];
  window.addEventListener('error', e => window.__wnErrs.push(String(e.message)));

  function readKey() {
    for (const st of [sessionStorage, localStorage]) {
      try {
        const s = st.getItem('wn.key'); if (!s) continue;
        const o = JSON.parse(s);
        if (o && o.k && (!o.exp || o.exp > Date.now())) return o;
      } catch (e) { /* 存储不可用 */ }
    }
    return null;
  }
  function saveHash() { try { sessionStorage.setItem('wn.hash', location.hash || ''); } catch (e) { /* 存储不可用 */ } }
  window.addEventListener('hashchange', saveHash); saveHash();

  // 讲义图 / 板书帧因网络抖动加载失败时，几秒后自动重试一次（每张只重试一次）
  document.addEventListener('error', e => {
    const t = e.target;
    if (!t || t.tagName !== 'IMG' || t.dataset.wnRetry) return;
    const s = t.getAttribute('src') || '';
    if (!/^(img|data\/keyframes)\//.test(s)) return;
    t.dataset.wnRetry = '1';
    setTimeout(() => { t.src = s + (s.indexOf('?') >= 0 ? '&' : '?') + 'r=1'; }, 4000);
  }, true);

  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.addEventListener('message', e => {
    const d = e.data || {};
    const c = navigator.serviceWorker.controller;
    if (!c) return;
    if (d.type === 'needKey') {
      let raw = null; try { const o = readKey(); if (o) raw = unb64(o.k); } catch (err) { /* 密钥格式异常 */ }
      try { c.postMessage({ type: 'key', reqId: d.reqId, key: raw }); } catch (err) { /* Service Worker 已重启 */ }
    }
    if (d.type === 'keyStale') {
      try { sessionStorage.removeItem('wn.key'); localStorage.removeItem('wn.key'); } catch (err) { /* 存储不可用 */ }
      location.replace('../?stale=1');
    }
  });
  window.WN = { lock() { location.replace('../?lock=1'); } };
})();
