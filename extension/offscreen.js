// ===================================================================
// Suno Recorder — Offscreen 转码器（ffmpeg.wasm）
// -------------------------------------------------------------------
// v0.6.0：支持两种输入
//   - 录制流（webm/opus）→ libmp3lame 320k
//   - 源文件（已是 mp3）  → 直接 -c:a copy，秒转，且零二次损失
// 支持嵌入封面（ID3 APIC），封面走 attached_pic
// ===================================================================

console.log('[OS-001] offscreen.js 开始加载');
console.log('[OS-002] FFmpegWASM 类型:', typeof FFmpegWASM);

const { FFmpeg } = FFmpegWASM;
const ffmpeg = new FFmpeg();
let loaded = false;
let loading = null;

// ---------- 加载 ffmpeg-core ----------
function ensureLoaded() {
  if (loaded) return Promise.resolve();
  if (loading) return loading;
  loading = (async () => {
    const base = chrome.runtime.getURL('vendor/');
    console.log('[OS-102] ffmpeg.load 开始:', base);
    const t0 = performance.now();

    let lastReport = 0;
    ffmpeg.on('progress', ({ progress }) => {
      const now = performance.now();
      if (now - lastReport < 500) return; // 限流，避免刷爆消息通道
      lastReport = now;
      chrome.runtime.sendMessage({ type: 'SUNO_OFFSCREEN_PROGRESS', progress }).catch(() => {});
    });
    ffmpeg.on('log', ({ message }) => console.log('[OS-106]', message));

    try {
      await ffmpeg.load({
        coreURL: base + 'ffmpeg-core.js',
        wasmURL: base + 'ffmpeg-core.wasm',
        // 不要传 classWorkerURL：814.ffmpeg.js 是经典脚本，module worker 会挂
      });
      loaded = true;
      console.log('[OS-107] ffmpeg.load 完成，耗时', ((performance.now() - t0) / 1000).toFixed(2) + 's');
    } catch (e) {
      const detail = e instanceof Error ? (e.message + '\n' + e.stack) : String(e);
      console.log('[OS-108] ffmpeg.load 失败:', detail);
      throw new Error('ffmpeg.load 失败: ' + detail);
    }
  })();
  return loading;
}

// ---------- 元数据 → -metadata ----------
function metadataArgs(meta = {}) {
  const args = [];
  if (meta.title) args.push('-metadata', `title=${meta.title}`);
  if (meta.artist) args.push('-metadata', `artist=${meta.artist}`);
  args.push('-metadata', 'album=Suno');
  const date = parseDate(meta.createdAt);
  if (date) args.push('-metadata', `date=${date}`);
  args.push('-metadata', 'genre=AI Generated');
  if (meta.tags) args.push('-metadata', `comment=${meta.tags}`);
  if (meta.lyrics) args.push('-metadata', `lyrics=${meta.lyrics}`);
  if (meta.modelVersion) args.push('-metadata', `TXXX:Suno-Version=${meta.modelVersion}`);
  return args;
}

function parseDate(s) {
  if (!s) return '';
  const cn = String(s).match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  if (cn) return `${cn[1]}-${String(cn[2]).padStart(2, '0')}-${String(cn[3]).padStart(2, '0')}`;
  const iso = String(s).match(/(\d{4})-(\d{2})-(\d{2})/);
  return iso ? iso[0] : '';
}

// ---------- base64 <-> Uint8Array ----------
function dataUrlToUint8(dataUrl) {
  const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function uint8ToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function extFromMime(mime = '') {
  const m = String(mime || '').toLowerCase();
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  if (m.includes('wav')) return 'wav';
  if (m.includes('ogg')) return 'ogg';
  return 'webm';
}

// ---------- 参数组装 ----------
function buildArgs(inputName, srcIsMp3, hasCover, metadata) {
  const args = ['-y', '-i', inputName];
  if (hasCover) args.push('-i', 'cover.img');

  if (hasCover) {
    args.push(
      '-map', '0:a:0',
      '-map', '1:v:0',
      '-c:v', 'copy',
      '-disposition:v', 'attached_pic',
      '-metadata:s:v', 'title=Album cover',
      '-metadata:s:v', 'comment=Cover (front)',
    );
  } else {
    args.push('-map', '0:a:0');
  }

  if (srcIsMp3) args.push('-c:a', 'copy');
  else args.push('-c:a', 'libmp3lame', '-b:a', '320k');

  args.push('-id3v2_version', '3');
  args.push(...metadataArgs(metadata));
  args.push('output.mp3');
  return args;
}

async function execWith(args) {
  console.log('[OS-303] ffmpeg.exec:', JSON.stringify(args));
  const t = performance.now();
  await ffmpeg.exec(args);
  console.log('[OS-304] ffmpeg.exec 完成，耗时', ((performance.now() - t) / 1000).toFixed(2) + 's');
}

// ---------- 转码主流程 ----------
async function transcode({ dataUrl, mimeType, metadata, coverDataUrl, filename }) {
  console.log('[OS-300] transcode，mime:', mimeType, 'cover:', !!coverDataUrl,
    'title:', metadata && metadata.title);

  await ensureLoaded();

  const ext = extFromMime(mimeType);
  const srcIsMp3 = ext === 'mp3';
  const inputName = 'input.' + ext;

  const inputBytes = dataUrlToUint8(dataUrl);
  console.log('[OS-301] 输入大小:', inputBytes.length, 'bytes');
  await ffmpeg.writeFile(inputName, inputBytes);

  let hasCover = false;
  if (coverDataUrl) {
    try {
      const coverBytes = dataUrlToUint8(coverDataUrl);
      if (coverBytes.length > 1024) {
        await ffmpeg.writeFile('cover.img', coverBytes);
        hasCover = true;
        console.log('[OS-302] 封面写入:', coverBytes.length, 'bytes');
      }
    } catch (e) {
      console.log('[OS-302b] 封面写入失败，忽略:', e.message);
      hasCover = false;
    }
  }

  try {
    await execWith(buildArgs(inputName, srcIsMp3, hasCover, metadata));
  } catch (e) {
    if (!hasCover) throw e;
    // 封面编码器/容器不兼容时，退回无封面，别让整单失败
    console.log('[OS-305] 带封面转码失败，退回无封面:', e && e.message);
    await execWith(buildArgs(inputName, srcIsMp3, false, metadata));
    hasCover = false;
  }

  let mp3Bytes = await ffmpeg.readFile('output.mp3');
  console.log('[OS-306] 输出 MP3:', mp3Bytes.length, 'bytes');

  // ffmpeg 的 -metadata lyrics= 在部分构建里会退化成 TXXX，这里再补一个标准 USLT，
  // 播放器（foobar / MusicBee / 手机自带播放器）才认
  if (metadata && metadata.lyrics && globalThis.SunoID3) {
    try {
      mp3Bytes = SunoID3.injectLyrics(mp3Bytes, metadata.lyrics);
      console.log('[OS-306b] USLT 已写入，大小:', mp3Bytes.length);
    } catch (e) {
      console.log('[OS-306c] USLT 写入失败（保留原标签）:', e && e.message);
    }
  }

  await ffmpeg.deleteFile(inputName).catch(() => {});
  await ffmpeg.deleteFile('output.mp3').catch(() => {});
  if (hasCover) await ffmpeg.deleteFile('cover.img').catch(() => {});

  // 优先在 offscreen 里直接用 blob URL 落盘：省掉十几 MB 的 base64 回传
  if (filename && chrome.downloads && chrome.downloads.download) {
    let blobUrl = '';
    try {
      const blob = new Blob([mp3Bytes], { type: 'audio/mpeg' });
      blobUrl = URL.createObjectURL(blob);
      const id = await chrome.downloads.download({ url: blobUrl, filename, saveAs: false });
      if (typeof id === 'number') {
        console.log('[OS-307] offscreen 内已落盘:', filename);
        setTimeout(() => { try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ } }, 60000);
        return { downloaded: true, path: filename };
      }
      throw new Error('downloads.download 未返回 id');
    } catch (e) {
      console.log('[OS-307b] offscreen 落盘失败，回退 dataURL:', e && e.message);
      if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ } }
    }
  }

  const mp3DataUrl = 'data:audio/mpeg;base64,' + uint8ToBase64(mp3Bytes);
  console.log('[OS-308] transcode 完成');
  return { dataUrl: mp3DataUrl };
}

// ---------- 消息 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return false;

  if (msg.type === 'SUNO_OFFSCREEN_PING') {
    sendResponse({ pong: true });
    return false;
  }

  if (msg.type !== 'SUNO_OFFSCREEN_TRANSCODE') return false;

  transcode(msg)
    .then((res) => sendResponse({ ok: true, ...res }))
    .catch((e) => {
      const detail = e instanceof Error ? (e.message + '\n' + e.stack)
        : (typeof e === 'object' ? JSON.stringify(e) : String(e));
      console.log('[OS-402] 转码失败:', detail);
      sendResponse({ ok: false, error: String(detail).slice(0, 500) });
    });
  return true;
});

console.log('[OS-999] offscreen.js 就绪');
