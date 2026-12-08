// ===================================================================
// Suno Recorder — 页面探针（MAIN world）
// -------------------------------------------------------------------
// 2026-12 改版后的真实情况（实测于 suno.com/song/*）：
//   · 歌曲数据来自 Next.js App Router 的 RSC flight 数据，内联在
//     <script>self.__next_f.push([...])</script> 里，没有可拦截的 /api/ 歌曲接口
//   · 内联载荷是双重转义（\"key\":\"value\"），且长文本（歌词）是
//     $c7 这样的 chunk 引用，正文在 c7:T5c3,<文本> 里，长度是十六进制
//   · audio_url 已被改成 https://studio-api.prod.suno.com/api/forbidden
//   · 真音频在 media_urls[0].url（CloudFront 的 .m4a，无 CORS 头，
//     所以页面里 captureStream 拿不到，只能由扩展越权取）
//   · 封面 <img alt="Song Cover Image"> 指向 cdn2.suno.ai/<uuid>.jpeg
//
// 所以探针的主证据链是"结构化解析 flight 数据"，而不是正则瞎猜；
// 网络嗅探 / JSON-LD / DOM / Resource Timing 作为旁证与兜底。
// ===================================================================

(() => {
  'use strict';
  if (window.__sunoRecProbeInstalled) return;
  window.__sunoRecProbeInstalled = true;

  const TAG = '__sunoRecorder';
  const AUDIO_RE = /\.(mp3|m4a|wav|flac|ogg|aac|opus)(\?|#|$)/i;
  const IMAGE_RE = /\.(jpe?g|png|webp|avif)(\?|#|$)/i;
  const SONG_ID_RE = /^[0-9a-z][0-9a-z-]{15,}$/i;

  const store = {
    songs: [],
    audioUrls: [],
    coverUrls: [],
    ld: {},
    trace: [],
    nextDataDone: false,
  };

  let lastJson = '';

  // ---------------------------------------------------------------
  // 工具
  // ---------------------------------------------------------------
  const note = (s) => {
    if (store.trace.length < 10 && !store.trace.includes(s)) store.trace.push(s);
  };
  const pushUnique = (arr, v) => { if (v && !arr.includes(v)) arr.push(v); };
  const pad = (n) => String(n).padStart(2, '0');
  const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const firstStr = (...vals) => {
    for (const v of vals) if (typeof v === 'string' && v.trim()) return v.trim();
    return '';
  };

  // 歌词里的换行常是字面量 "\n"（RSC 转过一层义），统一还原成真换行
  const ESC_MAP = { n: '\n', r: '\r', t: '\t', '"': '"', "'": "'", '\\': '\\', '/': '/' };
  function tidyLyrics(input) {
    let s = String(input == null ? '' : input).replace(/\u00a0/g, ' ');
    if (!s) return '';
    if (/\\[nrt"']/.test(s)) {
      s = s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (m, c) => {
        if (c.length > 1) {
          try { return String.fromCharCode(parseInt(c.slice(1), 16)); } catch { return m; }
        }
        return Object.prototype.hasOwnProperty.call(ESC_MAP, c) ? ESC_MAP[c] : m;
      });
    }
    return s.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  }

  // 像不像歌词：有 [Verse]/[Intro: …] 之类的章节标记，或者多行成段
  // 有的歌 md.prompt 存的是"创作描述"（一段话），靠这个把描述挡掉
  const LYR_MARK = /\[\s*(verse|chorus|intro|outro|bridge|pre-?chorus|post-?chorus|hook|interlude|refrain|instrumental|break|drop|end|spoken|solo|duet|chant|choir|finale|transition|repeat|call and response)\b[^\]]{0,80}\]/i;
  function looksLyrics(s) {
    const t = String(s || '').trim();
    if (t.length < 40) return false;
    if (LYR_MARK.test(t)) return true;
    const lines = t.split('\n').map((x) => x.trim()).filter(Boolean);
    return lines.length >= 4 && t.length >= 80;
  }
  // 多个候选里挑第一个"像歌词"的（挑之前先还原转义）
  function pickLyrics(chunks, ...cands) {
    for (const c of cands) {
      const v = tidyLyrics(resolveRef(c, chunks));
      if (looksLyrics(v)) return v;
    }
    return '';
  }

  function pageSongId() {
    const m = location.pathname.match(/\/song\/([0-9a-z-]{16,})/i);
    return m ? m[1].toLowerCase() : '';
  }

  function normalizeDate(v) {
    if (!v) return '';
    if (typeof v === 'number' && isFinite(v)) {
      const d = new Date(v > 1e12 ? v : v * 1000);
      return isNaN(d) ? '' : fmtDate(d);
    }
    const s = String(v);
    const cn = s.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
    if (cn) return `${cn[1]}-${pad(cn[2])}-${pad(cn[3])}`;
    const iso = s.match(/(\d{4})-(\d{2})-(\d{2})/);
    if (iso) return iso[0];
    const d = new Date(s);
    return isNaN(d) ? '' : fmtDate(d);
  }

  // v6-mini → V6-MINI（跟页面上的徽章一致）
  function normalizeModel(v) {
    if (!v) return '';
    const s = String(v).trim();
    const m = s.match(/^v\s*(\d[\d.]*)(.*)$/i);
    if (!m) return s.slice(0, 24);
    return ('V' + m[1] + m[2]).toUpperCase();
  }

  function isLikelyCover(url) {
    if (!url || !/^https?:/i.test(url)) return false;
    if (!IMAGE_RE.test(url)) return false;
    return !/(logo|favicon|avatar|sprite|og-default|placeholder|icon[-_])/i.test(url);
  }

  // ---------------------------------------------------------------
  // 1) RSC flight 数据（主证据链）
  // ---------------------------------------------------------------
  const rsc = { sig: '', songs: [], chunkCount: 0 };

  // <hexId>:T<hexLen>,<正文>  —— 正文里的换行在源码中是转义的 \n
  function parseChunks(raw) {
    const chunks = {};
    const re = /(?:^|\\n|\n)([0-9a-f]{1,4}):T([0-9a-f]{1,6}),/g;
    let m;
    while ((m = re.exec(raw))) {
      const id = m[1];
      const len = parseInt(m[2], 16);
      if (!isFinite(len) || len <= 0 || len > 200000) continue;
      const start = m.index + m[0].length;
      // len 是"解码后"的长度，含转义的原文要留出余量
      const slice = raw.slice(start, start + len * 2);
      chunks[id] = slice.replace(/\\n/g, '\n').replace(/\\"/g, '"').slice(0, len);
    }
    return chunks;
  }

  // 从 '{' 起做字符串感知的括号配平
  function sliceBalanced(s, start) {
    let depth = 0, inStr = false, esc = false;
    const limit = Math.min(s.length, start + 800000);
    for (let i = start; i < limit; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) return s.slice(start, i + 1); }
    }
    return null;
  }

  function resolveRef(val, chunks) {
    if (typeof val !== 'string') return '';
    if (/^\$[0-9a-f]+$/i.test(val)) return chunks[val.slice(1)] || '';
    return val;
  }

  // 页面开久了 flight 数据会越攒越多，把全部脚本 join 成一个大串再整体替换，
  // 会把主线程拖死（实测过）。所以逐脚本处理、各自限额，不做大拼接。
  const MAX_TOTAL_CHARS = 4 * 1024 * 1024;  // 整体最多看 4MB
  const MAX_SCRIPT_CHARS = 2 * 1024 * 1024; // 单条最多 2MB，超了跳过

  function readRsc() {
    let scripts;
    try { scripts = document.querySelectorAll('script:not([src])'); } catch { return rsc; }

    const texts = [];
    let total = 0;
    for (const s of scripts) {
      const t = s.textContent || '';
      if (t.length < 40) continue;
      if (t.indexOf('__next_f') === -1) continue;   // 只认 RSC flight 那几条
      if (t.length > MAX_SCRIPT_CHARS) continue;
      if (total + t.length > MAX_TOTAL_CHARS) break;
      total += t.length;
      texts.push(t);
    }
    const sig = scripts.length + ':' + texts.length + ':' + total;
    if (sig === rsc.sig) return rsc;

    // 先收 chunk（歌词正文可能在另一条脚本里），再逐条找歌曲对象
    const chunks = {};
    for (const t of texts) {
      const got = parseChunks(t);
      for (const k of Object.keys(got)) chunks[k] = got[k];
    }

    const songs = [];
    const reData = /"data":\{/g;
    for (const t of texts) {
      if (songs.length >= 8) break;
      const un = t.replace(/\\"/g, '"');
      reData.lastIndex = 0;
      let m;
      while ((m = reData.exec(un)) && songs.length < 8) {
        const body = sliceBalanced(un, m.index + 7);
        if (!body) continue;
        let o;
        try { o = JSON.parse(body); } catch { continue; }
        if (!o || (!o.audio_url && !o.media_urls)) continue;
        if (!o.id && !o.title) continue;

        const md = (o.metadata && typeof o.metadata === 'object') ? o.metadata : {};
        const media = Array.isArray(o.media_urls) && o.media_urls[0] ? o.media_urls[0].url : '';
        const rawAudio = firstStr(o.audio_url, o.audioUrl);

        songs.push({
          id: firstStr(o.id),
          title: firstStr(o.title, md.title),
          // audio_url 若是 /api/forbidden 就说明这条直链被锁，真音频在 media_urls
          audioUrl: (rawAudio && !/\/api\/forbidden/i.test(rawAudio)) ? rawAudio : firstStr(media, rawAudio),
          coverUrl: firstStr(o.image_large_url, o.image_url, o.imageUrl, md.image_url),
          lyrics: pickLyrics(chunks, md.lyrics, o.lyrics, md.prompt, o.prompt),
          artist: firstStr(o.display_name, o.handle, md.author, o.author),
          createdAt: normalizeDate(o.created_at || o.createdAt),
          modelVersion: normalizeModel(firstStr(o.major_model_version, md.model_version, o.model_name)),
          tags: resolveRef(firstStr(md.tags), chunks),
          duration: typeof o.duration === 'number' ? o.duration : 0,
        });
      }
    }

    rsc.sig = sig;
    rsc.songs = songs;
    rsc.chunkCount = Object.keys(chunks).length;
    if (songs.length) note('rsc');
    return rsc;
  }

  // ---------------------------------------------------------------
  // 2) 网络响应嗅探（若哪天又改回接口取数，这条链仍有效）
  // ---------------------------------------------------------------
  const seenNodes = new WeakSet();

  function scoreSong(o) {
    if (!o || typeof o !== 'object' || Array.isArray(o)) return 0;
    let s = 0;
    const audio = o.audio_url || o.audioUrl || (Array.isArray(o.media_urls) && o.media_urls[0] && o.media_urls[0].url);
    if (typeof audio === 'string' && audio) s += 4;
    if (o.metadata && typeof o.metadata === 'object') s += 3;
    if (isLikelyCover(o.image_url || o.imageUrl || o.image_large_url || o.cover_url)) s += 2;
    if (typeof o.id === 'string' && SONG_ID_RE.test(o.id)) s += 2;
    if (o.created_at || o.createdAt) s += 1;
    if (o.title || (o.metadata && o.metadata.title)) s += 1;
    return s;
  }

  function addSong(data, score, src) {
    if (!data) return;
    const key = data.id || data.audioUrl || data.title;
    if (!key) return;
    const i = store.songs.findIndex((s) => (s.data.id || s.data.audioUrl || s.data.title) === key);
    if (i >= 0) {
      if (score > store.songs[i].score) store.songs[i] = { data, score, src };
      return;
    }
    store.songs.push({ data, score, src });
    store.songs.sort((a, b) => b.score - a.score);
    if (store.songs.length > 8) store.songs.length = 8;
  }

  function collectString(s) {
    if (!/^https?:\/\//i.test(s)) return;
    if (AUDIO_RE.test(s)) { pushUnique(store.audioUrls, s); note('resource:audio'); }
    else if (IMAGE_RE.test(s)) pushUnique(store.coverUrls, s);
  }

  function harvest(node, src, depth) {
    if (node == null || depth > 9) return;
    if (typeof node === 'string') { collectString(node); return; }
    if (typeof node !== 'object') return;
    if (seenNodes.has(node)) return;
    seenNodes.add(node);

    if (Array.isArray(node)) {
      const n = Math.min(node.length, 60);
      for (let i = 0; i < n; i++) harvest(node[i], src, depth + 1);
      return;
    }

    if (scoreSong(node) >= 5) {
      const md = node.metadata || {};
      addSong({
        id: firstStr(node.id, node.clip_id, node.song_id),
        title: firstStr(md.title, node.title, node.name),
        lyrics: pickLyrics(null, md.lyrics, node.lyrics, md.prompt, node.prompt),
        artist: firstStr(node.display_name, md.author, node.author, node.handle),
        createdAt: normalizeDate(node.created_at || node.createdAt),
        modelVersion: normalizeModel(firstStr(node.major_model_version, md.model_version, node.model_name)),
        audioUrl: firstStr(node.audio_url, node.audioUrl),
        coverUrl: firstStr(node.image_large_url, node.image_url, md.image_url),
        tags: firstStr(md.tags),
        duration: typeof node.duration === 'number' ? node.duration : 0,
      }, scoreSong(node), src);
      note('api');
    }

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length && i < 80; i++) {
      const v = node[keys[i]];
      if (v && typeof v === 'object') harvest(v, src, depth + 1);
    }
  }

  function safeParse(text, src) {
    try { harvest(JSON.parse(text), src, 0); } catch { /* 非 JSON */ }
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (...args) {
      const p = origFetch.apply(this, args);
      try {
        const req = args[0];
        const url = typeof req === 'string' ? req : (req && req.url) || '';
        p.then((resp) => {
          try {
            const ct = (resp.headers.get('content-type') || '').toLowerCase();
            if (ct.includes('json') || /\/api\//.test(url)) {
              resp.clone().text().then((t) => {
                if (t && t.length < 4e6) safeParse(t, url.split('?')[0]);
              }).catch(() => {});
            }
          } catch { /* ignore */ }
        }).catch(() => {});
      } catch { /* ignore */ }
      return p;
    };
  }

  const XO = XMLHttpRequest.prototype.open;
  const XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    try { this.__srUrl = url; } catch { /* ignore */ }
    return XO.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    this.addEventListener('load', () => {
      try {
        const url = String(this.__srUrl || '');
        const ct = (this.getResponseHeader('content-type') || '').toLowerCase();
        if (this.responseType === 'json' && this.response) harvest(this.response, url, 0);
        else if ((this.responseType === '' || this.responseType === 'text') && this.responseText) {
          if (this.responseText.length < 4e6 && (ct.includes('json') || /\/api\//.test(url))) {
            safeParse(this.responseText, url.split('?')[0]);
          }
        }
      } catch { /* ignore */ }
    });
    return XS.apply(this, arguments);
  };

  // ---------------------------------------------------------------
  // 3) 结构化数据
  // ---------------------------------------------------------------
  function scanLdJson() {
    const nodes = document.querySelectorAll('script[type="application/ld+json"]');
    nodes.forEach((n) => {
      if (n.__srDone || !n.textContent) return;
      n.__srDone = true;
      let obj;
      try { obj = JSON.parse(n.textContent); } catch { return; }
      const list = Array.isArray(obj) ? obj : (obj['@graph'] || [obj]);
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        if (!/MusicRecording|MusicComposition|AudioObject/i.test(item['@type'] || '')) continue;
        store.ld = {
          title: firstStr(item.name),
          artist: firstStr(item.byArtist && (item.byArtist.name || (item.byArtist[0] && item.byArtist[0].name))),
          datePublished: normalizeDate(item.datePublished || item.uploadDate),
          image: typeof item.image === 'string' ? item.image : (item.image && item.image.url) || '',
          lyrics: tidyLyrics(firstStr(item.lyrics && (item.lyrics.text || item.lyrics))),
        };
        note('json-ld');
      }
    });
  }

  function scanNextData() {
    if (store.nextDataDone || !window.__NEXT_DATA__) return;
    store.nextDataDone = true;
    harvest(window.__NEXT_DATA__, 'next_data', 0);
    note('next_data');
  }

  // ---------------------------------------------------------------
  // 4) DOM + Resource Timing
  // ---------------------------------------------------------------
  const txt = (el) => (el ? String(el.textContent || '').trim() : '');

  const cleanTitle = (s) => String(s || '').replace(/\s*\|\s*Suno\s*$/i, '').trim();

  function domTitle() {
    const h1 = document.querySelector('h1');
    if (txt(h1)) return cleanTitle(txt(h1));
    const og = document.querySelector('meta[property="og:title"]');
    if (og && og.content) return cleanTitle(og.content);
    return cleanTitle(document.title.replace(/\s*\|\s*Suno.*$/i, ''));
  }

  // 导航区也有 /@ 链接（自己的账号），按"出现次数 + 排除 header/nav"投票
  function domArtist() {
    const links = Array.from(document.querySelectorAll('a[href^="/@"], a[href*="/profile/"]'));
    const votes = new Map();
    for (const a of links) {
      const t = txt(a).replace(/^@/, '');
      if (!t) continue;
      const inChrome = !!(a.closest('header, nav, [role="navigation"]'));
      votes.set(t, (votes.get(t) || 0) + (inChrome ? 0 : 2) + 1);
    }
    let best = '', bestN = 0;
    for (const [name, n] of votes) if (n > bestN) { bestN = n; best = name; }
    if (best) return best;

    const og = (document.querySelector('meta[property="og:title"]') || {}).content || '';
    const m = og.match(/\bby\s+(.+?)(\s*\|\s*Suno.*)?$/i);
    return m ? m[1].trim() : '';
  }

  // 歌词 <p> 里嵌着 More/Less 按钮，取文本要先把按钮剔掉
  const BTN_TAIL_P = /\s*(less|more|show less|show more|see less|see more|read more|expand|collapse|展开|展开全部|展开更多|显示全部|收起|收起全部|更多)\s*$/i;
  function lyricsTextOfNode(el) {
    const clone = el.cloneNode(true);
    Array.from(clone.querySelectorAll('button, [role="button"], svg, style, script')).forEach((n) => n.remove());
    let t = tidyLyrics(clone.textContent);
    for (let i = 0; i < 3; i++) {
      const next = t.replace(BTN_TAIL_P, '').trim();
      if (next === t) break;
      t = next;
    }
    return tidyLyrics(t);
  }

  function domLyrics() {
    // 新版页面歌词挂在这个 class 上（"关于这首歌"的描述也用它，靠 looksLyrics 区分）
    const LYR_SEL = 'p.type-medium.break-words.whitespace-pre-wrap.text-foreground-secondary';
    const sel = [LYR_SEL, '[data-testid*="lyric" i]', '[class*="lyric" i]', 'p.whitespace-pre-wrap', 'pre', 'p'];
    let best = '';
    for (const s of sel) {
      let nodes;
      try { nodes = document.querySelectorAll(s); } catch { continue; }
      for (const el of nodes) {
        if (el.children.length > 4) continue;
        if (el.closest('nav, header')) continue;
        const t = lyricsTextOfNode(el);
        if (!looksLyrics(t)) continue;
        if (t.length > best.length) best = t;
      }
      if (best) break;
    }
    return best;
  }

  function domDate() {
    const t = document.querySelector('time[datetime]');
    if (t) {
      const v = normalizeDate(t.getAttribute('datetime'));
      if (v) return v;
    }
    for (const s of document.querySelectorAll('span[title]')) {
      const v = normalizeDate(s.getAttribute('title'));
      if (v) return v;
    }
    // 页面直接显示"2026年11月10日"；只在像日期的短文本上跑解析，别对全页 new Date
    let budget = 6000;
    for (const s of document.querySelectorAll('span, time, div')) {
      if (--budget < 0) break;
      if (s.children.length) continue;
      const t = txt(s);
      if (!t || t.length > 24 || !/(\d{4}[-/年])/.test(t)) continue;
      const v = normalizeDate(t);
      if (v) return v;
    }
    return '';
  }

  function domModel() {
    let budget = 6000;
    for (const s of document.querySelectorAll('span, div')) {
      if (--budget < 0) break;
      if (s.children.length) continue;
      const t = txt(s);
      if (t.length <= 8 && /^v\d+(\.\d+)?(-[a-z]+)?$/i.test(t)) return normalizeModel(t);
    }
    return '';
  }

  function domCover() {
    const sels = [
      'img[alt="Song Cover Image"]',
      'img[alt*="cover" i]',
      '[data-testid*="cover" i] img',
      'img[src*="cdn2.suno.ai"]',
      'img[data-src*="cdn2.suno.ai"]',
    ];
    for (const sel of sels) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const img of nodes) {
        const v = img.currentSrc || img.src || img.getAttribute('data-src') || img.getAttribute('src') || '';
        if (isLikelyCover(v)) return v;
      }
    }
    return '';
  }

  function ogCover() {
    for (const sel of ['meta[property="og:image"]', 'meta[name="twitter:image"]']) {
      const el = document.querySelector(sel);
      const v = el && (el.content || el.getAttribute('content'));
      if (isLikelyCover(v)) return v;
    }
    return '';
  }

  function scanAudioElements() {
    for (const a of document.querySelectorAll('audio, video')) {
      const src = a.currentSrc || a.src || '';
      if (/^https?:\/\//i.test(src)) { pushUnique(store.audioUrls, src); note('dom:audio'); }
      if (isLikelyCover(a.poster || '')) pushUnique(store.coverUrls, a.poster);
    }
  }

  function sweepResourceTiming() {
    let entries = [];
    try { entries = performance.getEntriesByType('resource'); } catch { return; }
    for (const e of entries) {
      const u = e.name;
      if (!u) continue;
      if (AUDIO_RE.test(u)) { pushUnique(store.audioUrls, u); note('rt:audio'); }
      else if (IMAGE_RE.test(u) && /(suno|cdn)/i.test(u)
        && /(image|cover|artwork|thumb)|[0-9a-f]{8}-[0-9a-f]{4}/i.test(u)) {
        pushUnique(store.coverUrls, u);
      }
    }
  }

  // ---------------------------------------------------------------
  // 合并
  // ---------------------------------------------------------------
  function pickSong() {
    const pid = pageSongId();
    let best = null, bestScore = -1, bestIsPage = false;
    for (const s of store.songs) {
      const d = s.data;
      const idMatch = !!(pid && d.id && d.id.toLowerCase() === pid);
      const sc = s.score + (idMatch ? 100 : 0);
      if (sc > bestScore) { bestScore = sc; best = d; bestIsPage = idMatch; }
    }
    if (!best) return null;
    // 有多个候选又没有"属于本页"的证据时，宁缺毋滥，避免把推荐位那首嵌进来
    if (pid && !bestIsPage && store.songs.length > 1) return null;
    return best;
  }

  function pickCover(api) {
    return domCover() || ogCover()
      || (api && isLikelyCover(api.coverUrl) ? api.coverUrl : '')
      || (isLikelyCover(store.ld.image) ? store.ld.image : '')
      || (store.coverUrls.filter(isLikelyCover).pop() || '');
  }

  function pickAudio(api) {
    if (api && /^https?:/i.test(api.audioUrl || '') && !/\/api\/forbidden/i.test(api.audioUrl)) {
      return api.audioUrl;
    }
    const el = Array.from(document.querySelectorAll('audio'))
      .map((a) => a.currentSrc || a.src || '')
      .find((s) => /^https?:\/\//i.test(s) && !/sil-\d+\.mp3/i.test(s));
    if (el) return el;
    return store.audioUrls.filter((u) => /^https?:\/\//i.test(u) && !/sil-\d+\.mp3/i.test(u)).pop() || '';
  }

  function buildSnapshot(allowRsc) {
    if (allowRsc) {
      const r = readRsc();
      for (const s of r.songs) {
        addSong(s, 20 + (pageSongId() && s.id && s.id.toLowerCase() === pageSongId() ? 100 : 0), 'rsc');
      }
    }

    const api = pickSong();
    const ld = store.ld;
    return {
      id: (api && api.id) || pageSongId(),
      title: (api && api.title) || ld.title || domTitle(),
      artist: (api && api.artist) || ld.artist || domArtist(),
      lyrics: tidyLyrics((api && api.lyrics) || domLyrics() || ld.lyrics || ''),
      createdAt: (api && api.createdAt) || ld.datePublished || domDate(),
      modelVersion: (api && api.modelVersion) || domModel(),
      coverUrl: pickCover(api),
      audioUrl: pickAudio(api),
      tags: (api && api.tags) || '',
      duration: (api && api.duration) || 0,
      source: api ? 'rsc' : (ld.title ? 'json-ld' : 'dom'),
      trace: store.trace.slice(),
    };
  }

  function post(data) {
    try {
      window.postMessage({ [TAG]: true, type: 'snapshot', data, v: '0.7.0' }, '*');
    } catch { /* ignore */ }
  }

  let lastHeavy = 0;
  let lastRsc = 0;

  // force=true 时把几条"重"兜底链也跑一遍
  function refresh(force) {
    const now = Date.now();
    const wantRsc = force || now - lastRsc > 3000;
    if (wantRsc) lastRsc = now;

    if (force || now - lastHeavy > 4000) {
      lastHeavy = now;
      try {
        scanNextData();
        scanLdJson();
        scanAudioElements();
        sweepResourceTiming();
      } catch { /* 单链失败不影响其它 */ }
    }

    let snap;
    try { snap = wantRsc ? buildSnapshot(true) : buildSnapshot(false); } catch { return; }

    const json = JSON.stringify(snap);
    if (json !== lastJson) {
      lastJson = json;
      post(snap);
    }
    // 该有的都有了就别再盯着 DOM 变动：Suno 的弹层/进度条会让 observer 一直响
    if (snap.title && snap.audioUrl && snap.coverUrl) disarmWatcher();
  }

  // 隔离世界的 pull 请求：跨世界 postMessage 的 e.source 在部分 Chrome 版本上
  // 不等于本世界的 window，因此只按命名空间校验，避免"拉了没反应"
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d[TAG] !== true || d.type !== 'pull') return;
    lastJson = '';
    refresh(true);
  });

  let timer = null;
  let mo = null;
  let moArmed = false;
  let lastHref = location.href;

  const schedule = () => {
    if (timer) return;
    // Suno 是 React 应用，DOM 持续变动；节流到 1.5s，避免把主线程拖慢
    timer = setTimeout(() => { timer = null; refresh(false); }, 1500);
  };

  function armWatcher() {
    if (moArmed) return;
    moArmed = true;
    try {
      mo = mo || new MutationObserver(schedule);
      mo.observe(document.documentElement, { childList: true, subtree: true });
    } catch { /* ignore */ }
  }

  function disarmWatcher() {
    if (!moArmed) return;
    moArmed = false;
    try { mo && mo.disconnect(); } catch { /* ignore */ }
  }

  const boot = () => {
    refresh(true);
    armWatcher();
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
  [300, 1200, 3000].forEach((t) => setTimeout(() => refresh(false), t));

  // 5 秒一次兜底扫描；页面在后台时不跑，避免白烧 CPU
  setInterval(() => { if (!document.hidden) refresh(false); }, 5000);

  // SPA 切歌：URL 变了就重新武装观察器
  setInterval(() => {
    if (location.href === lastHref) return;
    lastHref = location.href;
    lastJson = '';
    rsc.sig = '';
    refresh(true);
    armWatcher();
  }, 1500);

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh(true);
  });
})();
