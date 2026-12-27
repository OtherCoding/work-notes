// shell.js —— 解锁壳的逻辑：输口令（或用本机已记着的密钥）→ 交给 Service Worker 验证 → 跳到 app/
(function () {
  'use strict';
  const LIB = self.WN;
  const $ = s => document.querySelector(s);
  const qs = new URLSearchParams(location.search);
  const msg = t => { $('#msg').textContent = t || ''; };

  function readKey(store) {
    try {
      const s = store.getItem('wn.key'); if (!s) return null;
      const o = JSON.parse(s);
      if (!o || !o.k) return null;
      if (o.exp && o.exp < Date.now()) { store.removeItem('wn.key'); return null; }
      return o;
    } catch (e) { return null; }
  }
  function saveKey(k, remember) {
    const o = { k, exp: remember ? Date.now() + LIB.rememberDays * 864e5 : 0 };
    try { if (remember) localStorage.setItem('wn.key', JSON.stringify(o)); else localStorage.removeItem('wn.key'); } catch (e) { /* 存储不可用 */ }
    try { sessionStorage.setItem('wn.key', JSON.stringify(o)); } catch (e) { /* 存储不可用 */ }
    return o;
  }
  async function clearKeys() {
    try { sessionStorage.removeItem('wn.key'); localStorage.removeItem('wn.key'); } catch (e) { /* 存储不可用 */ }
    await LIB.idbDel('key').catch(() => {});
  }

  // 把密钥交给 Service Worker：用消息端口直接发给「注册表里当前激活的那个」worker，经转移 ArrayBuffer 传递，不落字符串。
  // 不走 navigator.serviceWorker.controller：首次注册时本页未必被接管（controller 可能一直是空的），
  // 但随后的跳转 location.replace('app/…') 一样会经过它处理。
  function sendToSw(worker, data, transfer) {
    return new Promise((res, rej) => {
      if (!worker) return rej(new Error('no-worker'));
      const ch = new MessageChannel();
      ch.port1.onmessage = e => { clearTimeout(timer); ch.port1.close(); res(e.data); };
      worker.postMessage(data, [...(transfer || []), ch.port2]);
      const timer = setTimeout(() => { ch.port1.close(); rej(new Error('timeout')); }, 90000);
    });
  }
  // 等 Service Worker 就位。若正好赶上新版在安装/等待，等它激活后再交密钥，避免交给马上要退场的旧版。
  async function ensureWorker() {
    const reg = await navigator.serviceWorker.register('sw.js', { scope: './' });
    try { await reg.update(); } catch (e) { /* 离线等情况忽略 */ }
    const t0 = Date.now();
    while ((reg.installing || reg.waiting || !reg.active) && Date.now() - t0 < 15000) await new Promise(r => setTimeout(r, 100));
    await navigator.serviceWorker.ready;
    return reg.active;
  }

  async function enter(raw, remember, k0) {
    msg('正在打开…');
    const worker = await ensureWorker();
    const k = k0 || LIB.b64(raw);           // 先转好字符串：raw 交给 Service Worker 时会被转移走，之后不能再读
    const r = await sendToSw(worker, { type: 'unlock', key: raw }, [raw]);
    if (!r || r.type !== 'ready') throw new Error((r && r.message) || 'unlock-failed');
    saveKey(k, remember);
    if (remember) await LIB.idbSet('key', { k, exp: Date.now() + LIB.rememberDays * 864e5 }).catch(() => {});
    else await LIB.idbDel('key').catch(() => {});
    const to = qs.get('to') || sessionStorage.getItem('wn.hash') || '';
    location.replace('app/' + to);
  }

  // 本机（或本标签页）已有密钥：静默进入
  async function tryStored() {
    let o = readKey(sessionStorage), remember = false;
    if (!o) { o = readKey(localStorage); remember = !!o; }
    if (!o) return false;
    await enter(LIB.unb64(o.k), remember, o.k);
    return true;
  }

  $('#f').addEventListener('submit', async e => {
    e.preventDefault();
    const pw = $('#pw').value, remember = $('#rem').checked;
    $('#go').disabled = true;
    try {
      msg('正在校验口令…');
      const man = await LIB.loadManifest();
      const raw = await LIB.deriveRaw(pw, man.salt, man.iters);
      $('#pw').value = '';
      await enter(raw, remember);
    } catch (err) {
      const m = String(err && err.message || err);
      msg(/wrong-key|unlock-failed/.test(m) ? '口令不对' : '打不开：' + m);
      $('#go').disabled = false;
    }
  });

  (async () => {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) { msg('这个浏览器不支持所需功能，请改用新版 Chrome / Edge / Safari。'); return; }
    ensureWorker().catch(() => { /* 提交时再试 */ });   // 页面一打开就先把 Service Worker 备好
    if (qs.has('lock')) {
      try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg && reg.active) await new Promise(r => {
          const ch = new MessageChannel(); ch.port1.onmessage = () => r();
          reg.active.postMessage({ type: 'lock' }, [ch.port2]); setTimeout(r, 1500);
        });
      } catch (e) { /* 没装过 Service Worker */ }
      await clearKeys(); msg('已锁定'); $('#pw').focus(); return;
    }
    if (qs.has('stale')) { await clearKeys(); msg('口令已更新，请重新输入'); $('#pw').focus(); return; }
    try { if (await tryStored()) return; } catch (e) { await clearKeys(); }
    msg(''); $('#pw').focus();
  })();
})();
