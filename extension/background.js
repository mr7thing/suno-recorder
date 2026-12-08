// ===================================================================
// Suno Recorder — Service worker
// -------------------------------------------------------------------
// 主路径: offscreen document + ffmpeg.wasm 浏览器内转码（可嵌封面）
// 兜底:   native host（可选）→ 原始 webm
// 录制源: 只认页面播放音频（captureStream），不做源文件直取
// ===================================================================

console.log('[Suno Recorder] background service worker started');

const NM_HOST = 'com.suno.recorder';
const OFFSCREEN_URL = 'offscreen.html';
const OFFSCREEN_REASON = 'WORKERS'; // ffmpeg.wasm 在 offscreen 内起 Web Worker
const TIMEOUT_MS = 300000;
const MAX_RESOURCE = 48 * 1024 * 1024;

let activeTabId = null;

// ---------- 点扩展图标：兜底注入（主世界探针 + 隔离世界 UI） ----------
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['page_probe.js'], world: 'MAIN' });
  } catch (e) {
    console.log('[BG-010] 注入探针失败:', e.message);
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content_iso.js'] });
  } catch (e) {
    console.log('[BG-011] 注入 UI 失败:', e.message);
  }
});

// ---------- 统一消息入口 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  switch (msg.type) {
    case 'SUNO_REC_DOWNLOAD': {
      const tabId = sender.tab?.id;
      activeTabId = tabId;
      console.log('[BG-100] 收到录制数据，title:', msg.metadata?.title,
        'cover:', !!msg.coverDataUrl, 'mime:', msg.mimeType);
      sendResponse({ received: true });
      void processAudio(msg.dataUrl, msg.mimeType, msg.metadata, msg.coverDataUrl, tabId);
      return false;
    }

    case 'SUNO_FETCH_RESOURCE': {
      void fetchResource(msg.url).then(sendResponse);
      return true; // 异步
    }

    case 'SUNO_REC_FALLBACK_DOWNLOAD': {
      void downloadRaw(msg).then(sendResponse);
      return true;
    }

    case 'SUNO_OFFSCREEN_PROGRESS': {
      setBadge('…', '#f59e0b');
      if (activeTabId && typeof msg.progress === 'number') {
        sendTab(activeTabId, {
          type: 'SUNO_REC_PROGRESS',
          message: `转码中 ${Math.round(msg.progress * 100)}%`,
        });
      }
      return false;
    }
  }
  return false;
});

function sendTab(tabId, msg) {
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, msg).catch((e) => {
    console.log('[BG-101] sendTab 失败:', e.message);
  });
}

// ==================================================================
// 转码编排
// ==================================================================
async function processAudio(dataUrl, mimeType, metadata, coverDataUrl, tabId) {
  try {
    await transcodeViaOffscreen({ dataUrl, mimeType, metadata, coverDataUrl }, tabId);
  } catch (e) {
    const reason = String(e && e.message);
    console.log('[BG-110] offscreen 失败:', reason);
    notify('WASM 转码失败（转兜底）', reason.slice(0, 180));
    sendTab(tabId, { type: 'SUNO_REC_PROGRESS', message: 'WASM 失败，试本地转码…' });
    try {
      await transcodeViaHost({ dataUrl, mimeType, metadata, coverDataUrl }, tabId);
    } catch (e2) {
      console.log('[BG-111] native host 也失败:', String(e2 && e2.message));
      setBadge('!', '#dc2626');
      setTimeout(() => setBadge(''), 5000);
      try {
        await downloadWebm(dataUrl, mimeType, metadata);
        sendTab(tabId, { type: 'SUNO_REC_ERROR', message: '转码失败，已保存原始文件' });
      } catch (e3) {
        sendTab(tabId, { type: 'SUNO_REC_ERROR', message: String(e3 && e3.message) });
      }
    }
  }
}

// 按文件头判断真实媒体类型；认不出来说明是私有封装/加密
function sniffAudioMime(buf) {
  const ascii = (o, n) => {
    let s = '';
    for (let i = o; i < o + n && i < buf.length; i++) s += String.fromCharCode(buf[i]);
    return s;
  };
  if (buf.length < 16) return '';
  const box = ascii(4, 4);
  if (box === 'ftyp' || box === 'styp') return 'audio/mp4';
  if (ascii(0, 4) === 'OggS') return 'audio/ogg';
  if (ascii(0, 4) === 'fLaC') return 'audio/flac';
  if (ascii(0, 4) === 'RIFF') return 'audio/wav';
  if (ascii(0, 3) === 'ID3') return 'audio/mpeg';
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'audio/mpeg';
  return '';
}

// ---------- Offscreen + ffmpeg.wasm 转码 ----------
async function transcodeViaOffscreen({ dataUrl, mimeType, metadata, coverDataUrl }, tabId) {
  await ensureOffscreen();
  await pingOffscreen();

  const filename = `suno-recorder/${sanitize(metadata && metadata.title) || 'suno-' + Date.now()}.mp3`;

  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => reject(new Error('WASM 转码超时（5 分钟）')), TIMEOUT_MS);

    chrome.runtime.sendMessage({
      type: 'SUNO_OFFSCREEN_TRANSCODE',
      dataUrl,
      mimeType,
      metadata,
      coverDataUrl,
      filename,
    }, (resp) => {
      clearTimeout(timeoutId);
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!resp || !resp.ok) {
        reject(new Error((resp && resp.error) || 'offscreen 转码失败'));
        return;
      }
      // offscreen 内直接用 blob URL 落盘（省掉十几 MB 的 base64 回传）
      if (resp.downloaded) {
        done(resp.path || filename);
        resolve();
        return;
      }
      chrome.downloads.download({ url: resp.dataUrl, filename }, (downloadId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        console.log('[BG-130] MP3 已下载，id:', downloadId);
        done(filename);
        resolve();
      });
    });
  });

  function done(path) {
    setBadge('✓', '#10b981');
    notify((metadata && metadata.title) || 'Suno 歌曲', 'MP3 已保存');
    sendTab(tabId, { type: 'SUNO_REC_DONE', path });
    setTimeout(() => setBadge(''), 5000);
  }
}

function pingOffscreen(retries = 20) {
  return new Promise((resolve, reject) => {
    const attempt = (left) => {
      chrome.runtime.sendMessage({ type: 'SUNO_OFFSCREEN_PING' }, (resp) => {
        if (chrome.runtime.lastError || !resp || !resp.pong) {
          if (left <= 0) { reject(new Error('offscreen 无响应，页面加载异常')); return; }
          setTimeout(() => attempt(left - 1), 500);
          return;
        }
        resolve();
      });
    };
    attempt(retries);
  });
}

let offscreenCreating = null;

async function ensureOffscreen() {
  if (!chrome.offscreen || !chrome.offscreen.createDocument) {
    throw new Error('chrome.offscreen 不可用（manifest 缺权限或 Chrome < 109）');
  }
  if (offscreenCreating) return offscreenCreating;
  offscreenCreating = (async () => {
    let existing = [];
    if (chrome.runtime.getContexts) {
      existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] })
        .catch(() => []);
    } else {
      const cls = await clients.matchAll({ includeUncontrolled: true }).catch(() => []);
      existing = cls.filter((c) => c.url === chrome.runtime.getURL(OFFSCREEN_URL));
    }
    if (existing.length === 0) {
      try {
        await chrome.offscreen.createDocument({
          url: OFFSCREEN_URL,
          reasons: [OFFSCREEN_REASON],
          justification: '使用 ffmpeg.wasm 将音频转码为 MP3 并嵌入封面',
        });
      } catch (e) {
        const m = String(e && e.message);
        if (m.includes('single offscreen') || m.includes('already')) {
          await chrome.offscreen.closeDocument().catch(() => {});
          await chrome.offscreen.createDocument({
            url: OFFSCREEN_URL,
            reasons: [OFFSCREEN_REASON],
            justification: '使用 ffmpeg.wasm 将音频转码为 MP3 并嵌入封面',
          });
        } else {
          notify('Offscreen 创建失败', m.slice(0, 180));
          throw e;
        }
      }
    }
  })();
  try { await offscreenCreating; } finally { offscreenCreating = null; }
}

// ---------- Native Host 兜底 ----------
function transcodeViaHost({ dataUrl, mimeType, metadata, coverDataUrl }, tabId) {
  return new Promise((resolve, reject) => {
    try {
      const port = chrome.runtime.connectNative(NM_HOST);
      let settled = false;
      let offset = 0, seq = 0, inflight = 0;
      const CHUNK = 256 * 1024;
      const MAX_INFLIGHT = 4;
      const timeoutId = setTimeout(() => finish(new Error('转码超时（120s）')), 120000);

      function finish(err) {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        try { port.disconnect(); } catch { /* ignore */ }
        if (err) reject(err); else resolve();
      }
      function sendNext() {
        while (inflight < MAX_INFLIGHT && offset < dataUrl.length) {
          port.postMessage({ type: 'chunk', seq, data: dataUrl.slice(offset, offset + CHUNK) });
          offset += CHUNK; seq++; inflight++;
        }
        if (offset >= dataUrl.length && inflight === 0) port.postMessage({ type: 'convert_end' });
      }

      port.onMessage.addListener((m) => {
        switch (m.type) {
          case 'hello':
            port.postMessage({
              type: 'convert_start',
              metadata,
              mimeType,
              // native messaging 单条 1MB 上限，封面太大就不带
              coverDataUrl: (coverDataUrl && coverDataUrl.length < 600000) ? coverDataUrl : null,
            });
            sendNext();
            break;
          case 'chunk_ack': inflight--; sendNext(); break;
          case 'progress':
            setBadge('…', '#f59e0b');
            sendTab(tabId, { type: 'SUNO_REC_PROGRESS', message: m.message });
            break;
          case 'done':
            setBadge('✓', '#10b981');
            notify((metadata && metadata.title) || 'Suno 录制', 'MP3 已保存: ' + m.path);
            sendTab(tabId, { type: 'SUNO_REC_DONE', path: m.path });
            setTimeout(() => setBadge(''), 5000);
            finish(null);
            break;
          case 'error':
            sendTab(tabId, { type: 'SUNO_REC_ERROR', message: m.message });
            finish(new Error(m.message));
            break;
        }
      });
      port.onDisconnect.addListener(() => {
        finish(new Error(chrome.runtime.lastError?.message || 'host 退出'));
      });
    } catch (e) {
      reject(e);
    }
  });
}

// ==================================================================
// 资源拉取（CDN 常无 CORS 头，只能靠扩展的 host 权限）
// ==================================================================
async function fetchResource(url) {
  try {
    if (!/^https?:\/\//i.test(String(url || ''))) return { ok: false, error: '非法地址' };
    // 带上 host 权限后扩展的 fetch 不受 CORS 限制；CDN 没有 ACAO 也能取
    // 用 omit 别把 Suno 的 cookie 带给 CloudFront
    const resp = await fetch(url, { credentials: 'omit', cache: 'no-store' });
    if (!resp.ok) return { ok: false, error: 'HTTP ' + resp.status };
    const buf = new Uint8Array(await resp.arrayBuffer());
    if (!buf.length) return { ok: false, error: '空响应' };
    if (buf.length > MAX_RESOURCE) return { ok: false, error: '资源过大' };
    // CDN 常把 mp3/jpeg 一律返回 application/octet-stream，此时按文件头/扩展名猜更准
    let ct = resp.headers.get('content-type') || '';
    const sniffed = sniffAudioMime(buf);
    if (!ct || /octet-stream|binary/i.test(ct)) ct = sniffed || guessType(url);
    return {
      ok: true,
      dataUrl: `data:${ct};base64,` + bytesToBase64(buf),
      size: buf.length,
      contentType: ct,
      sniffed,
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

function guessType(url) {
  const u = String(url).toLowerCase();
  if (/\.mp3(\?|#|$)/.test(u)) return 'audio/mpeg';
  if (/\.m4a(\?|#|$)/.test(u)) return 'audio/mp4';
  if (/\.wav(\?|#|$)/.test(u)) return 'audio/wav';
  if (/\.ogg(\?|#|$)/.test(u)) return 'audio/ogg';
  if (/\.png(\?|#|$)/.test(u)) return 'image/png';
  if (/\.webp(\?|#|$)/.test(u)) return 'image/webp';
  if (/\.(jpe?g)(\?|#|$)/.test(u)) return 'image/jpeg';
  return 'application/octet-stream';
}

function bytesToBase64(bytes) {
  let bin = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(bin);
}

// ==================================================================
// 下载
// ==================================================================
async function downloadRaw({ dataUrl, mimeType, title }) {
  try {
    const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const ext = pickExt(mimeType);
    const filename = `suno-recorder/${sanitize(title) || 'suno-' + ts}.${ext}`;
    await chrome.downloads.download({ url: dataUrl, filename, saveAs: true });
    notify(title || 'Suno 录制', '已保存原始文件（未转码）');
    return { ok: true, path: filename };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

async function downloadWebm(dataUrl, mimeType, metadata) {
  const title = metadata && metadata.title;
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = title ? sanitize(title) : 'suno-' + ts;
  const filename = `suno-recorder/${base}.${pickExt(mimeType)}`;
  await chrome.downloads.download({ url: dataUrl, filename, saveAs: true });
  notify(title || 'Suno 录制', '转码失败，已保存原始文件');
}

function pickExt(mime = '') {
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('ogg')) return 'ogg';
  if (mime.includes('mp4') || mime.includes('m4a')) return 'm4a';
  if (mime.includes('mpeg') || mime.includes('mp3')) return 'mp3';
  return 'bin';
}

function sanitize(name) {
  return String(name || '').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 90);
}

// ---------- UI ----------
function setBadge(text, color) {
  chrome.action.setBadgeText({ text });
  if (color) chrome.action.setBadgeBackgroundColor({ color });
}

function notify(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icon.png',
    title: String(title).slice(0, 60),
    message: String(message).slice(0, 200),
  });
}
