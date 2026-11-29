/* Send page: pick files, upload them with tus (resumable), create a share. */
(function () {
  'use strict';
  var PB = window.PB;
  var section = document.getElementById('send');
  if (!section) return;

  var cfg = {
    maxFile: Number(section.getAttribute('data-max-file')),
    maxFiles: Number(section.getAttribute('data-max-files')),
    expiryDefault: Number(section.getAttribute('data-expiry-default')),
    expiryChoices: (section.getAttribute('data-expiry-choices') || '').split(',').map(Number).filter(Boolean),
    p2pMax: Number(section.getAttribute('data-p2p-max') || 0),
    allowPlain: section.getAttribute('data-allow-plaintext') === '1'
  };
  var C = window.PBCrypto;
  var canEncrypt = !!(C && C.available);
  var canLive = canEncrypt && !!window.RTCPeerConnection && !!window.WebSocket && cfg.p2pMax > 0;
  // ?p2p=fail forces the direct connection to fail (tests the fallback).
  var forceP2PFail = /[?&]p2p=fail\b/.test(location.search);
  var CHUNK = 8 * 1024 * 1024;

  var $ = function (id) { return document.getElementById(id); };
  var composer = $('composer'), queueEl = $('queue'), startBtn = $('start');
  var sendErr = $('send-error'), result = $('result'), picker = $('files');
  var liveBox = $('live-mode'), e2eBox = $('e2e-mode'), livePanel = $('live-panel');
  if (!canLive && liveBox) liveBox.parentNode.hidden = true;
  if (!canEncrypt && e2eBox) e2eBox.parentNode.hidden = true;
  var queue = [];          // { file, li, bar, state, hash }
  var busy = false;
  var wakeLock = null;

  // ------------------------------------------------------------- setup --
  var expirySel = $('expiry');
  var choices = cfg.expiryChoices.slice();
  if (choices.indexOf(cfg.expiryDefault) < 0) choices.push(cfg.expiryDefault);
  choices.sort(function (a, b) { return a - b; });
  choices.forEach(function (s) {
    var o = PB.el('option', { value: String(s), text: PB.expiryLabel(s) });
    if (s === cfg.expiryDefault) o.selected = true;
    expirySel.appendChild(o);
  });

  PB.gate(function (me) {
    composer.hidden = false;
    if (me && me.quota_bytes) {
      $('usage').textContent = '本月已用 ' + PB.size(me.used_bytes) + ' / ' + PB.size(me.quota_bytes) + ' ·';
    }
  });

  window.addEventListener('beforeunload', function (ev) {
    if (busy) { ev.preventDefault(); ev.returnValue = ''; }
  });

  // ------------------------------------------------------------- queue --
  function showError(msg) { sendErr.textContent = msg; sendErr.hidden = !msg; }

  function refresh() {
    startBtn.disabled = busy || queue.length === 0;
    startBtn.textContent = queue.length ? '开始发送（' + queue.length + ' 个文件，' +
      PB.size(queue.reduce(function (n, q) { return n + q.file.size; }, 0)) + '）' : '开始发送';
  }

  function addFiles(list) {
    showError('');
    for (var i = 0; i < list.length; i++) {
      var f = list[i];
      if (queue.length >= cfg.maxFiles) { showError('一次最多发送 ' + cfg.maxFiles + ' 个文件。'); break; }
      if (f.size > cfg.maxFile) { showError('「' + f.name + '」超过单个文件上限 ' + PB.size(cfg.maxFile) + '。'); continue; }
      addItem(f);
    }
    refresh();
  }

  function addItem(file) {
    var item = { file: file, state: 'waiting', hash: null };
    // A div bar whose width comes from classes p0..p20 (5% steps), so no
    // inline styles are needed under the strict CSP (WebKit reports even
    // the internal styles of <progress>).
    var fill = PB.el('i');
    var bar = PB.el('div', { class: 'bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100' }, [fill]);
    var stateEl = PB.el('span', { class: 'qstate', text: PB.size(file.size) });
    var rm = PB.el('button', { class: 'qremove', type: 'button', 'aria-label': '移除', text: '✕',
      onclick: function () {
        if (busy) return;
        queue.splice(queue.indexOf(item), 1);
        queueEl.removeChild(item.li);
        refresh();
      } });
    item.li = PB.el('li', null, [PB.el('span', { class: 'qname', text: file.name }),
      PB.el('span', null, [stateEl, rm]), bar]);
    item.bar = bar; item.fill = fill; item.stateEl = stateEl; item.rm = rm;
    queue.push(item);
    queueEl.appendChild(item.li);
  }

  picker.addEventListener('change', function () { addFiles(picker.files); picker.value = ''; });

  // --------------------------------------------------------------- tus --
  function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function fingerprint(f) { return 'pb_up_' + [f.name, f.size, f.lastModified, f.type].join('|'); }
  function store(k, v) { try { if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) {} }
  function load(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }

  function tusHeaders(extra) {
    var h = { 'Tus-Resumable': '1.0.0', 'Authorization': 'Bearer ' + PB.password() };
    for (var k in extra) h[k] = extra[k];
    return h;
  }

  // Transient failures (rate limiting, server restart, flaky network) are
  // retried with backoff; anything else is reported to the user.
  function retryable(status) { return status === 0 || status === 429 || status >= 500 && status !== 507; }

  function createUpload(name, size, type, attempt) {
    attempt = attempt || 0;
    return fetch('/files/', { method: 'POST', headers: tusHeaders({
      'Upload-Length': String(size),
      'Upload-Metadata': 'filename ' + b64(name) + ',filetype ' + b64(type || '')
    }) }).then(function (r) {
      if (r.status === 201) {
        return { url: r.headers.get('Location'), hash: r.headers.get('X-Blob-Hash') };
      }
      return r.text().then(function (t) { throw httpError(r.status, t); });
    }, function () { throw httpError(0, '网络错误'); }).catch(function (err) {
      if (retryable(err.status) && attempt < 8) {
        return sleep(Math.min(30000, 1000 * Math.pow(2, attempt))).then(function () {
          return createUpload(name, size, type, attempt + 1);
        });
      }
      throw err;
    });
  }

  function headUpload(url) {
    return fetch(url, { method: 'HEAD', headers: tusHeaders({}) }).then(function (r) {
      if (!r.ok) return null;
      return { offset: Number(r.headers.get('Upload-Offset')), hash: r.headers.get('X-Blob-Hash') };
    });
  }

  function patchChunk(url, offset, blob, onProgress) {
    return new Promise(function (resolve) {
      var xhr = new XMLHttpRequest();
      xhr.open('PATCH', url, true);
      var h = tusHeaders({ 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' });
      for (var k in h) xhr.setRequestHeader(k, h[k]);
      xhr.upload.onprogress = function (e) { if (e.lengthComputable) onProgress(e.loaded); };
      xhr.onload = function () {
        resolve({ status: xhr.status, offset: Number(xhr.getResponseHeader('Upload-Offset')),
                  hash: xhr.getResponseHeader('X-Blob-Hash'), text: xhr.responseText });
      };
      xhr.onerror = xhr.ontimeout = xhr.onabort = function () { resolve({ status: 0 }); };
      xhr.send(blob);
    });
  }

  function httpError(status, text) {
    var e = new Error(text || ('HTTP ' + status));
    e.status = status;
    return e;
  }

  function plainSource(blob) {
    return { size: blob.size, read: function (o, l) { return Promise.resolve(blob.slice(o, o + l)); } };
  }

  // item: { file, source?, encrypted?, fill, bar, stateEl }. Encrypted
  // uploads send ciphertext under an opaque name and are not resumed across
  // page reloads (the key only lives in this page).
  function uploadOne(item) {
    var file = item.file, src = item.source || plainSource(file);
    var size = src.size;
    var key = item.encrypted ? null : fingerprint(file);
    var url = key ? load(key) : null, offset = 0;
    var name = item.encrypted ? 'encrypted.bin' : file.name;
    var type = item.encrypted ? 'application/octet-stream' : file.type;
    function progress(n) {
      var pct = size ? Math.min(100, Math.floor(n / size * 100)) : 100;
      item.fill.className = 'p' + Math.round(pct / 5);
      item.bar.setAttribute('aria-valuenow', String(pct));
      item.stateEl.textContent = pct + '%';
    }
    function begin() {
      if (url) {
        return headUpload(url).then(function (h) {
          if (h && h.hash) return h.hash;
          if (h) { offset = h.offset; return null; }
          url = null; return begin();
        }, function () { return null; });
      }
      return createUpload(name, size, type).then(function (c) {
        url = c.url;
        if (key) store(key, url);
        return c.hash || null;
      });
    }
    function loop(attempt) {
      if (offset >= size && size > 0) return headUpload(url).then(function (h) { return h && h.hash; });
      var end = Math.min(offset + CHUNK, size);
      return src.read(offset, end - offset).then(function (blob) {
        return patchChunk(url, offset, blob, function (n) { progress(offset + n); });
      }).then(function (r) {
          if (r.status === 204) {
            offset = r.offset; progress(offset);
            if (r.hash) return r.hash;
            return loop(0);
          }
          if (r.status === 413 || r.status === 507 || r.status === 401 || r.status === 410 || r.status === 404) {
            // The upload session is gone (expired/failed): start over next time.
            if ((r.status === 410 || r.status === 404) && key) store(key, null);
            throw httpError(r.status, r.text);
          }
          // Network error, conflict or server hiccup: wait, resync, retry.
          if (attempt >= 12) throw httpError(r.status, '网络不稳定，上传失败');
          item.stateEl.textContent = '网络中断，正在重试…';
          return sleep(Math.min(30000, 1000 * Math.pow(2, attempt))).then(function () {
            return headUpload(url).then(function (h) {
              if (h && h.hash) return h.hash;
              if (h) offset = h.offset;
              return loop(attempt + 1);
            }, function () { return loop(attempt + 1); });
          });
        });
    }
    return begin().then(function (doneHash) {
      if (doneHash) return doneHash;
      return loop(0);
    }).then(function (hash) {
      if (key) store(key, null);
      if (!hash) throw httpError(500, '上传未完成');
      item.hash = hash; item.state = 'done';
      item.fill.className = 'p20'; item.stateEl.textContent = '✓';
      return hash;
    });
  }

  // ------------------------------------------------------------- send --
  function friendly(err) {
    var s = err && err.status;
    if (s === 401) return '登录已失效，请重新登录。';
    if (s === 413) return '超过上传额度或文件大小上限。';
    if (s === 507) return '服务器存储空间不足。';
    if (s === 429) return '操作太频繁，请稍后再试。';
    return (err && err.message) || '上传失败，请重试。';
  }

  function lockScreen() {
    if (navigator.wakeLock && navigator.wakeLock.request) {
      navigator.wakeLock.request('screen').then(function (l) { wakeLock = l; }, function () {});
    }
  }
  function unlockScreen() { if (wakeLock) { wakeLock.release(); wakeLock = null; } }

  function shareOptions() {
    return { expires_in: Number(expirySel.value), max_visits: Number($('visits').value) };
  }

  function postShare(payload) {
    function post(attempt) {
      return PB.api('POST', '/api/shares', payload).then(function (r) {
        if (retryable(r.status) && attempt < 5) {
          return sleep(1000 * Math.pow(2, attempt)).then(function () { return post(attempt + 1); });
        }
        if (!r.ok) throw httpError(r.status, (r.data && r.data.message) || '创建分享失败');
        return r.data;
      }, function () {
        if (attempt < 5) return sleep(1000 * Math.pow(2, attempt)).then(function () { return post(attempt + 1); });
        throw httpError(0, '网络错误，请重试');
      });
    }
    return post(0);
  }

  function failed(err) {
    busy = false; unlockScreen(); picker.disabled = false;
    queue.forEach(function (q) { q.rm.hidden = false; });
    showError(friendly(err));
    if (err.status === 401) { PB.clearPassword(); }
    composer.hidden = false;
    if (livePanel) livePanel.hidden = true;
    refresh();
    startBtn.textContent = '继续发送';
  }

  // Encrypt `items` in the browser and upload them with an encrypted manifest.
  // onKey(keyB64) runs before the share exists (live transfers use it to hand
  // the key to a waiting recipient). Resolves to { share, key }.
  function encryptedSend(items, extra, onKey) {
    var key, keyB64, manifestHash;
    return C.newKey().then(function (k) {
      key = k;
      return C.exportKey(k);
    }).then(function (kb) {
      keyB64 = kb;
      items.forEach(function (it) {
        it.nonce = C.nonce();
        it.source = C.encryptedSource(key, it.nonce, it.file);
        it.encrypted = true;
        it.hash = null;
      });
      return C.sealJSON(key, {
        v: 1, title: $('title').value,
        files: items.map(function (it) {
          return { name: it.file.name, size: it.file.size, type: it.file.type, nonce: C.b64u(it.nonce) };
        })
      });
    }).then(function (sealed) {
      var m = { file: sealed, encrypted: true, fill: PB.el('i'), bar: PB.el('div'), stateEl: PB.el('span') };
      return uploadOne(m).then(function (h) { manifestHash = h; });
    }).then(function () {
      var p = Promise.resolve();
      items.forEach(function (it) { p = p.then(function () { return uploadOne(it); }); });
      return p;
    }).then(function () {
      return onKey ? onKey(keyB64) : null;
    }).then(function () {
      var payload = shareOptions();
      payload.encrypted = true;
      payload.files = [{ hash: manifestHash, name: '0.manifest' }].concat(items.map(function (it, i) {
        return { hash: it.hash, name: (i + 1) + '.bin' };
      }));
      for (var k in extra) payload[k] = extra[k];
      return postShare(payload);
    }).then(function (share) { return { share: share, key: keyB64 }; });
  }

  startBtn.addEventListener('click', function () {
    if (busy || !queue.length) return;
    busy = true; showError(''); refresh(); lockScreen();
    picker.disabled = true;
    queue.forEach(function (q) { q.rm.hidden = true; });
    var total = queue.reduce(function (n, q) { return n + q.file.size; }, 0);
    if (canLive && liveBox && liveBox.checked) {
      if (total <= cfg.p2pMax) return startLive();
      showError('文件总大小超过直连上限 ' + PB.size(cfg.p2pMax) + '，改为加密上传到服务器。');
    }
    if (!cfg.allowPlain && !canEncrypt) {
      failed(httpError(0, '这个浏览器不支持加密（需要 HTTPS 和较新的浏览器），无法发送。'));
      return;
    }
    if (canEncrypt && (!cfg.allowPlain || (e2eBox && e2eBox.checked) || (liveBox && liveBox.checked))) {
      startBtn.textContent = '正在加密并上传…';
      encryptedSend(queue, {}).then(function (res) {
        busy = false; unlockScreen();
        showResult(res.share, res.key);
      }).catch(failed);
      return;
    }
    var i = 0;
    function next() {
      if (i >= queue.length) return Promise.resolve();
      var item = queue[i++];
      if (item.hash) return next();
      return uploadOne(item).then(next);
    }
    next().then(function () {
      startBtn.textContent = '正在生成分享…';
      var payload = shareOptions();
      payload.title = $('title').value;
      payload.files = queue.map(function (q) { return { hash: q.hash, name: q.file.name }; });
      return postShare(payload);
    }).then(function (share) {
      busy = false; unlockScreen();
      showResult(share);
    }).catch(failed);
  });

  // ------------------------------------------------------------- live --
  // Direct browser-to-browser transfer over a WebRTC data channel (DTLS:
  // encrypted end to end, the server only relays signalling). Anything the
  // recipient has not confirmed is sent through the server, encrypted, when
  // the connection cannot be made or breaks.
  var PIECE = 64 * 1024;
  var CONNECT_TIMEOUT = 15000;

  function startLive() {
    startBtn.textContent = '正在创建实时传…';
    PB.api('POST', '/api/live', { files: queue.map(function (q) { return { size: q.file.size }; }) })
      .then(function (r) {
        if (!r.ok) throw httpError(r.status, (r.data && r.data.message) || '无法创建实时传');
        runLive(r.data);
      }).catch(failed);
  }

  function runLive(room) {
    var ws, pc, dc, peerPub = null, timer = null, fellBack = false, done = false, got = {};
    composer.hidden = true;
    livePanel.hidden = false;
    livePanel.innerHTML = '';
    var status = PB.el('p', { class: 'notice', text: '等待对方打开…对方在首页输入取件码，或扫描二维码。请保持此页面打开。' });
    var giveUp = PB.el('button', { class: 'btn', type: 'button', text: '不等了，直接上传' });
    giveUp.addEventListener('click', function () { fallback('manual'); });
    var copy = PB.el('button', { class: 'btn primary', type: 'button', text: '复制链接' });
    copy.addEventListener('click', function () { PB.copy(room.url, copy); });
    livePanel.appendChild(PB.el('div', { class: 'result' }, [
      PB.el('p', { class: 'muted', text: '实时传：对方现在打开即可直接接收（端到端加密）' }),
      PB.el('div', { class: 'code', text: room.code }),
      PB.el('p', { class: 'link' }, [PB.el('a', { href: room.url, target: '_blank', rel: 'noopener', text: room.url })]),
      PB.el('img', { class: 'qr', src: '/l/' + room.room + '/qr.svg', alt: '二维码' }),
      status,
      PB.el('div', { class: 'actions' }, [copy, giveUp])
    ]));
    livePanel.appendChild(queueEl);
    function say(t) { status.textContent = t; }
    function log() { if (window.console) console.info.apply(console, ['[live] sender'].concat([].slice.call(arguments))); }
    function sendWS(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

    function closePeer() {
      if (timer) { clearTimeout(timer); timer = null; }
      try { if (dc) dc.close(); } catch (e) {}
      try { if (pc) pc.close(); } catch (e) {}
      pc = dc = null;
    }

    var iceServers = Array.isArray(room.ice_servers) ? room.ice_servers : [];

    function startPeer() {
      log('startPeer', fellBack, done);
      if (fellBack || done) return;
      try { openPeer(); } catch (e) { log('peer setup failed', e && e.message); fallback('error'); }
    }

    function openPeer() {
      closePeer();
      var conf = { iceServers: iceServers };
      if (forceP2PFail) conf.iceTransportPolicy = 'relay';
      pc = new RTCPeerConnection(conf);
      dc = pc.createDataChannel('files', { ordered: true });
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = 1024 * 1024;
      pc.onicecandidate = function (e) { if (e.candidate) sendWS({ t: 'signal', data: { candidate: e.candidate } }); };
      pc.onconnectionstatechange = function () {
        log('connection', pc && pc.connectionState);
        if (pc && pc.connectionState === 'failed') fallback('failed');
      };
      dc.onopen = function () { log('channel open'); clearTimeout(timer); timer = null; sendFiles(dc); };
      dc.onclose = function () { if (!done) fallback('closed'); };
      dc.onmessage = function (ev) {
        var m = JSON.parse(ev.data);
        if (m.t === 'got') {
          got[m.i] = true;
          var it = queue[m.i];
          it.fill.className = 'p20'; it.stateEl.textContent = '✓';
        } else if (m.t === 'ack') {
          finishDirect();
        }
      };
      pc.createOffer().then(function (o) { return pc.setLocalDescription(o); }).then(function () {
        sendWS({ t: 'signal', data: { sdp: pc.localDescription, ice: iceServers } });
      }).catch(function (e) { log('offer failed', e && e.message); fallback('error'); });
      say('对方已打开，正在建立直连…');
      timer = setTimeout(function () { fallback('timeout'); }, CONNECT_TIMEOUT);
    }

    function waitDrain(channel) {
      if (channel.bufferedAmount <= channel.bufferedAmountLowThreshold) return Promise.resolve();
      return new Promise(function (resolve) {
        channel.onbufferedamountlow = function () { channel.onbufferedamountlow = null; resolve(); };
      });
    }

    function sendFiles(channel) {
      say('已直接连接对方（端到端加密，不经过服务器），正在发送…');
      channel.send(JSON.stringify({ t: 'meta', files: queue.map(function (q) {
        return { name: q.file.name, size: q.file.size, type: q.file.type };
      }) }));
      var p = Promise.resolve();
      queue.forEach(function (it, i) {
        p = p.then(function () {
          if (fellBack) throw new Error('stopped');
          channel.send(JSON.stringify({ t: 'file', i: i }));
          var off = 0, f = it.file;
          function piece() {
            if (off >= f.size) { channel.send(JSON.stringify({ t: 'end', i: i })); return Promise.resolve(); }
            return waitDrain(channel).then(function () {
              if (channel.readyState !== 'open') throw new Error('closed');
              return f.slice(off, off + PIECE).arrayBuffer();
            }).then(function (buf) {
              channel.send(buf);
              off += buf.byteLength;
              var pct = f.size ? Math.floor(off / f.size * 100) : 100;
              it.fill.className = 'p' + Math.round(pct / 5);
              it.stateEl.textContent = pct + '%';
              return piece();
            });
          }
          return piece();
        });
      });
      p.then(function () { channel.send(JSON.stringify({ t: 'done' })); })
        .catch(function () { /* fallback() takes over */ });
    }

    function finishDirect() {
      if (done) return;
      done = true;
      closePeer();
      if (ws) ws.close();
      busy = false; unlockScreen();
      giveUp.hidden = true;
      say('✓ 已直接发送完成，文件没有经过服务器。');
    }

    function fallback(reason) {
      log('fallback', reason, fellBack, done);
      if (fellBack || done) return;
      fellBack = true;
      closePeer();
      giveUp.hidden = true;
      var remaining = queue.filter(function (q, i) { return !got[i]; });
      var sent = queue.length - remaining.length;
      if (!remaining.length) { finishDirect(); return; }
      say((reason === 'manual' ? '' : '直连不可用，') + '正在加密上传' +
          (sent ? '剩下的 ' + remaining.length + ' 个文件（' + sent + ' 个已直接送达）' : '') + '…');
      encryptedSend(remaining, { live_room: room.room }, function (keyB64) {
        // Hand the key to a waiting recipient, wrapped so the server can't read it.
        if (!peerPub) return null;
        return C.wrapFor(peerPub, keyB64).then(function (w) {
          sendWS({ t: 'key', epk: w.epk, iv: w.iv, wrapped: w.wrapped });
          return sleep(300);
        });
      }).then(function (res) {
        busy = false; unlockScreen();
        livePanel.hidden = true;
        showResult(res.share, res.key, { live: true, direct: sent });
        if (ws) ws.close();
      }).catch(function (err) { log('fallback failed', err && err.message); failed(err); });
    }

    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    function connect() {
      ws = new WebSocket(proto + location.host + room.ws_path + '?role=s&k=' + encodeURIComponent(room.token));
      ws.onopen = function () { log('ws open'); };
      ws.onmessage = function (ev) {
        var m = JSON.parse(ev.data);
        log('ws', m.t);
        if (m.t === 'hello' && m.peer_present) startPeer();
        else if (m.t === 'peer-joined') startPeer();
        else if (m.t === 'key' && m.pub) peerPub = m.pub;
        else if (m.t === 'signal' && pc) {
          var d = m.data;
          if (d.sdp) pc.setRemoteDescription(d.sdp).catch(function () {});
          else if (d.candidate) pc.addIceCandidate(d.candidate).catch(function () {});
        } else if (m.t === 'closed') {
          fallback('expired');
        }
      };
      ws.onclose = function (e) {
        log('ws closed', e && e.code);
        if (!done && !fellBack) setTimeout(connect, 2000);
      };
    }
    connect();
  }

  // keyB64: end-to-end encrypted share; the key travels in the link fragment.
  function showResult(s, keyB64, info) {
    info = info || {};
    composer.hidden = true;
    result.hidden = false;
    result.innerHTML = '';
    var link = keyB64 ? s.url + '#k=' + keyB64 : s.url;
    var files = keyB64 ? s.file_count - 1 : s.file_count;  // minus the manifest
    var copyLink = PB.el('button', { class: 'btn primary', type: 'button', text: '复制链接' });
    copyLink.addEventListener('click', function () { PB.copy(link, copyLink); });
    var copyAll = PB.el('button', { class: 'btn', type: 'button', text: keyB64 ? '复制链接和说明' : '复制链接和取件码' });
    copyAll.addEventListener('click', function () {
      PB.copy(keyB64
        ? '我给你发了 ' + files + ' 个加密文件，请用浏览器打开完整链接下载：' + link + ' （' + PB.duration(s.expires_in) + '内有效）'
        : '我给你发了 ' + s.file_count + ' 个文件，打开链接即可下载：' + s.url + ' （取件码 ' + s.code + '，' +
          PB.duration(s.expires_in) + '内有效）', copyAll);
    });
    var actions = [copyLink, copyAll];
    if (navigator.share) {
      var shareBtn = PB.el('button', { class: 'btn', type: 'button', text: '分享…' });
      shareBtn.addEventListener('click', function () {
        navigator.share(keyB64 ? { title: '文件', url: link } : { title: '文件', text: '取件码 ' + s.code, url: s.url })
          .catch(function () {});
      });
      actions.push(shareBtn);
    }
    var again = PB.el('button', { class: 'btn', type: 'button', text: '再发一份' });
    again.addEventListener('click', function () { location.reload(); });
    actions.push(again);

    var head = keyB64
      ? (info.live ? '直连没有成功，文件已加密上传。对方如果还开着接收页，会自动跳转；之后请把下面的完整链接发给对方'
                   : '加密发送成功！请把下面的完整链接发给对方（链接里含解密密钥，服务器看不到文件）')
      : '发送成功！对方输入取件码或打开链接即可下载';
    result.appendChild(PB.el('div', { class: 'result' }, [
      PB.el('p', { class: 'muted', text: head }),
      keyB64 ? null : PB.el('div', { class: 'code', text: s.code }),
      PB.el('p', { class: 'link' }, [PB.el('a', { href: link, target: '_blank', rel: 'noopener', text: link })]),
      keyB64 ? null : PB.el('img', { class: 'qr', src: '/p/' + s.slug + '/qr.svg', alt: '二维码' }),
      PB.el('p', { class: 'muted small', text: files + ' 个文件 · ' +
        PB.duration(s.expires_in) + '后过期' + (s.max_visits ? ' · 可打开 ' + s.max_visits + ' 次' : '') +
        (info.direct ? ' · 另有 ' + info.direct + ' 个已直接送达' : '') }),
      PB.el('div', { class: 'actions' }, actions)
    ]));
  }
})();
