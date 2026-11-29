/* End-to-end encryption helpers (WebCrypto).
 *
 * Files are encrypted in the browser before they leave it, so the server
 * only ever stores ciphertext:
 *   - one random AES-256-GCM content key per share;
 *   - each file is cut into 1 MiB plaintext chunks; chunk i is encrypted with
 *     IV = 8-byte per-file random nonce || uint32 big-endian i, so every chunk
 *     is authenticated and can be produced or checked independently;
 *   - names, sizes and types travel in an encrypted manifest (file #1 of the
 *     share): the server never sees file names either;
 *   - the content key goes in the URL fragment (#k=...), which browsers never
 *     send to the server, or, for live transfers, wrapped with an ECDH (P-256)
 *     key agreed with the recipient's page.
 */
(function () {
  'use strict';
  var C = window.PBCrypto = {};
  var subtle = window.crypto && window.crypto.subtle;
  C.available = !!(subtle && window.isSecureContext !== false);
  C.CHUNK = 1024 * 1024;
  var TAG = 16;
  C.ENC_CHUNK = C.CHUNK + TAG;

  C.b64u = function (buf) {
    var bytes = new Uint8Array(buf), s = '';
    for (var i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  C.unb64u = function (str) {
    str = String(str).replace(/-/g, '+').replace(/_/g, '/');
    while (str.length % 4) str += '=';
    var s = atob(str), out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  };

  C.chunks = function (plainSize) { return Math.max(1, Math.ceil(plainSize / C.CHUNK)); };
  C.encSize = function (plainSize) { return plainSize + C.chunks(plainSize) * TAG; };

  function iv(nonce, i) {
    var b = new Uint8Array(12);
    b.set(nonce, 0);
    new DataView(b.buffer).setUint32(8, i);
    return b;
  }
  C.nonce = function () { return window.crypto.getRandomValues(new Uint8Array(8)); };

  C.newKey = function () {
    return subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
  };
  C.exportKey = function (key) { return subtle.exportKey('raw', key).then(C.b64u); };
  C.importKey = function (b64) {
    return subtle.importKey('raw', C.unb64u(b64), { name: 'AES-GCM' }, true, ['encrypt', 'decrypt']);
  };

  function blobBuffer(blob) {
    if (blob.arrayBuffer) return blob.arrayBuffer();
    return new Promise(function (resolve, reject) {
      var r = new FileReader();
      r.onload = function () { resolve(r.result); };
      r.onerror = function () { reject(r.error); };
      r.readAsArrayBuffer(blob);
    });
  }

  C.encryptChunk = function (key, nonce, file, i) {
    var start = i * C.CHUNK, end = Math.min(file.size, start + C.CHUNK);
    return blobBuffer(file.slice(start, end)).then(function (buf) {
      return subtle.encrypt({ name: 'AES-GCM', iv: iv(nonce, i) }, key, buf);
    }).then(function (ct) { return new Uint8Array(ct); });
  };

  // An upload source producing ciphertext for any byte range on demand
  // (resumable uploads may restart at any offset; encryption is deterministic
  // for a given key/nonce, so re-encrypting a chunk yields the same bytes).
  C.encryptedSource = function (key, nonce, file) {
    var size = C.encSize(file.size);
    return {
      size: size,
      read: function (offset, len) {
        var end = Math.min(size, offset + len);
        if (end <= offset) return Promise.resolve(new Blob([]));
        var first = Math.floor(offset / C.ENC_CHUNK), last = Math.floor((end - 1) / C.ENC_CHUNK);
        var parts = [], p = Promise.resolve();
        for (var i = first; i <= last; i++) {
          (function (i) {
            p = p.then(function () { return C.encryptChunk(key, nonce, file, i); })
                 .then(function (ct) { parts.push(ct); });
          })(i);
        }
        return p.then(function () {
          var base = first * C.ENC_CHUNK;
          return new Blob(parts).slice(offset - base, end - base);
        });
      }
    };
  };

  // Decrypt a streamed ciphertext (fetch Response) into a Blob.
  C.decryptResponse = function (key, nonce, resp, onProgress) {
    var reader = resp.body.getReader();
    var pending = [], pendingLen = 0, index = 0, done = 0, out = [], chain = Promise.resolve();

    function take(n) {
      var buf = new Uint8Array(n), off = 0;
      while (off < n) {
        var head = pending[0], need = n - off;
        if (head.length <= need) { buf.set(head, off); off += head.length; pending.shift(); }
        else { buf.set(head.subarray(0, need), off); pending[0] = head.subarray(need); off += need; }
      }
      pendingLen -= n;
      return buf;
    }
    function decrypt(ct) {
      var i = index++;
      chain = chain.then(function () {
        return subtle.decrypt({ name: 'AES-GCM', iv: iv(nonce, i) }, key, ct);
      }).then(function (pt) {
        out.push(new Blob([pt]));
        done += pt.byteLength;
        if (onProgress) onProgress(done);
      });
    }
    function pump() {
      return reader.read().then(function (r) {
        if (r.done) {
          if (pendingLen > 0 || index === 0) decrypt(take(pendingLen));
          return chain.then(function () { return new Blob(out); });
        }
        pending.push(r.value); pendingLen += r.value.length;
        while (pendingLen >= C.ENC_CHUNK) decrypt(take(C.ENC_CHUNK));
        return chain.then(pump);
      });
    }
    return pump();
  };

  // Small messages (the manifest): 12-byte random IV || AES-GCM ciphertext.
  C.sealJSON = function (key, obj) {
    var nonce = window.crypto.getRandomValues(new Uint8Array(12));
    var data = new TextEncoder().encode(JSON.stringify(obj));
    return subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, data).then(function (ct) {
      return new Blob([nonce, new Uint8Array(ct)]);
    });
  };
  C.openJSON = function (key, buf) {
    var bytes = new Uint8Array(buf);
    return subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12) }, key, bytes.subarray(12))
      .then(function (pt) { return JSON.parse(new TextDecoder().decode(pt)); });
  };

  // ---- ECDH key agreement (live transfers) ----
  C.ecdhPair = function () {
    return subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
  };
  C.exportPub = function (kp) { return subtle.exportKey('raw', kp.publicKey).then(C.b64u); };
  function shared(priv, pubB64) {
    return subtle.importKey('raw', C.unb64u(pubB64), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
      .then(function (pub) {
        return subtle.deriveKey({ name: 'ECDH', public: pub }, priv,
          { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      });
  }
  // Sender: wrap the raw content key for the holder of `peerPub`.
  C.wrapFor = function (peerPub, contentKeyB64) {
    var mine;
    return C.ecdhPair().then(function (kp) {
      mine = kp;
      return shared(kp.privateKey, peerPub);
    }).then(function (k) {
      var nonce = window.crypto.getRandomValues(new Uint8Array(12));
      return subtle.encrypt({ name: 'AES-GCM', iv: nonce }, k, C.unb64u(contentKeyB64)).then(function (ct) {
        return C.exportPub(mine).then(function (epk) {
          return { epk: epk, iv: C.b64u(nonce), wrapped: C.b64u(ct) };
        });
      });
    });
  };
  // Recipient: unwrap with our private key; resolves to the content key (b64u).
  C.unwrap = function (kp, msg) {
    return shared(kp.privateKey, msg.epk).then(function (k) {
      return subtle.decrypt({ name: 'AES-GCM', iv: C.unb64u(msg.iv) }, k, C.unb64u(msg.wrapped));
    }).then(C.b64u);
  };

  // Key from the URL fragment: #k=<b64u>
  C.keyFromHash = function () {
    var m = /(?:^#|&)k=([A-Za-z0-9_-]+)/.exec(location.hash || '');
    return m ? m[1] : null;
  };
})();
