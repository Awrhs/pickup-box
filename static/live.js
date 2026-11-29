/* Live transfer, recipient side: join the room over WebSocket, answer the
 * sender's WebRTC offer, receive files over the (DTLS-encrypted) data channel.
 * If the sender falls back to the server, receive the content key wrapped with
 * our ECDH key and go to the encrypted share page. */
(function () {
  'use strict';
  var PB = window.PB, C = window.PBCrypto;
  var root = document.getElementById('live');
  if (!root) return;
  var room = root.getAttribute('data-room');
  var status = document.getElementById('live-status');
  var list = document.getElementById('live-files');
  function say(msg, isError) { status.textContent = msg; status.className = isError ? 'error' : 'notice'; }
  function log() { if (window.console) console.info.apply(console, ['[live] recipient'].concat([].slice.call(arguments))); }

  if (!window.RTCPeerConnection || !window.WebSocket || !C.available) {
    say('这个浏览器不支持实时接收。请让发送方点“直接上传”，然后用取件码取件。', true);
  }

  var ws, pc, dc, ecdh, contentKey = null, pendingFallback = null, finished = false;
  var meta = null, cur = null, received = 0;

  function sendWS(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }
  function signal(data) { sendWS({ t: 'signal', data: data }); }

  function save(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = PB.el('a', { href: url, download: name });
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 120000);
  }

  function fileRow(f, i) {
    var state = PB.el('span', { class: 'size', text: PB.size(f.size) });
    var btn = PB.el('button', { class: 'btn', type: 'button', text: '保存', disabled: 'disabled' });
    list.appendChild(PB.el('li', { class: 'file-row' }, [PB.el('span', { class: 'name', text: f.name }), state, btn]));
    f.state = state; f.btn = btn; f.parts = []; f.got = 0;
    btn.addEventListener('click', function () { if (f.blob) save(f.blob, f.name); });
  }

  function goFallback() {
    if (!pendingFallback || !contentKey) return;
    location.href = pendingFallback + '#k=' + contentKey;
  }

  function onData(ev) {
    if (typeof ev.data === 'string') {
      var m = JSON.parse(ev.data);
      if (m.t === 'meta') {
        meta = m.files; list.innerHTML = '';
        meta.forEach(fileRow);
        say('已直接连接发送方（端到端加密，文件不经过服务器），正在接收…');
      } else if (m.t === 'file') {
        cur = meta[m.i];
      } else if (m.t === 'end') {
        var f = meta[m.i];
        f.blob = new Blob(f.parts, { type: f.type || 'application/octet-stream' });
        f.parts = null;
        f.state.textContent = '✓ ' + PB.size(f.size);
        f.btn.removeAttribute('disabled');
        dc.send(JSON.stringify({ t: 'got', i: m.i }));
        cur = null;
      } else if (m.t === 'done') {
        finished = true;
        dc.send(JSON.stringify({ t: 'ack' }));
        say('✓ 全部接收完成（直连，文件未经过服务器）。点“保存”把文件存到本机。');
        var all = PB.el('button', { class: 'btn primary', type: 'button', text: '全部保存' });
        all.addEventListener('click', function () { meta.forEach(function (f) { if (f.blob) save(f.blob, f.name); }); });
        list.parentNode.insertBefore(PB.el('p', null, [all]), list);
      }
      return;
    }
    if (!cur) return;
    cur.parts.push(ev.data);
    cur.got += ev.data.byteLength;
    received += ev.data.byteLength;
    cur.state.textContent = Math.floor(cur.got / Math.max(1, cur.size) * 100) + '%';
  }

  function setupPeer(iceServers) {
    pc = new RTCPeerConnection({ iceServers: Array.isArray(iceServers) ? iceServers : [] });
    pc.onicecandidate = function (e) { if (e.candidate) signal({ candidate: e.candidate }); };
    pc.ondatachannel = function (e) {
      dc = e.channel;
      dc.binaryType = 'arraybuffer';
      dc.onmessage = onData;
    };
    pc.onconnectionstatechange = function () {
      if (pc.connectionState === 'failed' && !finished) say('直连失败，正在等待发送方改为加密上传…');
    };
  }

  function onSignal(data) {
    log('signal', data.sdp ? data.sdp.type : 'candidate');
    var p = Promise.resolve();
    if (data.sdp) {
      if (!pc) {
        try { setupPeer(data.ice); } catch (e) { log('peer setup failed', e && e.message); return; }
      }
      p = pc.setRemoteDescription(data.sdp).then(function () {
        if (data.sdp.type === 'offer') {
          return pc.createAnswer().then(function (a) { return pc.setLocalDescription(a); })
            .then(function () { signal({ sdp: pc.localDescription }); });
        }
      });
    } else if (data.candidate && pc) {
      p = pc.addIceCandidate(data.candidate);
    }
    p.catch(function (e) { log('signal error', e && e.message); });
  }

  function sendKey() {
    if (!ecdh) return;
    C.exportPub(ecdh).then(function (pub) { sendWS({ t: 'key', pub: pub }); });
  }

  function connect() {
    var proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    ws = new WebSocket(proto + location.host + '/ws/live/' + room + '?role=r');
    ws.onmessage = function (ev) {
      var m = JSON.parse(ev.data);
      log('ws', m.t);
      if (m.t === 'hello') {
        say(m.peer_present ? '已找到发送方，正在建立直连…' : '等待发送方…请保持此页面打开。');
        sendKey();
      } else if (m.t === 'peer-joined') {
        sendKey();
      } else if (m.t === 'signal') {
        onSignal(m.data);
      } else if (m.t === 'key' && m.wrapped && ecdh) {
        C.unwrap(ecdh, m).then(function (k) { contentKey = k; goFallback(); });
      } else if (m.t === 'fallback') {
        pendingFallback = m.url;
        say('直连不可用，发送方已改为加密上传，正在打开取件页…');
        goFallback();
        // A share that predates our key exchange: the sender's link has the key.
        setTimeout(function () { if (!contentKey) location.href = m.url; }, 15000);
      } else if (m.t === 'busy') {
        say('已经有人在接收这个实时传。', true);
      } else if (m.t === 'closed') {
        if (!finished) say('实时传已结束。', true);
      } else if (m.t === 'peer-left' && !finished && !pendingFallback) {
        say('发送方暂时离开了，正在等待…');
      }
    };
    ws.onclose = function () {
      if (!finished && !pendingFallback) setTimeout(connect, 3000);
    };
  }

  if (C.available) {
    C.ecdhPair().then(function (kp) { ecdh = kp; connect(); });
  }
})();
