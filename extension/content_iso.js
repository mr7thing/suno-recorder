// ===================================================================
// Suno Recorder — 内容脚本（ISOLATED world）
// -------------------------------------------------------------------
// 职责：注入 UI（Shadow DOM 悬浮球，可拖动/可展开）、驱动录制、
//       接收 page_probe.js 的元数据快照、保存前允许改歌名。
//
// 元数据不再靠脆弱的 DOM 选择器硬刮——由 page_probe.js 在主世界
// 嗅探网络响应/结构化数据/资源计时后 postMessage 过来。
//
// 阶段：idle → waiting → recording → review → processing → idle
//   多出的 review 阶段就是为了"保存前改名"：
//   录完不立刻转码，先停在 review，确认歌名后才落盘。
// ===================================================================

(() => {
  'use strict';
  if (window.__sunoRecorderBtn) {
    console.log('[Suno Recorder] 已注入，跳过');
    return;
  }
  window.__sunoRecorderBtn = true;

  const TAG = '__sunoRecorder';
  const UI_KEY = '__sunoRecorderUI';

  const state = {
    phase: 'idle',
    recorder: null,
    chunks: [],
    audio: null,
    srcObserver: null,
    recMime: 'audio/webm;codecs=opus',
    blob: null,
    probe: null,
    coverDataUrl: null,
    coverTriedFor: '',
    customCover: null,     // 用户自选封面（已裁成 1536×1536 JPEG）
    lyricsFallback: '',    // 探针没给歌词时，从展开后的页面里抓到的
    lyricsCollapsed: false, // 页面歌词还停在折叠态（只显示前几行 + More）
    lyricsBusy: false,
    lyricsTried: false,
    lyricsDirty: false,     // 用户手改过歌词，保存用面板里这份
    titleDirty: false,
    tick: null,
    startedAt: 0,
  };

  // ==================================================================
  // 工具
  // ==================================================================
  const pickMime = () => {
    const c = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    return c.find((m) => { try { return MediaRecorder.isTypeSupported(m); } catch { return false; } }) || '';
  };

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = reject;
      r.readAsDataURL(blob);
    });
  }

  function sanitize(name) {
    return String(name || '').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 90);
  }

  const fmtClock = (ms) => {
    const s = Math.floor(ms / 1000);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };

  // ==================================================================
  // 探针数据
  // ==================================================================
  function pullProbe() {
    try { window.postMessage({ [TAG]: true, type: 'pull' }, '*'); } catch { /* ignore */ }
  }

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d[TAG] !== true || d.type !== 'snapshot') return;
    applyProbe(d.data || {});
  });

  function applyProbe(p) {
    const prev = state.probe || {};
    const prevCover = prev.coverUrl;
    // SPA 切歌：换了一首就重置"用户改过歌名"的标记，重新自动填充
    if (p.id && p.id !== prev.id) {
      state.titleDirty = false;
      state.coverTriedFor = '';
      state.coverDataUrl = null;
      state.customCover = null;      // 自选封面只对当前这首有效
      state.lyricsFallback = '';
      state.lyricsCollapsed = false;
      state.lyricsTried = false;
      state.lyricsDirty = false;
      if (ui.coverHint) ui.coverHint.textContent = '';
      if (ui.lyricsText) {
        ui.lyricsText.value = '';
        ui.lyricsText.classList.remove('dirty');
        if (ui.resetLyrics) ui.resetLyrics.style.display = 'none';
        renderLyrics('');
      }
    }
    state.probe = p;

    // 歌名自动填充，但用户手动改过就不再覆盖
    if (!state.titleDirty && p.title && ui.title.value !== p.title) {
      ui.title.value = p.title;
    }

    const metaBits = [p.artist, p.createdAt, p.modelVersion].filter(Boolean);
    ui.meta.textContent = metaBits.join('  ·  ') || '未识别到元数据';

    // 探针里"像歌词"的直接上屏；有的歌 md.prompt 是创作描述，会被 looksLikeLyrics 挡掉
    const probeLyrics = tidyLyrics(p.lyrics);
    if (looksLikeLyrics(probeLyrics) && probeLyrics.length >= (state.lyricsFallback || '').length) {
      state.lyricsFallback = probeLyrics;
      state.lyricsCollapsed = false;
      if (!state.lyricsBusy) renderLyrics(probeLyrics);
    }

    if (p.coverUrl && p.coverUrl !== prevCover && !state.customCover) {
      ui.cover.src = p.coverUrl;
      ui.cover.classList.add('has');
    }
    if (p.coverUrl && p.coverUrl !== state.coverTriedFor) {
      state.coverTriedFor = p.coverUrl;
      state.coverDataUrl = null;
    }

    if (state.phase === 'idle') syncIdleButtons(p);

    console.log('[CS-P] 探针:', p.source, '| title:', p.title, '| artist:', p.artist,
      '| cover:', !!p.coverUrl, '| audioUrl:', !!p.audioUrl, '| trace:', (p.trace || []).join(','));
  }

  // idle 状态：只有一条路——播放 + 录制
  function syncIdleButtons(p) {
    ui.primary.textContent = '播放+录制';
    ui.primary.className = 'primary';
  }

  // ==================================================================
  // 面板上的歌词预览
  // ==================================================================
  function renderLyrics(text) {
    if (!ui.lyricsText) return;
    // 用户手改过就不再覆盖，只有 force（点刷新/还原）才重写
    if (state.lyricsDirty) return;
    const t = tidyLyrics(text);
    if (!t) {
      ui.lyricsText.value = '';
      ui.lyricsText.placeholder = '没抓到歌词 · 展开页面歌词后点刷新，也可以自己贴进来';
      ui.lyricsHint.textContent = '没抓到歌词';
      ui.lyricsHint.classList.add('warn');
      setLyricsTip(true);
      return;
    }
    ui.lyricsText.value = t;
    ui.lyricsText.scrollTop = 0;
    const lines = t.split('\n').filter((x) => x.trim()).length;
    if (state.lyricsCollapsed) {
      ui.lyricsHint.textContent = `${t.length} 字 · 页面没展开，点「刷新抓取」`;
      ui.lyricsHint.classList.add('warn');
      setLyricsTip(true);
    } else {
      ui.lyricsHint.textContent = `${t.length} 字 / ${lines} 行 · 可直接改`;
      ui.lyricsHint.classList.remove('warn');
      setLyricsTip(false);
    }
  }

  // 底部那行说明：折叠态标黄，正常态灰色常驻
  function setLyricsTip(warn) {
    if (!ui.lyricsTip) return;
    ui.lyricsTip.classList.toggle('warn', !!warn);
    ui.lyricsTip.textContent = warn
      ? '歌词还没展开全部：请先在页面上点「More」展开全文，再点「刷新抓取」。'
      : '页面的歌词默认是折叠的：请先在页面上点「More」展开全部歌词，再点「刷新抓取」。';
  }

  // 三条清理规则：小括号注释 / 方括号内容 / 空行，各自一个按钮手动触发
  const ANNO_PAREN = /[（(][^（）()]*[）)]/g;
  const ANNO_BRACKET = /[【\[][^【\[\]】]*[】\]]/g;

  function cleanupLine(ln) {
    return ln.replace(/[ \t]{2,}/g, ' ')
      .replace(/[ \t]+([,，.。!！?？;；:：])/g, '$1')
      // 中文句子里被拿走注释后留下的空格也去掉
      .replace(/([\u4e00-\u9fff])[ \t]+([\u4e00-\u9fff])/g, '$1$2')
      .trim();
  }

  // 逐行套正则，支持嵌套；整行只剩空白的顺手把这行丢掉
  function stripByRule(src, re) {
    const raw = String(src == null ? '' : src);
    let removed = 0;
    const kept = [];
    for (const line of raw.split(/\r?\n/)) {
      let t = line;
      for (let i = 0; i < 8; i++) {
        let hit = 0;
        t = t.replace(re, () => { hit++; return ''; });
        removed += hit;
        if (!hit) break;
      }
      if (!t.trim() && line.trim()) continue;
      kept.push(cleanupLine(t));
    }
    return { text: tidyLyrics(kept.join('\n')), removed };
  }

  function stripAnnotations(src) {
    return stripByRule(src, ANNO_PAREN);
  }

  function stripBrackets(src) {
    return stripByRule(src, ANNO_BRACKET);
  }

  // 干掉所有空行（段落之间的空行也不留）
  function dropBlankLines(src) {
    const raw = String(src == null ? '' : src);
    const lines = raw.split(/\r?\n/);
    const kept = lines.filter((ln) => ln.trim() !== '');
    return { text: tidyLyrics(kept.map(cleanupLine).join('\n')), removed: lines.length - kept.length };
  }

  const STRIP_LABEL = {
    paren: '括号注释',
    bracket: '方括号内容',
    blank: '空行',
  };

  function applyStrip(kind) {
    const cur = ui.lyricsText.value || '';
    if (!cur.trim()) {
      ui.lyricsHint.textContent = '还没有歌词可处理';
      ui.lyricsHint.classList.add('warn');
      return;
    }
    const res = kind === 'paren' ? stripAnnotations(cur)
      : kind === 'bracket' ? stripBrackets(cur)
        : dropBlankLines(cur);
    if (!res.removed) {
      ui.lyricsHint.textContent = `没找到${STRIP_LABEL[kind] || '可删内容'}`;
      ui.lyricsHint.classList.remove('warn');
      return;
    }
    ui.lyricsText.value = res.text;
    markLyricsDirty(true);
    const lines = res.text.split('\n').filter((x) => x.trim()).length;
    ui.lyricsHint.textContent = `已去${STRIP_LABEL[kind]} ${res.removed} 处 · ${res.text.length} 字 / ${lines} 行 · 保存用这份`;
  }

  // 手改状态：标黄 + 显示"还原"
  function markLyricsDirty(on) {
    state.lyricsDirty = !!on;
    ui.lyricsText.classList.toggle('dirty', !!on);
    if (ui.resetLyrics) ui.resetLyrics.style.display = on ? '' : 'none';
    if (on) {
      const v = ui.lyricsText.value;
      const lines = v.split('\n').filter((x) => x.trim()).length;
      ui.lyricsHint.textContent = `已手改 · ${v.length} 字 / ${lines} 行 · 保存用这份`;
      ui.lyricsHint.classList.remove('warn');
    }
  }

  async function refetchLyrics(opts) {
    if (state.lyricsBusy) return;
    const force = !(opts && opts.keepEdit);
    state.lyricsBusy = true;
    ui.refetchLyrics.disabled = true;
    ui.lyricsHint.textContent = '抓取中…';
    ui.lyricsHint.classList.remove('warn');
    try {
      const t = await ensureLyrics({ force: true });
      if (force) {
        state.lyricsDirty = false;
        ui.lyricsText.classList.remove('dirty');
        ui.resetLyrics.style.display = 'none';
        renderLyrics(t);
      } else if (!state.lyricsDirty) {
        renderLyrics(t);
      }
      return t;
    } catch (e) {
      console.log('[CS-L9] 刷新歌词失败:', e.message);
      ui.lyricsHint.textContent = '抓取失败：' + e.message;
      ui.lyricsHint.classList.add('warn');
      return '';
    } finally {
      state.lyricsBusy = false;
      ui.refetchLyrics.disabled = false;
    }
  }

  // 封面拿成 dataURL：用户自选的优先，其次页面 fetch，最后交给 background 越权取
  async function ensureCoverDataUrl() {
    if (state.customCover) return state.customCover;
    const url = state.probe && state.probe.coverUrl;
    if (!url) return null;
    if (state.coverDataUrl) return state.coverDataUrl;
    try {
      const r = await fetch(url, { credentials: 'omit', mode: 'cors' });
      if (r.ok) {
        const blob = await r.blob();
        if (blob.size > 0 && blob.size < 12 * 1024 * 1024) {
          state.coverDataUrl = await blobToDataURL(blob);
          console.log('[CS-C1] 封面已取（页面 fetch），大小:', blob.size);
          return state.coverDataUrl;
        }
      }
    } catch (e) {
      console.log('[CS-C2] 页面 fetch 封面失败，转 background:', e.message);
    }
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'SUNO_FETCH_RESOURCE', url });
      if (resp && resp.ok) {
        state.coverDataUrl = resp.dataUrl;
        console.log('[CS-C3] 封面已取（background），大小:', resp.size);
        return state.coverDataUrl;
      }
      console.log('[CS-C4] background 取封面失败:', resp && resp.error);
    } catch (e) {
      console.log('[CS-C5] background 消息失败:', e.message);
    }
    return null;
  }

  // ==================================================================
  // 自选封面：中心裁方 → 1536×1536 JPEG（对齐新版 Suno 原图规格）
  // ==================================================================
  const COVER_SIZE = 1536;

  function fileToCoverDataUrl(file) {
    return new Promise((resolve, reject) => {
      const objUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width;
          const h = img.naturalHeight || img.height;
          if (!w || !h) throw new Error('图片尺寸读不出来');
          const side = Math.min(w, h);
          const sx = Math.round((w - side) / 2);
          const sy = Math.round((h - side) / 2);
          const canvas = document.createElement('canvas');
          canvas.width = COVER_SIZE;
          canvas.height = COVER_SIZE;
          const ctx = canvas.getContext('2d');
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, sx, sy, side, side, 0, 0, COVER_SIZE, COVER_SIZE);
          resolve(canvas.toDataURL('image/jpeg', 0.85));
        } catch (e) {
          reject(e);
        } finally {
          URL.revokeObjectURL(objUrl);
        }
      };
      img.onerror = () => { URL.revokeObjectURL(objUrl); reject(new Error('这张图打不开')); };
      img.src = objUrl;
    });
  }

  function applyCustomCover(dataUrl) {
    state.customCover = dataUrl;
    if (dataUrl) {
      ui.cover.src = dataUrl;
      ui.cover.classList.add('has');
      ui.coverHint.textContent = '已换封面';
    } else {
      const page = (state.probe && state.probe.coverUrl) || '';
      ui.cover.src = page || 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
      ui.cover.classList.toggle('has', !!page);
      ui.coverHint.textContent = '';
    }
  }

  // ==================================================================
  // 歌词：探针 → 自动展开歌词面板 → DOM 硬刮
  // ==================================================================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // 章节标记允许带注解：真实歌词多是 "[Intro: Solo Child Voices, Spoken, Playful]"、
  // "[Verse 1: Cute Children's Choir, Word by Word]" 这种，只认 "[Intro]" 会整段漏掉
  const LYRICS_MARK = /\[\s*(verse|chorus|intro|outro|bridge|pre-?chorus|post-?chorus|hook|interlude|refrain|instrumental|break|drop|end|spoken|solo|duet|chant|choir|finale|transition|repeat|call and response)\b[^\]]{0,80}\]/i;

  function findLyricsToggle() {
    const cands = Array.from(document.querySelectorAll('button, [role="button"], a, [role="tab"]'));
    let best = null, bestScore = 0;
    for (const el of cands) {
      if (el.closest('#__suno_rec_host')) continue;
      if (el.offsetParent === null) continue;
      const t = (el.textContent || '').trim().toLowerCase();
      const al = (el.getAttribute('aria-label') || '').toLowerCase();
      const cls = String(el.className || '').toLowerCase();
      let s = 0;
      if (/^(lyrics|歌词|show lyrics|查看歌词|显示歌词)$/.test(t)) s = 5;
      else if (/lyrics|歌词/.test(t) && t.length <= 12) s = 4;
      else if (/lyrics|歌词/.test(al)) s = 3;
      else if (/lyric/.test(cls)) s = 2;
      if (s > bestScore) { bestScore = s; best = el; }
    }
    return best;
  }

  // 页面的展开/收起按钮就嵌在歌词 <p> 里面，它的文字（More / Less / 展开）会粘在歌词尾巴上
  const BTN_TAIL = /\s*(less|more|show less|show more|see less|see more|read more|expand|collapse|展开|展开全部|展开更多|显示全部|收起|收起全部|更多)\s*$/i;

  // 找"展开全部歌词"的按钮（aria-expanded=false 或文字为 More/展开…，且附近确实是歌词块）
  function findExpandLyricsBtn() {
    const cands = Array.from(document.querySelectorAll('button, [role="button"]'));
    for (const el of cands) {
      if (el.closest('#__suno_rec_host')) continue;
      if (el.offsetParent === null) continue;
      const t = (el.textContent || '').trim().toLowerCase();
      const expanded = el.getAttribute('aria-expanded');
      const host = el.closest('p, div, section');
      if (!host) continue;
      const hostText = host.textContent || '';
      if (hostText.length < 40 || !LYRICS_MARK.test(hostText)) continue;
      if (expanded === 'false') return el;
      if (/^(more|show more|see more|read more|expand|展开|展开全部|展开更多|显示全部|更多)$/.test(t)) return el;
    }
    return null;
  }

  // 取歌词正文：克隆后剔掉按钮/svg，再清掉粘在末尾的按钮文字
  function lyricsTextOf(el) {
    const clone = el.cloneNode(true);
    clone.querySelectorAll('button, [role="button"], svg, style, script').forEach((n) => n.remove());
    // 先把字面量 "\n" 还原，否则末尾的 More/Less 会跟换行黏在一起剥不掉
    let t = tidyLyrics(clone.textContent);
    for (let i = 0; i < 3; i++) {
      const next = t.replace(BTN_TAIL, '').trim();
      if (next === t) break;
      t = next;
    }
    return tidyLyrics(t);
  }

  // 歌词正文就挂在这个 class 上（和"关于这首歌"的描述共用同一个 class，
  // 所以只靠 class 不够，必须再用下面 looksLikeLyrics 把描述挡掉）
  const LYRICS_SEL = 'p.type-medium.break-words.whitespace-pre-wrap.text-foreground-secondary';

  // 歌词里的换行常是字面量 "\n"（RSC 里转过义），统一还原成真换行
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

  // 像不像歌词：有 [Verse] 之类章节标记，或者多行成段的文本
  function looksLikeLyrics(t) {
    const s = String(t || '').trim();
    if (s.length < 40) return false;
    if (LYRICS_MARK.test(s)) return true;
    const lines = s.split('\n').map((x) => x.trim()).filter(Boolean);
    return lines.length >= 4 && s.length >= 80;
  }

  // 同一 class 下可能有多个块，给更"像歌词"的打分
  function lyricsScore(el, t) {
    let s = 0;
    try { if (el.matches(LYRICS_SEL)) s += 100; } catch { /* ignore */ }
    if (el.querySelector('.hxc-btn-label, button[aria-expanded]')) s += 50;
    if (LYRICS_MARK.test(t)) s += 30;
    const lines = t.split('\n').filter((x) => x.trim()).length;
    s += Math.min(lines, 60) * 2;
    s += Math.min(t.length, 6000) / 200;
    return s;
  }

  function scrapeLyrics() {
    const pool = [];
    const seen = new Set();
    const add = (el) => {
      if (!el || seen.has(el)) return;
      seen.add(el);
      if (el.closest('nav, header, #__suno_rec_host')) return;
      pool.push(el);
    };
    try { document.querySelectorAll(LYRICS_SEL).forEach(add); } catch { /* ignore */ }
    ['[data-testid*="lyric" i]', '[class*="lyric" i]'].forEach((sel) => {
      try { document.querySelectorAll(sel).forEach(add); } catch { /* ignore */ }
    });

    let best = '', bestScore = -1;
    for (const el of pool) {
      if (el.children.length > 4) continue;
      const t = lyricsTextOf(el);
      if (t.length < 40 || t.length > 20000) continue;
      if (!looksLikeLyrics(t)) continue;
      const sc = lyricsScore(el, t);
      if (sc > bestScore) { bestScore = sc; best = t; }
    }
    if (best) return best;

    // 兜底：没有那个 class 时，扫段落，但同样要用 looksLikeLyrics 挡住描述
    for (const sel of ['pre', 'p', 'div']) {
      let nodes;
      try { nodes = document.querySelectorAll(sel); } catch { continue; }
      for (const el of nodes) {
        if (el.closest('nav, header, #__suno_rec_host')) continue;
        if (el.children.length > 3) continue;
        const t = lyricsTextOf(el);
        if (t.length < 40 || t.length > 20000) continue;
        if (!looksLikeLyrics(t)) continue;
        if (t.length > best.length) best = t;
      }
      if (best) break;
    }
    return best;
  }

  // 歌词块里的 More/Less 是否还停在"折叠"
  function lyricsCollapsed() {
    let nodes = [];
    try { nodes = Array.from(document.querySelectorAll(LYRICS_SEL)); } catch { /* ignore */ }
    for (const el of nodes) {
      if (el.closest('#__suno_rec_host')) continue;
      const txtAll = (el.textContent || '').trim();
      if (!looksLikeLyrics(lyricsTextOf(el)) && txtAll.length < 120) continue;
      const btn = el.querySelector('button, [role="button"]');
      if (!btn) continue;
      if (btn.getAttribute('aria-expanded') === 'false') return true;
      if (/^(more|show more|see more|read more|expand|展开|展开全部|显示全部)$/i.test((btn.textContent || '').trim())) return true;
    }
    return false;
  }

  async function ensureLyrics(opts) {
    const force = !!(opts && opts.force);
    if (force) {
      state.lyricsFallback = '';
      pullProbe();
    }
    const p = state.probe || {};
    // 探针给的也必须是"像歌词"的东西：有的歌 md.prompt 是创作描述，不是歌词
    const probeLyrics = tidyLyrics(p.lyrics);
    if (!force && looksLikeLyrics(probeLyrics)) return probeLyrics;

    const btn = findLyricsToggle();
    if (btn) {
      console.log('[CS-L1] 自动展开歌词面板');
      setPhase(state.phase, '展开歌词…');
      try { btn.click(); } catch { /* ignore */ }
    }

    // 面板里歌词默认还是折叠的（文字只有一个 More），点开才有全文
    let expandTries = 0;
    let partial = '';
    for (let i = 0; i < 8; i++) {
      await sleep(350);
      pullProbe();
      const t = tidyLyrics(state.probe && state.probe.lyrics);
      if (looksLikeLyrics(t)) {
        console.log('[CS-L2] 拿到歌词:', t.length, '字');
        state.lyricsCollapsed = false;
        return t;
      }
      // 每轮都试一次：展开按钮可能晚于面板渲染才出现
      if (expandTries < 3) {
        const more = findExpandLyricsBtn();
        if (more) {
          expandTries++;
          console.log('[CS-L2a] 点"展开全部"（第 ' + expandTries + ' 次）');
          try { more.click(); } catch { /* ignore */ }
          await sleep(450);
        }
      }
      const early = scrapeLyrics();
      if (early) {
        // 还停在折叠态就只当候选，继续点 More 拿全文
        if (lyricsCollapsed()) {
          if (early.length > partial.length) partial = early;
          continue;
        }
        console.log('[CS-L2b] 从正文拿到歌词:', early.length, '字');
        state.lyricsFallback = early;
        state.lyricsCollapsed = false;
        return early;
      }
    }

    const dom = scrapeLyrics();
    if (dom) {
      const collapsed = lyricsCollapsed();
      console.log('[CS-L3] 从页面正文抓到歌词:', dom.length, '字', collapsed ? '(仍是折叠态)' : '');
      state.lyricsFallback = dom;
      state.lyricsCollapsed = collapsed;
      return dom;
    }
    if (partial) {
      console.log('[CS-L3a] 只抓到折叠态歌词:', partial.length, '字');
      state.lyricsFallback = partial;
      state.lyricsCollapsed = true;
      return partial;
    }
    console.log('[CS-L4] 没找到歌词，只能不带歌词保存');
    return state.lyricsFallback || '';
  }

  function collectMetadata(fallbackTitle) {
    const p = state.probe || {};
    const typed = (ui.title.value || '').trim();
    // 手改过就用面板里的；否则只认"像歌词"的文本，别把创作描述写进 ID3
    const edited = state.lyricsDirty ? tidyLyrics(ui.lyricsText.value) : '';
    const lyrics = edited || tidyLyrics(state.lyricsFallback || (looksLikeLyrics(p.lyrics) ? p.lyrics : ''));
    return {
      title: typed || p.title || fallbackTitle || '',
      artist: p.artist || 'Suno',
      lyrics,
      createdAt: p.createdAt || '',
      modelVersion: p.modelVersion || '',
      tags: p.tags || '',
    };
  }

  // ==================================================================
  // 音频/播放按钮定位（宽容匹配，改版也不至于全废）
  // ==================================================================
  function findSunoPlayBtn() {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
    const score = (b) => {
      const al = (b.getAttribute('aria-label') || '').toLowerCase();
      const t = (b.textContent || '').trim().toLowerCase();
      if (/^play\b/.test(al) || al === 'play song') return 3;
      if (/^play$/.test(t)) return 2;
      if (/^pause\b/.test(al)) return 1;
      return 0;
    };
    let best = null, bestScore = 0;
    for (const b of btns) {
      const s = score(b);
      if (s > bestScore) { bestScore = s; best = b; }
    }
    return best;
  }

  function findMainAudio() {
    const audios = Array.from(document.querySelectorAll('audio'));
    return audios.find((a) => a.src && a.src.startsWith('blob:') && a.duration > 10)
        || audios.find((a) => a.src && a.src.startsWith('blob:'))
        || null;
  }

  // ==================================================================
  // 录制
  // ==================================================================
  async function start() {
    resetBlob();
    const existing = findMainAudio();
    if (existing) {
      console.log('[CS-100] 已有 audio，直接录制');
      return beginRecording(existing);
    }

    const playBtn = findSunoPlayBtn();
    if (!playBtn) {
      setPhase('idle', '没找到 Play 按钮，确认这是歌曲页面');
      return;
    }

    setPhase('waiting', '点击 Play，等音频加载…');
    setupSrcWatcher((audio) => {
      console.log('[CS-101] 检测到音频源，开始录制');
      beginRecording(audio);
    });
    playBtn.click();
  }

  function setupSrcWatcher(onReady) {
    if (state.srcObserver) state.srcObserver.disconnect();

    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      state.srcObserver && state.srcObserver.disconnect();
      state.srcObserver = null;
      bodyObserver && bodyObserver.disconnect();
      clearTimeout(timer);
    };
    const fire = (audio) => { cleanup(); onReady(audio); };

    state.srcObserver = new MutationObserver((muts) => {
      for (const mut of muts) {
        if (mut.type === 'attributes' && mut.attributeName === 'src') {
          const audio = mut.target;
          // 只认 blob:——真实歌曲永远是 blob URL，静音占位是 cdn 直链
          if (audio.src && audio.src.startsWith('blob:')) fire(audio);
        }
      }
    });
    document.querySelectorAll('audio').forEach((a) => {
      state.srcObserver.observe(a, { attributes: true, attributeFilter: ['src'] });
    });

    const bodyObserver = new MutationObserver(() => {
      const audio = Array.from(document.querySelectorAll('audio'))
        .find((a) => a.src && a.src.startsWith('blob:'));
      if (audio) fire(audio);
    });
    if (document.body) bodyObserver.observe(document.body, { childList: true, subtree: true });

    const timer = setTimeout(() => {
      if (state.phase === 'waiting') {
        cleanup();
        setPhase('idle', '30 秒没等到音频，手动点 Play 再试');
      }
    }, 30000);
  }

  // src 赋值瞬间 duration=NaN，loadedmetadata 后 duration 才有效
  function waitForAudioReady(audio, timeoutMs) {
    if (audio.duration > 10 || audio.duration === Infinity) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (ok) => {
        audio.removeEventListener('loadedmetadata', onMeta);
        clearTimeout(t);
        resolve(ok);
      };
      const onMeta = () => finish(audio.duration > 10 || audio.duration === Infinity || audio.readyState >= 1);
      const t = setTimeout(() => finish(audio.readyState >= 1), timeoutMs);
      audio.addEventListener('loadedmetadata', onMeta, { once: true });
    });
  }

  async function beginRecording(audio) {
    const ready = await waitForAudioReady(audio, 15000);
    if (!ready) {
      setPhase('idle', '音频元数据加载超时，重试一次');
      return;
    }

    // metadata 已就绪但轨道仍可能延迟出现（偶发），重试而不是放弃
    let stream;
    for (let i = 0; i < 10; i++) {
      try {
        stream = audio.mozCaptureStream ? audio.mozCaptureStream() : audio.captureStream();
      } catch (e) {
        setPhase('idle', 'captureStream 失败: ' + e.message);
        return;
      }
      if (stream.getAudioTracks().length > 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!stream || stream.getAudioTracks().length === 0) {
      setPhase('idle', '无音频轨道');
      return;
    }

    state.audio = audio;
    state.chunks = [];
    state.processed = false;
    const mime = pickMime();
    state.recMime = mime || 'audio/webm;codecs=opus';
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    state.recorder = rec;

    const onEnded = () => {
      if (state.phase === 'recording' && rec.state === 'recording') rec.stop();
    };
    audio.addEventListener('ended', onEnded, { once: true });

    let pauseTimer = null;
    audio.addEventListener('pause', () => {
      pauseTimer = setTimeout(() => {
        if (state.phase === 'recording' && rec.state === 'recording') rec.stop();
      }, 3000);
    });
    audio.addEventListener('play', () => {
      if (pauseTimer) { clearTimeout(pauseTimer); pauseTimer = null; }
    });

    rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) state.chunks.push(e.data); };
    rec.onstop = () => {
      if (state.processed) return;
      state.processed = true;
      stopTick();
      if (state.recorder === rec) state.recorder = null;

      const blob = new Blob(state.chunks, { type: state.recMime });
      state.chunks = [];
      console.log('[CS-110] 录制结束，blob:', blob.size, 'bytes');
      if (!blob.size) {
        setPhase('idle', '录到 0 字节，音频可能没真正播放');
        return;
      }
      state.blob = blob;
      // 停在这里，等用户确认歌名再保存
      setExpanded(true);
      setPhase('review', '录制完成，确认歌名后保存');
      const elapsed = state.startedAt ? Date.now() - state.startedAt : 0;
      const lyrLen = ((state.probe && state.probe.lyrics) || '').length;
      if (elapsed) {
        ui.status.textContent = `录制完成（${fmtClock(elapsed)}），改好歌名点保存`
          + (lyrLen ? ` · 歌词 ${lyrLen} 字` : ' · 保存时会尝试抓歌词');
      }
      ui.title.focus();
      ui.title.select();
      ensureCoverDataUrl();
    };

    rec.start(1000);
    if (audio.paused) audio.play().catch(() => {});
    state.startedAt = Date.now();
    startTick();
    setPhase('recording');
    console.log('[CS-103] 开始录制，mime:', state.recMime);
  }

  function stop() {
    if (state.phase === 'waiting') {
      state.srcObserver && state.srcObserver.disconnect();
      state.srcObserver = null;
      setPhase('idle', '已取消');
      return;
    }
    if (!state.recorder) { setPhase('idle', '当前没有录制'); return; }
    const rec = state.recorder;
    console.log('[CS-120] stop, recorder.state:', rec.state);
    if (rec.state === 'inactive') {
      rec.onstop && rec.onstop();
      return;
    }
    if (rec.state === 'recording') {
      rec.stop();
      if (state.audio && !state.audio.paused) state.audio.pause();
    }
  }

  function startTick() {
    stopTick();
    state.tick = setInterval(() => {
      if (state.phase !== 'recording') return;
      const el = Date.now() - state.startedAt;
      ui.status.textContent = `录制中 ${fmtClock(el)} · 点一次停止`;
      ui.badge.textContent = fmtClock(el);
    }, 500);
  }
  function stopTick() {
    if (state.tick) { clearInterval(state.tick); state.tick = null; }
    ui.badge.textContent = '';
  }

  function resetBlob() {
    state.blob = null;
    state.chunks = [];
    state.processed = false;
    state.startedAt = 0;
    state.coverDataUrl = null;
  }

  // ==================================================================
  // 保存
  // ==================================================================
  async function save() {
    if (!state.blob || state.phase !== 'review') return;

    setPhase('processing', '检查歌词…');
    let lyrics = '';
    if (state.lyricsDirty) {
      // 手改过就以面板为准，不再去页面抓一遍覆盖
      lyrics = tidyLyrics(ui.lyricsText.value);
      console.log('[CS-129a] 使用手改歌词:', lyrics.length, '字');
    } else {
      try { lyrics = await refetchLyrics(); } catch (e) { console.log('[CS-129] 取歌词失败:', e.message); }
      if (!lyrics) { try { lyrics = await ensureLyrics(); } catch (e) { /* 已有日志 */ } }
    }

    const metadata = collectMetadata('suno-' + Date.now());
    if (lyrics) metadata.lyrics = lyrics;
    renderLyrics(metadata.lyrics);

    setPhase('processing', '准备保存…');
    try {
      const cover = await ensureCoverDataUrl();
      const dataUrl = await blobToDataURL(state.blob);
      console.log('[CS-130] 发送保存，title:', metadata.title,
        'cover:', !!cover, '自选封面:', !!state.customCover, '歌词:', (metadata.lyrics || '').length, '字');
      chrome.runtime.sendMessage({
        type: 'SUNO_REC_DOWNLOAD',
        dataUrl,
        mimeType: state.recMime,
        metadata,
        coverDataUrl: cover,
      }, (resp) => {
        if (chrome.runtime.lastError) {
          console.error('[CS-131] sendMessage 失败:', chrome.runtime.lastError.message);
          downloadWebmFallback(dataUrl, state.recMime, metadata.title);
          return;
        }
        if (resp && resp.received) setPhase('processing', '转码中…');
      });
    } catch (e) {
      console.error('[CS-132] 保存失败:', e.message);
      setPhase('idle', '保存失败：' + e.message);
    }
  }

  // 内容脚本没有 chrome.downloads，必须转交 background
  function downloadWebmFallback(dataUrl, mime, title) {
    chrome.runtime.sendMessage({
      type: 'SUNO_REC_FALLBACK_DOWNLOAD',
      dataUrl,
      mimeType: mime,
      title,
    }, (resp) => {
      if (chrome.runtime.lastError || !resp || !resp.ok) {
        setPhase('idle', '保存失败：' + ((resp && resp.error) || 'background 无响应'));
        return;
      }
      setPhase('idle', '已存原始文件（未转码）');
    });
  }

  // background 回传
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;
    switch (msg.type) {
      case 'SUNO_REC_PROGRESS':
        setPhase('processing', msg.message || '转码中…');
        break;
      case 'SUNO_REC_DONE':
        resetBlob();
        setPhase('idle', '✓ 已保存：' + (msg.path || ''));
        break;
      case 'SUNO_REC_ERROR':
        setPhase('idle', '✗ ' + (msg.message || '转码失败'));
        break;
    }
  });

  // ==================================================================
  // UI：Shadow DOM，避免和 Suno 全局样式互相污染
  // ==================================================================
  const host = document.createElement('div');
  host.id = '__suno_rec_host';
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; margin: 0; padding: 0; }
      .wrap {
        font-family: system-ui, -apple-system, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
        color: #0f172a; font-size: 13px; line-height: 1.4;
      }
      .fab {
        width: 54px; height: 54px; border-radius: 50%; border: none;
        background: linear-gradient(145deg, #6366f1, #4338ca);
        box-shadow: 0 8px 22px rgba(49,46,129,.38), inset 0 1px 0 rgba(255,255,255,.25);
        display: flex; align-items: center; justify-content: center;
        cursor: grab; position: relative; transition: transform .14s ease, box-shadow .2s;
        -webkit-tap-highlight-color: transparent; touch-action: none;
      }
      .fab:hover { transform: scale(1.06); }
      .fab:active { cursor: grabbing; }
      .fab .glyph {
        width: 16px; height: 16px; border-radius: 50%; background: #fff;
        box-shadow: 0 0 0 4px rgba(255,255,255,.18);
        transition: all .2s;
      }
      .fab .badge {
        position: absolute; bottom: -2px; left: 50%; transform: translateX(-50%);
        font-size: 9px; font-variant-numeric: tabular-nums; color: #fff;
        background: rgba(15,23,42,.85); padding: 1px 5px; border-radius: 8px;
        white-space: nowrap;
      }
      .fab.wait { background: linear-gradient(145deg,#fbbf24,#d97706); }
      .fab.wait .glyph { background: transparent; border: 2px solid #fff; border-top-color: transparent; animation: spin .8s linear infinite; }
      .fab.rec { background: linear-gradient(145deg,#ef4444,#b91c1c); animation: pulse 1.6s infinite; }
      .fab.rec .glyph { width: 14px; height: 14px; border-radius: 3px; }
      .fab.proc { background: linear-gradient(145deg,#94a3b8,#64748b); }
      .fab.review { background: linear-gradient(145deg,#14b8a6,#0d9488); }

      .panel {
        display: none; width: 316px; background: #fff; border-radius: 14px;
        box-shadow: 0 14px 40px rgba(15,23,42,.22), 0 0 0 1px rgba(15,23,42,.06);
        overflow: hidden; max-height: calc(100vh - 16px); flex-direction: column;
      }
      .panel > * { flex: none; }
      .wrap.open .panel { display: flex; }
      .wrap.open .fab { display: none; }

      .hdr {
        display: flex; align-items: center; gap: 10px; padding: 10px 10px 8px;
        background: linear-gradient(180deg,#f8fafc,#fff); cursor: grab;
        border-bottom: 1px solid #eef2f7; touch-action: none;
      }
      .hdr:active { cursor: grabbing; }
      .cover {
        width: 42px; height: 42px; border-radius: 8px; object-fit: cover;
        background: #eef2f7; flex: none; display: block;
      }
      .cover:not(.has) { opacity: .35; }
      .hdr-main { flex: 1; min-width: 0; }
      input.title {
        width: 100%; border: 1px solid transparent; background: #fff;
        border-radius: 6px; padding: 3px 6px; font: 600 13px/1.3 inherit;
        color: #0f172a; outline: none; text-overflow: ellipsis;
      }
      input.title:hover { border-color: #e2e8f0; }
      input.title:focus { border-color: #6366f1; box-shadow: 0 0 0 3px rgba(99,102,241,.12); }
      .meta { font-size: 10px; color: #94a3b8; padding: 2px 7px 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .collapse {
        flex: none; width: 24px; height: 24px; border-radius: 6px; border: none;
        background: #f1f5f9; color: #64748b; cursor: pointer; font-size: 15px; line-height: 1;
      }
      .collapse:hover { background: #e2e8f0; color: #334155; }

      .coverbar { display: flex; align-items: center; gap: 6px; padding: 0 10px 8px; }
      button.mini { padding: 5px 8px; font-size: 11px; line-height: 1; border-radius: 7px; }
      .coverhint { font-size: 10px; color: #94a3b8; margin-left: auto; white-space: nowrap; }
      .cover { cursor: pointer; }
      .status { padding: 8px 12px; font-size: 11px; color: #64748b; min-height: 29px; }      .status.err { color: #dc2626; }
      .status.ok { color: #0d9488; }

      .lyricsbox { padding: 0 10px 8px; }
      .lyricshdr { display: flex; align-items: center; gap: 6px; padding: 0 2px 4px; flex-wrap: wrap; row-gap: 4px; }
      .lyricshdr button { flex: none; }
      .lyricslabel { font-size: 10px; font-weight: 600; color: #64748b; letter-spacing: .04em; }
      .lyricshint { font-size: 10px; color: #94a3b8; flex: 1 1 70px; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .lyricshint.warn { color: #d97706; }
      .lyricstext {
        font-family: inherit; font-size: 10px; line-height: 1.5; color: #475569;
        background: #f8fafc; border: 1px solid #eef2f7; border-radius: 8px;
        padding: 6px 7px; height: 132px; width: 100%; resize: vertical;
        white-space: pre-wrap; word-break: break-word; margin: 0; display: block;
        outline: none; overflow: auto;
      }
      .lyricstext:focus { border-color: #6366f1; background: #fff; box-shadow: 0 0 0 3px rgba(99,102,241,.1); }
      .lyricstext.dirty { border-color: #fbbf24; background: #fffbeb; }
      .lyricstip {
        font-size: 10px; line-height: 1.5; color: #94a3b8;
        padding: 4px 2px 0;
      }
      .lyricstip.warn { color: #d97706; }
      .lyricbar { display: flex; gap: 6px; padding: 6px 0 0; flex-wrap: wrap; }

      .actions { display: flex; gap: 8px; padding: 0 10px 10px; }
      button.primary {
        flex: 1; border: none; border-radius: 9px; padding: 9px 12px;
        font: 600 13px/1 inherit; color: #fff; cursor: pointer;
        background: linear-gradient(145deg,#6366f1,#4f46e5);
        transition: filter .15s;
      }
      button.primary:hover { filter: brightness(1.08); }
      button.primary:disabled { background: #cbd5e1; cursor: default; filter: none; }
      button.primary.rec { background: linear-gradient(145deg,#ef4444,#dc2626); }
      button.primary.wait { background: linear-gradient(145deg,#f59e0b,#d97706); }
      button.primary.review { background: linear-gradient(145deg,#14b8a6,#0d9488); }
      button.ghost {
        border: 1px solid #e2e8f0; background: #fff; color: #475569;
        border-radius: 9px; padding: 9px 11px; font: 500 12px/1 inherit; cursor: pointer;
      }
      button.ghost:hover { background: #f8fafc; border-color: #cbd5e1; }

      .foot { padding: 0 12px 9px; font-size: 10px; color: #cbd5e1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }

      @keyframes spin { to { transform: rotate(360deg); } }
      @keyframes pulse {
        0%,100% { box-shadow: 0 0 0 0 rgba(239,68,68,.45); }
        50% { box-shadow: 0 0 0 12px rgba(239,68,68,0); }
      }
    </style>
    <div class="wrap">
      <button class="fab" title="Suno Recorder">
        <span class="glyph"></span>
        <span class="badge"></span>
      </button>
      <div class="panel">
        <div class="hdr">
          <img class="cover" alt="" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=">
          <div class="hdr-main">
            <input class="title" type="text" spellcheck="false" placeholder="歌曲名（可改）">
            <div class="meta">识别中…</div>
          </div>
          <button class="collapse" title="收起">–</button>
        </div>
        <div class="coverbar">
          <button class="ghost mini pickCover">选图当封面</button>
          <button class="ghost mini resetCover">用原图</button>
          <span class="coverhint"></span>
        </div>
        <input class="coverFile" type="file" accept="image/*" style="display:none">
        <div class="lyricsbox">
          <div class="lyricshdr">
            <span class="lyricslabel">歌词</span>
            <span class="lyricshint">抓取中…</span>
            <button class="ghost mini resetLyrics" title="丢掉手改，重新抓一遍" style="display:none">还原</button>
            <button class="ghost mini refetchLyrics" title="重新抓取页面上的歌词">刷新</button>
          </div>
          <textarea class="lyricstext" spellcheck="false" placeholder="抓到的歌词会显示在这里，可以直接改"></textarea>
          <div class="lyricbar">
            <button class="ghost mini stripParen" title="删掉小括号里的注释：(whispered)、（轻声）">去( )</button>
            <button class="ghost mini stripBracket" title="删掉方括号里的内容，包括 [Verse 1] 这类段落标记">去[ ]</button>
            <button class="ghost mini stripBlank" title="删掉所有空行">去空行</button>
          </div>
          <div class="lyricstip">页面的歌词默认是折叠的：请先在页面上点「More」展开全部歌词，再点「刷新抓取」。</div>
        </div>
        <div class="status">就绪</div>
        <div class="actions">
          <button class="primary">播放+录制</button>
        </div>
        <div class="foot">按住拖动可移动 · 歌名和歌词保存前都能改</div>
      </div>
    </div>
  `;

  const ui = {
    wrap: shadow.querySelector('.wrap'),
    fab: shadow.querySelector('.fab'),
    badge: shadow.querySelector('.badge'),
    panel: shadow.querySelector('.panel'),
    hdr: shadow.querySelector('.hdr'),
    cover: shadow.querySelector('.cover'),
    title: shadow.querySelector('.title'),
    meta: shadow.querySelector('.meta'),
    collapse: shadow.querySelector('.collapse'),
    status: shadow.querySelector('.status'),
    primary: shadow.querySelector('.primary'),
    pickCover: shadow.querySelector('.pickCover'),
    resetCover: shadow.querySelector('.resetCover'),
    coverFile: shadow.querySelector('.coverFile'),
    coverHint: shadow.querySelector('.coverhint'),
    lyricsText: shadow.querySelector('.lyricstext'),
    lyricsHint: shadow.querySelector('.lyricshint'),
    refetchLyrics: shadow.querySelector('.refetchLyrics'),
    resetLyrics: shadow.querySelector('.resetLyrics'),
    stripParen: shadow.querySelector('.stripParen'),
    stripBracket: shadow.querySelector('.stripBracket'),
    stripBlank: shadow.querySelector('.stripBlank'),
    lyricsTip: shadow.querySelector('.lyricstip'),
  };

  // ---------- 位置与展开状态 ----------
  function loadUI() {
    try { return JSON.parse(localStorage.getItem(UI_KEY)) || {}; } catch { return {}; }
  }
  function saveUI(patch) {
    const cur = loadUI();
    Object.assign(cur, patch);
    try { localStorage.setItem(UI_KEY, JSON.stringify(cur)); } catch { /* ignore */ }
  }

  function clampPosition() {
    const w = host.offsetWidth || 54;
    const h = host.offsetHeight || 54;
    let l = parseFloat(host.style.left) || 0;
    let t = parseFloat(host.style.top) || 0;
    l = Math.max(6, Math.min(window.innerWidth - w - 6, l));
    t = Math.max(6, Math.min(window.innerHeight - h - 6, t));
    host.style.left = l + 'px';
    host.style.top = t + 'px';
  }

  function placeInitial() {
    const saved = loadUI();
    const w = 54, h = 54;
    const left = typeof saved.left === 'number' ? saved.left : window.innerWidth - w - 26;
    const top = typeof saved.top === 'number' ? saved.top : window.innerHeight - h - 110;
    host.style.left = Math.max(6, Math.min(window.innerWidth - w - 6, left)) + 'px';
    host.style.top = Math.max(6, Math.min(window.innerHeight - h - 6, top)) + 'px';
  }

  function setExpanded(open) {
    ui.wrap.classList.toggle('open', !!open);
    requestAnimationFrame(clampPosition);
    saveUI({ open: !!open });
  }

  // ---------- 拖动 ----------
  let drag = null;
  function beginDrag(e, onClick) {
    if (e.button !== undefined && e.button !== 0) return;
    const rect = host.getBoundingClientRect();
    drag = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top, moved: false, onClick };
    e.preventDefault();
    e.stopPropagation();
  }

  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x;
    const dy = e.clientY - drag.y;
    if (!drag.moved && Math.hypot(dx, dy) > 4) drag.moved = true;
    if (!drag.moved) return;
    const w = host.offsetWidth, h = host.offsetHeight;
    const l = Math.max(6, Math.min(window.innerWidth - w - 6, drag.left + dx));
    const t = Math.max(6, Math.min(window.innerHeight - h - 6, drag.top + dy));
    host.style.left = l + 'px';
    host.style.top = t + 'px';
  }, true);

  window.addEventListener('pointerup', (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (d.moved) {
      saveUI({ left: parseFloat(host.style.left), top: parseFloat(host.style.top) });
    } else if (d.onClick) {
      d.onClick(e);
    }
  }, true);

  window.addEventListener('pointercancel', () => { drag = null; }, true);

  window.addEventListener('resize', clampPosition);

  ui.fab.addEventListener('pointerdown', (e) => beginDrag(e, () => setExpanded(true)));
  ui.hdr.addEventListener('pointerdown', (e) => {
    if (e.target.closest('input, button')) return;
    beginDrag(e, null);
  });
  ui.collapse.addEventListener('click', (e) => {
    e.stopPropagation();
    setExpanded(false);
  });

  // 阻止事件冒泡到页面（避免误触 Suno 的快捷键/播放器）
  ['click', 'pointerdown', 'pointerup', 'keydown', 'keyup', 'keypress'].forEach((t) => {
    host.addEventListener(t, (e) => e.stopPropagation());
  });

  ui.title.addEventListener('input', () => { state.titleDirty = true; });
  ui.title.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); onPrimary(); }
  });

  // ---------- 换封面 ----------
  const openCoverPicker = () => { ui.coverFile.value = ''; ui.coverFile.click(); };
  ui.pickCover.addEventListener('click', openCoverPicker);
  ui.cover.addEventListener('click', openCoverPicker);
  ui.resetCover.addEventListener('click', () => {
    applyCustomCover(null);
    setPhase(state.phase, '已恢复页面原封面');
  });
  ui.refetchLyrics.addEventListener('click', (e) => {
    e.stopPropagation();
    if (state.lyricsDirty && !window.confirm('手改的歌词会被页面抓取覆盖，继续？')) return;
    refetchLyrics();
  });
  ui.resetLyrics.addEventListener('click', (e) => {
    e.stopPropagation();
    markLyricsDirty(false);
    refetchLyrics();
  });
  ui.stripParen.addEventListener('click', (e) => {
    e.stopPropagation();
    applyStrip('paren');
  });
  ui.stripBracket.addEventListener('click', (e) => {
    e.stopPropagation();
    applyStrip('bracket');
  });
  ui.stripBlank.addEventListener('click', (e) => {
    e.stopPropagation();
    applyStrip('blank');
  });
  ui.lyricsText.addEventListener('input', () => {
    markLyricsDirty(true);
  });
  // 面板里的输入别被页面快捷键吃掉
  ui.lyricsText.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') e.stopPropagation();
  });

  ui.coverFile.addEventListener('change', async () => {
    const file = ui.coverFile.files && ui.coverFile.files[0];
    if (!file) return;
    if (!/^image\//.test(file.type)) { setPhase(state.phase, '✗ 这不是图片文件'); return; }
    try {
      setPhase(state.phase, '处理图片…');
      const dataUrl = await fileToCoverDataUrl(file);
      applyCustomCover(dataUrl);
      console.log('[CS-CV] 自选封面已就绪，大小:', Math.round(dataUrl.length / 1024), 'KB');
      setPhase(state.phase, '✓ 封面已换（1536×1536）');
    } catch (e) {
      setPhase(state.phase, '✗ 封面处理失败：' + e.message);
    }
  });

  // ---------- 状态机渲染 ----------
  function setPhase(phase, msg) {
    state.phase = phase;
    if (phase !== 'recording') stopTick();

    const map = {
      idle: '',
      waiting: 'wait',
      recording: 'rec',
      review: 'review',
      processing: 'proc',
    };
    ui.fab.className = 'fab ' + (map[phase] || '');
    ui.primary.className = 'primary ' + (map[phase] || '');

    const labels = {
      idle: '播放+录制',
      waiting: '取消',
      recording: '停止录制',
      review: '保存 MP3',
      processing: '处理中…',
    };
    if (phase === 'idle') {
      syncIdleButtons();
    } else {
      ui.primary.textContent = labels[phase] || '保存 MP3';
      ui.primary.disabled = phase === 'processing';
    }
    ui.primary.disabled = phase === 'processing';
    ui.title.disabled = phase === 'processing';

    if (msg) {
      ui.status.textContent = msg;
      ui.status.className = 'status' + (msg.startsWith('✗') ? ' err' : (msg.startsWith('✓') ? ' ok' : ''));
    }
  }

  function onPrimary() {
    switch (state.phase) {
      case 'idle': start(); break;
      case 'waiting': stop(); break;
      case 'recording': stop(); break;
      case 'review': save(); break;
    }
  }

  ui.primary.addEventListener('click', onPrimary);

  // ==================================================================
  // 挂载 + 防冲掉
  // ==================================================================
  host.style.cssText = 'position:fixed;z-index:2147483647;left:0;top:0;';
  const mountPoint = document.body || document.documentElement;
  mountPoint.appendChild(host);
  placeInitial();
  if (loadUI().open) setExpanded(true);

  const remountObserver = new MutationObserver(() => {
    if (!host.isConnected) {
      (document.body || document.documentElement).appendChild(host);
    }
  });
  remountObserver.observe(document.documentElement, { childList: true });

  pullProbe();
  setTimeout(pullProbe, 800);
  setTimeout(pullProbe, 2500);
  setInterval(pullProbe, 5000);

  // 进页面就先把歌词弄好：探针有就用，没有就去点开页面歌词 + More
  let lyricsBootTimer = null;
  const lyricsBoot = () => {
    if (state.lyricsBusy) return;
    if (state.lyricsFallback) return;
    if (state.lyricsTried) return;
    state.lyricsTried = true;
    refetchLyrics({ keepEdit: true });
  };
  lyricsBootTimer = setTimeout(lyricsBoot, 1800);
  // SPA 切歌：探针换了 id 后重新来一遍
  let lastSongId = '';
  setInterval(() => {
    const id = (state.probe && state.probe.id) || '';
    if (id && id !== lastSongId) {
      lastSongId = id;
      state.lyricsTried = false;
      clearTimeout(lyricsBootTimer);
      lyricsBootTimer = setTimeout(lyricsBoot, 1200);
    }
  }, 1500);

  console.log('[Suno Recorder] UI 已注入（Shadow DOM），audio 元素:', document.querySelectorAll('audio').length);
})();
