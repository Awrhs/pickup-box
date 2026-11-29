/* Encrypted share page: the key comes from the URL fragment (never sent to
 * the server); the manifest (file #1) and every file are decrypted here. */
(function () {
  'use strict';
  var PB = window.PB, C = window.PBCrypto;
  var root = document.getElementById('e2e');
  if (!root) return;
  var slug = root.getAttribute('data-slug'), token = root.getAttribute('data-token');
  var status = document.getElementById('e2e-status');
  var list = document.getElementById('e2e-files');
  var allBox = document.getElementById('e2e-all');

  function say(msg, isError) { status.textContent = msg; status.className = isError ? 'error' : 'notice'; }
  function fileUrl(seq) { return '/p/' + slug + '/f/' + seq + '?t=' + encodeURIComponent(token) + '&dl=1'; }

  if (!C.available) { say('这个浏览器不支持解密（需要 HTTPS 和较新的浏览器）。', true); return; }
  var keyB64 = C.keyFromHash();
  if (!keyB64) {
    say('这是端到端加密的分享：请使用发送者给你的完整链接打开（链接中 # 后面的部分就是解密密钥）。', true);
    return;
  }

  function save(blob, name) {
    var url = URL.createObjectURL(blob);
    var a = PB.el('a', { href: url, download: name });
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 120000);
  }

  var key, manifest;
  C.importKey(keyB64).then(function (k) {
    key = k;
    return fetch(fileUrl(1), { credentials: 'same-origin' });
  }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.arrayBuffer();
  }).then(function (buf) {
    return C.openJSON(key, buf);
  }).then(function (m) {
    manifest = m;
    if (m.title) document.querySelector('#e2e h1').textContent = m.title;
    say('🔒 已在本机解密。共 ' + m.files.length + ' 个文件，点“下载”时才会解密对应文件。');
    m.files.forEach(function (f, i) {
      var btn = PB.el('button', { class: 'btn', type: 'button', text: '下载' });
      var state = PB.el('span', { class: 'size', text: PB.size(f.size) });
      btn.addEventListener('click', function () { download(i, btn, state); });
      var row = PB.el('li', { class: 'file-row' }, [
        PB.el('span', { class: 'name', text: f.name }), state, btn
      ]);
      list.appendChild(row);
      f.btn = btn; f.state = state; f.row = row;
    });
    previews(m.files);
    allBox.hidden = m.files.length < 2;
    allBox.querySelector('button').addEventListener('click', function () {
      var p = Promise.resolve();
      m.files.forEach(function (f, i) { p = p.then(function () { return download(i, f.btn, f.state); }); });
    });
  }).catch(function () {
    say('解密失败：链接不完整或密钥不正确，或者分享已失效。', true);
  });

  // Images are decrypted here and shown as previews (the server cannot make
  // thumbnails of ciphertext). Small files only, one after another.
  var PREVIEW_MAX = 15 * 1024 * 1024;
  var cache = {};
  function previews(files) {
    var p = Promise.resolve();
    files.forEach(function (f, i) {
      if (!/^image\/(jpeg|png|gif|webp|avif)$/.test(f.type || '') || f.size > PREVIEW_MAX) return;
      p = p.then(function () { return decryptFile(i); }).then(function (blob) {
        var img = PB.el('img', { class: 'e2e-thumb', alt: f.name, src: URL.createObjectURL(blob) });
        f.row.insertBefore(img, f.row.firstChild);
      }).catch(function () {});
    });
  }

  function decryptFile(i, onProgress) {
    if (cache[i]) return Promise.resolve(cache[i]);
    var f = manifest.files[i];
    return fetch(fileUrl(i + 2), { credentials: 'same-origin' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return C.decryptResponse(key, C.unb64u(f.nonce), r, onProgress);
    }).then(function (blob) {
      var typed = new Blob([blob], { type: f.type || 'application/octet-stream' });
      if (f.size <= PREVIEW_MAX) cache[i] = typed;
      return typed;
    });
  }

  function download(i, btn, state) {
    var f = manifest.files[i];
    btn.disabled = true;
    return decryptFile(i, function (n) {
      state.textContent = Math.floor(n / Math.max(1, f.size) * 100) + '%';
    }).then(function (blob) {
      save(blob, f.name);
      state.textContent = '✓ ' + PB.size(f.size);
      btn.disabled = false;
    }).catch(function () {
      state.textContent = '解密失败';
      btn.disabled = false;
    });
  }
})();
