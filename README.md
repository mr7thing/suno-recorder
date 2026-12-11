# Suno Recorder

Chrome 扩展：在 Suno 歌曲页面一键把歌**存成 MP3**——自动播放录制、浏览器内转码，
自动嵌入封面、歌名、作者、创作日期、模型版本和歌词。

保存之前，歌名可以在面板里改（探针抓错了就手改，改完再保存）。

---

## 重要声明（使用前必读）

1. **仅适用于 Suno 歌曲分享页面**
   只在 `https://suno.com/song/...` 页面工作。工作台、列表页、第三方站点都不支持。

2. **只有一条路：边播边录**
   点"播放+录制"后，扩展会替你点页面 Play、等 `audio.src` 变成 `blob:`（真实歌曲永远是
   blob URL，页面里那个 96ms 静音占位是 cdn 直链，不算），然后 `captureStream` 截解码后的
   数字流，播完自动停。

   **不做源文件直取**。Suno 的 CDN 吐的是私有封装，直取解不开，所以这个能力已经从代码里移除，
   不会再出现"点了录制却跑去下载"的情况。

3. **仅支持 Chromium 内核**
   依赖 Manifest V3、offscreen document、`world: "MAIN"` 内容脚本等特性，
   需要 Chrome / Edge 111 以上（推荐 120+）。Firefox / Safari 不在支持范围。

4. **仅用于个人创作的后处理**
   方便把自己生成的音乐存成带元数据的 MP3，用于归档、剪辑、混音。
   请遵守 Suno 服务条款与内容版权，勿用于侵权用途。

---

## 功能特性

- **悬浮球**：右下角一个球，按住可拖到任意位置（位置记住），点一下展开面板，面板可随时收起
- **一键录制**：点"播放+录制"，自动点页面 Play、等 `blob:` 源出现、从第一帧录起，播完自动停
- **保存前改歌名**：面板里的歌名是可编辑输入框，探针抓错了直接改，点保存才写文件
- **自选封面**：面板里"选图当封面"可以换成自己的图，自动按 Suno 规格**中心裁方压到 1536×1536**（JPEG q0.85，体积更省）再嵌进 MP3；"用原图"切回页面封面
- **封面自动抓取**：默认取页面封面图（`img[alt="Song Cover Image"]`，`cdn2.suno.ai`），嵌进 MP3 的 ID3 封面帧（APIC）
- **歌词尽量不丢**：探针有歌词就直接用；没有就尝试点开页面 Lyrics 面板和末尾的 `More`，再从正文刮兜底，写进 ID3 的 USLT 帧
- **面板显示歌词**：面板中间有一栏歌词预览（字数/行数），旁边「刷新抓取」按钮可以在录制中或保存前重新抓一次；还停在折叠态会标黄提示
- **折叠要手动展开**：页面歌词默认只显示开头几行。自动点 `More` 不一定生效（React 合成事件 / 页面改版都可能挡掉），所以歌词区常驻一行说明——**先自己在页面上点「More」展开全部歌词，再点「刷新抓取」**；折叠没解开时这行会标黄
- **歌词可编辑**：那一栏就是输入框，抓错了直接改（标黄显示「已手改」，保存用你改的这份）；点「还原」丢掉手改重新抓，点「刷新抓取」会被页面内容覆盖（有手改时会先问一句）
- **三条一键清理**：歌词框下面三个按钮，各自一条正则，点一下只做一件事——
  「去( )」删小括号注释（`(whispered)`、`（轻声）`，全半角混排、嵌套都认）；
  「去[ ]」删方括号内容（`[Verse 1: Choir]`、`【主歌】`，段落标记会一起没）；
  「去空行」删掉所有空行。
  整行只剩注释的连带那行一起删，顺手清掉残留空格；提示会告诉你去掉了几处，结果算手改，保存用这份
- **歌词格式清理**：RSC 里换行常被转义成字面量 `\n`，统一还原成真换行，顺手压掉连续空行和行尾空格，写进 USLT 的就是正常排版
- **歌词抓取只认歌词块**：按 `p.type-medium.break-words.whitespace-pre-wrap.text-foreground-secondary` 取，「关于这首歌」的创作描述用的是同一个 class，靠"有 `[Verse]` 标记或多行成段"的判定把它挡掉——抓错宁可空着也不写描述
- **元数据探针（抗改版）**：
  主证据链是解析页面内联的 RSC flight 数据（不再猜 DOM 选择器），
  配合网络嗅探 / JSON-LD / DOM + Resource Timing 兜底
- **浏览器内转码**：ffmpeg.wasm 跑在扩展 offscreen 页面，webm → MP3 320kbps，零安装零依赖
- **ID3 自动嵌入**：

  | 字段 | 来源 | ID3 帧 |
  |------|------|--------|
  | 歌名 | RSC 的 `title` / 手改 | TIT2 |
  | 作者 | RSC 的 `display_name` | TPE1 |
  | 专辑 | 固定 "Suno" | TALB |
  | 创作日期 | RSC 的 `created_at` | TDRC |
  | 模型版本 | `major_model_version`（v6-mini → V6-MINI） | TXXX:Suno-Version |
  | 歌词 | RSC 里的 chunk 引用（`$c7`）解出来的正文 / 面板里抓到的正文（折叠时需手动点 More 再刷新） | USLT |
  | 风格标签 | `metadata.tags` | comment |
  | 封面 | 页面封面图（原尺寸，不动），或你自选的图（裁成 1536×1536） | APIC |

- **文件名自动命名**：用（可能被你改过的）歌名，落到 `下载/suno-recorder/歌名.mp3`
- **三层兜底**：WASM 转码 → 本地 Native Host（可选）→ 原始文件

## 安装

1. 打开 `chrome://extensions`（或 `edge://extensions`）
2. 右上角开启 **开发者模式**
3. **加载已解压的扩展程序** → 选择本仓库的 `extension/` 目录
4. 改过代码后，在这个页面点扩展卡片上的 **重新加载**，并刷新 Suno 页面

## 使用

1. 打开 Suno 歌曲分享页面（`https://suno.com/song/xxxx`）
2. 右下角出现悬浮球，长按可拖走
3. 点球展开面板：能看到封面、歌名输入框、作者 · 日期 · 版本
4. （可选）点 **选图当封面** 换封面 → 自动裁成 1536×1536；点 **用原图** 还原
5. 点 **播放+录制** → 它会自己点页面 Play、等 `blob:` 源、开始录（面板显示计时）
6. 歌曲播完（或暂停 3 秒）自动停 → 进入 **确认** 状态，**这时可以改歌名**
7. 点 **保存 MP3** → 转码（首次要加载 32MB 的 ffmpeg.wasm，会慢一些）；
   这一步会先确认歌词（会自动尝试展开页面的歌词面板；展不开就在面板里点 More 后按「刷新抓取」），再写标签
8. 文件在 `下载/suno-recorder/歌名.mp3`

## 工作原理

```
[歌曲分享页面]
   │ page_probe.js（MAIN world，document_start）
   ├─ 解析内联 RSC flight 数据（self.__next_f.push）→ 结构化 JSON
   │     · "data":{...} 括号配平后 JSON.parse，不靠正则猜首个命中
   │     · 歌词是 $c7 引用，从 c7:T<hexLen>,<正文> 解出来
   │     · audio_url = /api/forbidden 时，改用 media_urls[0].url
   ├─ 网络嗅探 / JSON-LD / DOM（img[alt="Song Cover Image"]）/ Resource Timing 兜底
   └─ postMessage 广播快照 ──▶ content_iso.js（ISOLATED world）
                                    │ 填封面 / 歌名 / 作者 / 日期 / 版本
[点"播放+录制"]
     ├─ content script 自动点页面的 Play
     ├─ 等 audio.src 变成 blob:（静音占位是 cdn 直链，不认）
     ├─ audio.captureStream() 截解码后的数字音频流
     └─ MediaRecorder 实时录 → chunks
                │ 播完 / 暂停 3s / 手动停
                ▼
          【确认】改歌名 / 选封面 → 点保存
                │ ensureLyrics()：探针有就直用，没有试着展开歌词面板，最后硬刮
                │ webm + 封面 dataURL（自选图先裁成 1536×1536）
                ▼
     offscreen + ffmpeg.wasm：webm → libmp3lame 320k，封面 APIC，ID3 写入
                │ 转完再用 id3.js 补一条标准 USLT（歌词）
                │ blob URL + chrome.downloads 落盘
                ▼
     suno-recorder/歌名.mp3
```

## 故障排查

| 现象 | 处理 |
|------|------|
| 悬浮球没出现 | 确认是 `suno.com/song/...` 页面；点一下扩展图标重新注入 |
| 歌名/作者不对 | 面板里直接改歌名再保存；其它字段看控制台 `[CS-P] 探针:` 那行 |
| 提示"没等到音频" | 手动点页面 Play 再点悬浮球；看 `[CS-P]` 里 `trace` 有没有 `rsc` |
| 提示"captureStream 失败 / 无音频轨道" | 说明这个播放器的音频不是 `blob:` 源；把控制台 `[Suno Recorder]` 那几行发我 |
| 封面没嵌进去 | 看 `[CS-C4]`（background 取封面失败原因）；封面域名是 `cdn2.suno.ai` |
| 歌词没存进 MP3 | 保存前会打印 `[CS-L1..L4]`：`L1` 说明它在自动点歌词按钮；`L4` 表示页面确实没给歌词（有些歌本来就没公开歌词）。只抓到开头几行 = 页面还折叠着，手动点 `More` 后按「刷新抓取」 |
| 自选封面没生效 | 只吃图片文件（png/jpg/webp），其它格式会提示；裁切是中心方形，宽图两端会被切掉；页面原图不压缩，原样嵌入 |
| 转码失败 | 自动降级保存原始文件；看 `chrome://extensions` 里 Service Worker 的控制台 |
| 日志位置 | 页面控制台 `[CS-]` `[CS-P]` `[CS-C]`；SW `[BG-]`；offscreen `[OS-]` |

### 改版自检

Suno 再改版、识别又坏时，先跑离线单测（不联网、不开浏览器）：

```powershell
node extension/test/probe.test.js
```

它按 2026-12 的真实结构造数据：双重转义的 RSC 载荷、`c7:T<hexLen>` 歌词 chunk、
`/api/forbidden` 的假 `audio_url`、`media_urls` 里的 m4a，以及 PWA 弹窗那段会被
"正则首个命中"抓错的干扰数据。全绿说明解析没问题，问题在证据链之外。

## 可选：Native Host 兜底

WASM 路径已覆盖绝大多数场景。想要原生速度（快 5–10 倍）：

```powershell
cd native-host
.\install.ps1 -ExtensionId "你的32位扩展ID"
# 重启浏览器生效
```

## 许可与免责

- 本工具不破解、不规避任何技术保护措施，只取页面自己加载的公开资源做本地转码。
- 内容权利与责任由使用者承担，请遵守 Suno 服务条款。
- 仅支持 Chromium。因浏览器差异或页面改版导致的功能异常不属于工具缺陷。
