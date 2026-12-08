// ===================================================================
// id3.js 离线单测
// -------------------------------------------------------------------
// 验证：注入 USLT 后标题/封面帧仍在，歌词能正确读回，标签长度自洽。
//
// 运行：node extension/test/id3.test.js
// ===================================================================

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const code = fs.readFileSync(path.join(__dirname, '..', 'id3.js'), 'utf8');
const sandbox = { console, Uint8Array, Array, String, Math, RegExp, Object };
sandbox.self = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'id3.js' });
const { injectLyrics, parseTag } = sandbox.SunoID3;

// ---------- 造一个带 TIT2 + APIC 的 mp3（v2.3） ----------
function frame(id, body) {
  const len = body.length;
  return [
    ...Buffer.from(id, 'ascii'),
    (len >>> 24) & 0xff, (len >>> 16) & 0xff, (len >>> 8) & 0xff, len & 0xff,
    0, 0,
    ...body,
  ];
}
function synchsafe(n) {
  return [(n >>> 21) & 0x7f, (n >>> 14) & 0x7f, (n >>> 7) & 0x7f, n & 0x7f];
}

const tit2 = frame('TIT2', [0x03, ...Buffer.from('There I Am', 'utf8')]);
const apicBody = [0x00, ...Buffer.from('image/jpeg\0', 'latin1'), 0x03, 0, ...Buffer.alloc(64, 0xab)];
const apic = frame('APIC', apicBody);
const audio = Buffer.from([0xff, 0xfb, 0x90, 0x00, ...Buffer.alloc(1200, 0x55)]);
const tagBody = Buffer.from([...tit2, ...apic]);
const header = Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, ...synchsafe(tagBody.length)]);
const mp3 = Buffer.from([...header, ...tagBody, ...audio]);

const lyrics = '[Chorus]\nHa! I caught myself looking back\n谁把我的心事说给别人听';

const out = Buffer.from(injectLyrics(new Uint8Array(mp3), lyrics));

const checks = [];
const tag = parseTag(new Uint8Array(out));
const ids = (tag ? tag.frames.map((f) => f.id) : []);

checks.push(['标签仍可解析', !!tag]);
checks.push(['标题帧保留', ids.includes('TIT2')]);
checks.push(['封面帧保留', ids.includes('APIC')]);
checks.push(['新增 USLT', ids.includes('USLT')]);

const uslt = tag && tag.frames.find((f) => f.id === 'USLT');
let gotText = '';
if (uslt) {
  const body = uslt.body;
  const enc = body[0];
  const lang = String.fromCharCode(body[1], body[2], body[3]);
  let off = 4;
  // 空描述：BOM + 0x0000
  off += 2;
  while (off + 1 < body.length && !(body[off] === 0 && body[off + 1] === 0)) off += 2;
  off += 2;
  if (body[off] === 0xff && body[off + 1] === 0xfe) off += 2;
  for (let i = off; i + 1 < body.length; i += 2) gotText += String.fromCharCode(body[i] | (body[i + 1] << 8));
  checks.push(['USLT 编码为 UTF-16', enc === 1]);
  checks.push(['USLT 语言 eng', lang === 'eng']);
}
checks.push(['歌词文本完整', gotText === lyrics]);
checks.push(['音频数据未被破坏', Buffer.from(out.subarray(out.length - audio.length)).equals(audio)]);
checks.push(['标签长度自洽', tag && tag.tagEnd === out.length - audio.length]);

let bad = 0;
for (const [name, ok] of checks) {
  console.log((ok ? '  ok    ' : '  FAIL  ') + name);
  if (!ok) bad++;
}
if (bad) {
  console.log('\n读回的歌词：', JSON.stringify(gotText.slice(0, 120)));
  console.log('帧：', ids.join(' '));
}
console.log(bad ? '\n有 ' + bad + ' 项失败' : '\n全部通过');
process.exit(bad ? 1 : 0);
