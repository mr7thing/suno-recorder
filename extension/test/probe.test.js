// ===================================================================
// page_probe.js 离线单测
// -------------------------------------------------------------------
// 对着 2026-12 改版后的真实结构造数据：
//   · 数据在 Next App Router 的 RSC flight 里（self.__next_f.push），
//     载荷是双重转义（\"key\":\"value\"）
//   · 长文本（歌词）是 $c7 这样的 chunk 引用，正文在 c7:T<hexLen>, 里
//   · audio_url 已是 /api/forbidden，真音频在 media_urls[0].url
//   · 封面来自 <img alt="Song Cover Image"> 的 uuid 文件名
//
// 运行：node extension/test/probe.test.js
// 想用真实页面 HTML 验：node extension/test/probe.test.js --html <保存的.html>
// ===================================================================

const fs = require('fs');
const vm = require('vm');
const path = require('path');

const probePath = path.join(__dirname, '..', 'page_probe.js');
const code = fs.readFileSync(probePath, 'utf8');

const SONG_ID = 'bf9d4186-86b2-4ea8-901d-b01aba8322e0';
const COVER = 'https://cdn2.suno.ai/c013236e-e8da-494c-83f4-57a0d36000b3.jpeg';
const AUDIO = `https://d2lwuy8qc234o3.cloudfront.net/1/clip/${SONG_ID}.m4a`;
const LYRICS = '[Chorus]\nHa! I caught myself looking back\nThe room goes quiet, and I stay';

// ---------- 造一段像真页面的 flight 载荷 ----------
function buildFlight() {
  const lyricChunkId = 'c7';
  const lyricEscaped = LYRICS.replace(/\n/g, '\\n');
  const chunkLen = LYRICS.length; // 和真实页面一致：T<hex> 记的是解码后的字符数

  const song = {
    id: SONG_ID,
    title: 'There I Am',
    status: 'complete',
    created_at: '2026-11-10T06:05:32.454Z',
    major_model_version: 'v6-mini',
    model_name: 'chirp-goose',
    image_url: COVER,
    image_large_url: COVER,
    display_name: 'Uncle7',
    handle: 'uncle7',
    audio_url: 'https://studio-api.prod.suno.com/api/forbidden',
    media_urls: [{ url: AUDIO, content_type: 'm4a-opus', delivery: 'progressive', encoding: '1.0.0' }],
    metadata: {
      tags: 'rap, deep house, drum and bass breaks',
      prompt: '$c7',
    },
  };

  const json = JSON.stringify({ data: song });
  // 真实页面里整段 flight 文本被塞进 push([1,"…"])，引号统一转义一次
  const flightRaw = `3:["$","div",null,{"data":${json}}]\n\n${lyricChunkId}:T${chunkLen.toString(16)},${lyricEscaped}\n`;
  const scriptText = `self.__next_f.push([1,"${flightRaw.replace(/"/g, '\\"')}"])`;

  return { scriptText, chunkLen };
}

const { scriptText, chunkLen } = buildFlight();

// ---------- 假 DOM ----------
const mkScript = (text) => ({ textContent: text });

const scriptNodes = [
  // PWA 弹窗那段"第一个 title/id"就是坑：正则首个命中会抓错
  mkScript('self.__next_f.push([1,"{\\"title\\":\\"Get the full app experience\\",\\"id\\":\\"pwa-install-suppression\\"}"])'),
  mkScript(scriptText),
];

const coverImg = {
  tagName: 'IMG',
  src: '',
  currentSrc: '',
  getAttribute(k) {
    if (k === 'src' || k === 'data-src') return COVER;
    if (k === 'alt') return 'Song Cover Image';
    return null;
  },
};

const h1 = { tagName: 'H1', textContent: 'There I Am', children: [] };

function makeSandbox({ scripts, imgs }) {
  const snapshots = [];
  const timers = [];

  const documentStub = {
    readyState: 'complete',
    title: 'There I Am | Suno',
    hidden: false,
    documentElement: {},
    body: {},
    addEventListener() {},
    querySelector(sel) { return sel === 'h1' ? h1 : null; },
    querySelectorAll(sel) {
      if (/^script:not\(\[src\]\)$/.test(sel)) return scripts;
      if (/ld\+json/.test(sel)) return [];
      if (/Song Cover Image/.test(sel)) return imgs;
      return [];
    },
  };

  let fetchImpl;
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    location: { pathname: `/song/${SONG_ID}`, href: `https://suno.com/song/${SONG_ID}` },
    document: documentStub,
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    setInterval: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
    MutationObserver: class { observe() {} disconnect() {} },
    performance: { getEntriesByType: () => [] },
    WeakSet,
    XMLHttpRequest: class { open() {} send() {} addEventListener() {} },
    get fetch() { return fetchImpl; },
    set fetch(v) { fetchImpl = v; },
    JSON, Math, Date, String, Number, Array, Object, Map, RegExp, Buffer,
    isFinite, isNaN, parseInt,
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.postMessage = (payload) => {
    if (payload && payload.__sunoRecorder && payload.type === 'snapshot') snapshots.push(payload.data);
  };
  sandbox.window.addEventListener = () => {};

  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, { filename: 'page_probe.js' });
  return { snapshots, sandbox };
}

function runChecks(title, checks) {
  console.log('\n' + title);
  let bad = 0;
  for (const [name, ok] of checks) {
    console.log((ok ? '  ok    ' : '  FAIL  ') + name);
    if (!ok) bad++;
  }
  return bad;
}

// ---------- 场景 1：RSC 主链 ----------
const rsc = makeSandbox({ scripts: scriptNodes, imgs: [coverImg] });
const s = rsc.snapshots[rsc.snapshots.length - 1];

if (!s) {
  console.log('没有产生快照');
  process.exit(1);
}

let bad = 0;
bad += runChecks('RSC 主链', [
  ['来源判定为 rsc', s.source === 'rsc'],
  ['歌曲 id 属于本页', s.id === SONG_ID],
  ['标题没被 PWA 弹窗带偏', s.title === 'There I Am'],
  ['作者取 display_name', s.artist === 'Uncle7'],
  ['日期归一化（ISO → 2026-11-10）', s.createdAt === '2026-11-10'],
  ['模型归一化 v6-mini → V6-MINI', s.modelVersion === 'V6-MINI'],
  ['封面取 DOM 的 uuid 图', /c013236e-e8da-494c-83f4-57a0d36000b3/.test(s.coverUrl)],
  ['audio_url 是 /api/forbidden 时改用 media_urls', s.audioUrl === AUDIO],
  ['歌词解掉 chunk 引用', /\[Chorus\]/.test(s.lyrics || '')],
  ['歌词长度对得上', (s.lyrics || '').length === chunkLen],
  ['歌词里的 \\n 已还原成真换行', /\[Chorus\]\nHa!/.test(s.lyrics || '')],
]);

// ---------- 场景 2：没有 RSC（旧页面/离线），退回 DOM ----------
const domOnly = makeSandbox({
  scripts: [mkScript('window.whatever = 1; // 没有任何 flight 数据')],
  imgs: [coverImg],
});
const d = domOnly.snapshots[domOnly.snapshots.length - 1] || {};
bad += runChecks('无 RSC 时的 DOM 兜底', [
  ['标题退回 h1', d.title === 'There I Am'],
  ['封面仍能拿到', /c013236e/.test(d.coverUrl || '')],
  ['来源标成 dom', d.source === 'dom'],
]);

process.exit(bad ? 1 : 0);
