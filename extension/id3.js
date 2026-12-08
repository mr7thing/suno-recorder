// ===================================================================
// Suno Recorder — ID3v2 歌词帧注入
// -------------------------------------------------------------------
// 为什么要自己写：ffmpeg 的 `-metadata lyrics=` 在部分构建里会退化成
// TXXX:lyrics（自定义文本帧），播放器读不到"歌词"。这里直接在
// ffmpeg 产出的 mp3 上补一个标准 USLT 帧（ID3v2.3，UTF-16 + BOM）。
//
// 只做一件事：解析现有 ID3v2 标签 → 去掉旧 USLT / TXXX:lyrics →
// 追加新 USLT → 重算标签长度 → 拼回音频数据。
// ===================================================================

(function (global) {
  'use strict';

  const BOM = [0xff, 0xfe];

  function utf16le(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) {
      const code = str.charCodeAt(i);
      out.push(code & 0xff, (code >> 8) & 0xff);
    }
    return out;
  }

  function asciiBytes(str) {
    const out = [];
    for (let i = 0; i < str.length; i++) out.push(str.charCodeAt(i) & 0xff);
    return out;
  }

  function synchsafe(n) {
    return [(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f];
  }

  function readSynchsafe(b, o) {
    return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
  }

  // 支持的帧：{ id, flags, body: Uint8Array }
  function parseTag(bytes) {
    if (bytes.length < 10) return null;
    if (String.fromCharCode(bytes[0], bytes[1], bytes[2]) !== 'ID3') return null;
    const version = bytes[3];
    const flags = bytes[5];
    const size = readSynchsafe(bytes, 6);
    const tagEnd = Math.min(bytes.length, 10 + size);

    const frames = [];
    let off = 10;
    // 扩展头：跳过
    if (flags & 0x40) {
      const extSize = version === 4 ? readSynchsafe(bytes, off) : ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]);
      off += 4 + Math.max(0, extSize - 4);
      if (version === 3) off = 10 + 4 + extSize;
    }
    // 某些标签带 unsynchronisation，改起来风险大，直接放弃注入让调用方保留原样
    if (flags & 0x80) return { version, frames, tagEnd, dirty: true };

    while (off + 10 <= tagEnd) {
      const id = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const fsize = version === 4 ? readSynchsafe(bytes, off + 4) : ((bytes[off + 4] << 24) | (bytes[off + 5] << 16) | (bytes[off + 6] << 8) | bytes[off + 7]);
      const fflags = (bytes[off + 8] << 8) | bytes[off + 9];
      const body = bytes.subarray(off + 10, off + 10 + fsize);
      frames.push({ id, flags: fflags, body });
      off += 10 + fsize;
    }
    return { version, frames, tagEnd };
  }

  // TXXX 帧的描述文本（用于判断是不是 lyrics 那种伪帧）
  function txxxDesc(body) {
    if (!body || !body.length) return '';
    const enc = body[0];
    const rest = body.subarray(1);
    if (enc === 0) {
      const end = rest.indexOf(0);
      return bufToStr(rest.subarray(0, end < 0 ? rest.length : end), 0);
    }
    // UTF-16：到 00 00 为止
    let end = -1;
    for (let i = 0; i + 1 < rest.length; i += 2) {
      if (rest[i] === 0 && rest[i + 1] === 0) { end = i; break; }
    }
    return bufToStr(rest.subarray(0, end < 0 ? rest.length : end), 1);
  }

  function bufToStr(buf, enc) {
    if (enc === 1 || enc === 2) {
      let s = '';
      for (let i = 0; i + 1 < buf.length; i += 2) s += String.fromCharCode(buf[i] | (buf[i + 1] << 8));
      return s.replace(/^\uFEFF/, '');
    }
    let s = '';
    for (let i = 0; i < buf.length; i++) s += String.fromCharCode(buf[i]);
    return s;
  }

  function buildUSLT(lyrics, lang, desc) {
    const body = [];
    body.push(0x01);                       // UTF-16 with BOM
    body.push(...asciiBytes((lang || 'eng').slice(0, 3)));
    body.push(...BOM, 0x00, 0x00);         // 空描述
    body.push(...BOM);
    body.push(...utf16le(String(lyrics || '')));
    return { id: 'USLT', flags: 0, body };
  }

  function buildTag(version, frames) {
    const chunks = [];
    let size = 0;
    for (const f of frames) {
      const b = f.body;
      const head = [
        ...asciiBytes(f.id),
        (b.length >>> 24) & 0xff, (b.length >>> 16) & 0xff, (b.length >>> 8) & 0xff, b.length & 0xff,
        (f.flags >> 8) & 0xff, f.flags & 0xff,
      ];
      chunks.push(head, Array.from(b));
      size += 10 + b.length;
    }
    const out = new Uint8Array(10 + size);
    out.set([0x49, 0x44, 0x33, version, 0x00, 0x00], 0); // "ID3" + ver + flags 0
    out.set(synchsafe(size), 6);
    let off = 10;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    return out;
  }

  /**
   * 把歌词写进 mp3 的 USLT 帧。
   * @param {Uint8Array} bytes 原始 mp3
   * @param {string} lyrics 歌词（保留换行）
   * @returns {Uint8Array} 新的 mp3
   */
  function injectLyrics(bytes, lyrics) {
    const text = String(lyrics || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return bytes;

    const tag = parseTag(bytes);
    if (tag && tag.dirty) return bytes; // unsynchronisation，别动

    const keep = [];
    if (tag) {
      for (const f of tag.frames) {
        if (f.id === 'USLT') continue;
        if (f.id === 'TXXX') {
          const d = txxxDesc(f.body).toLowerCase();
          if (d === 'lyrics' || d === 'uslt' || d === 'unsyncedlyrics') continue;
        }
        keep.push({ id: f.id, flags: f.flags, body: f.body });
      }
    }
    keep.push(buildUSLT(text, 'eng', ''));

    const version = tag && tag.version === 4 ? 4 : 3;
    const head = buildTag(version, keep);
    const rest = tag ? bytes.subarray(tag.tagEnd) : bytes;
    const out = new Uint8Array(head.length + rest.length);
    out.set(head, 0);
    out.set(rest, head.length);
    return out;
  }

  global.SunoID3 = { injectLyrics, parseTag, txxxDesc };
})(typeof self !== 'undefined' ? self : globalThis);
