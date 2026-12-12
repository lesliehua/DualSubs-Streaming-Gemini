# ✨ DualSubs: Streaming (Netflix + Apple TV · Gemini AI Edition)

专为 **Shadowrocket（小火箭）** 打造的零依赖 Gemini AI 双语字幕全生态模块，一套代码同时覆盖：
- **Apple TV 原生 App**（iPhone / iPad / Apple TV tvOS）：对**所有无官方中文字幕的电影与剧集（含未来新上线）**实时注入 AI 中文字幕轨；已有官方中文字幕（`zh` / `cmn-Hans` / `cmn-Hant`）的影片严格跳过、零 API 消耗。
- **Netflix 原生 App + 网页版**（iPhone / iPad / Apple TV tvOS 原生 App + Safari / Chrome 网页版）：延续已验证的 `SegmentIndex` + `http-request` 等字节 `HTTP 206` 与网页整集 TTML 单波次并发翻译。

---

## 核心架构亮点

### 1. Apple TV 通用动态实时翻译（不依赖静态片单）
- **公网真实 DNS 桥接绕过 SSL Pinning**：拦截 `uts-api.itunes.apple.com` 将受证书固定的 `play(-edge).itunes.apple.com` / `hls.itunes.apple.com` 清单地址动态桥接至真实可解析、无 Pinning 的 `hls-amt.itunes.apple.com`，**直连、代理、OpenWRT 软路由分流全兼容**，彻底规避虚构别名域名 `NXDOMAIN` 问题。
- **仅解密 2 个 Apple 域名，4K 杜比视界零损耗**：所有字幕轨通过 `hls-amt.itunes.apple.com/__ds_(master|sub|vtt)/` 代拉并合成 `HTTP 200`（自动剥离 `#EXT-X-BYTERANGE`，完整保留 `X-TIMESTAMP-MAP` / `STYLE` / `<c.italic>`），**完全不 MITM `vod-*.tv.apple.com` 视频流**。
- **严格跳过官方中文 + 智能供体选择**：
  - 检测到非强制官方中文轨（`zh*` / `cmn-Hans` / `cmn-Hant` / `yue*`）→ **直接放行不注入 AI 轨（\$0）**；
  - 无官方中文且有英文 WebVTT 轨（如 `Passengers` 及绝大多数剧集）→ 菜单注入 **`中英双语 (AI)`**，默认**上英下中**；
  - 无官方中文且无英文 WebVTT 轨（美区很多经典片如 `Titanic`、`The Nice Guys`、`The Last Samurai`、`Contact` 仅提供西语 `es-419` WebVTT）→ 自动借西语轨由 Gemini 转译，注入 **`简体中文 (AI)`** 并自动纯中文展示。
- **550 KB 稳定文件名环形缓存（省 67%~75% 费用）**：自动按去 Token、跨 `ap/fa/ak` CDN 线路的稳定文件名缓存译文，拦截 AVPlayer 切码率 / 切线路 / 拖进度条引发的 2~4 次重复请求，命中后 `<2ms` 返回且 **\$0 费用**。

### 2. Netflix 原生 App + 网页版全端加固
- **500 条 `SegmentIndex` 捕获（兼容 `HTTP 200` 与 `HTTP 206` 头部请求）**：避免长剧或历史剧被挤出缓存导致漏翻。
- **双保险防复读原文**：System Prompt 明确禁止回吐原文 + `stripEchoedSourcePrefix` 确定性清洗，杜绝双英文显示及行尾多余 `|`。
- **极简 `编号|译文` Gemini 协议 + 免费兜底**：默认 `gemini-3.5-flash-lite`，`BLOCK_NONE` 全开，单波次 16~20 路并发，整部 2,000+ 条字幕 3~5 秒翻完，漏条自动由免费 Google/Bing 补齐。
- **本机防丢 Key 缓存 & 无缝继承**：自动持久化到 `@DualSubs.Streaming.Gemini.SavedApiKey`，且自动读取旧版 `@DualSubs.Netflix.Gemini.SavedApiKey`，更新模块永不丢 Key。

---

## Shadowrocket 永久模块订阅地址

> ⚠️ **互斥提示**：同一台设备上只启用**一个**字幕模块，启用前请关闭旧版 `DualSubs.Netflix.Gemini`、`DualSubs-Netflix-iOS` 及其他 Apple TV 字幕模块（如 `rexchen1803`），避免重复拦截。

### 🏆 合体主力版（推荐：Netflix 全端 + Apple TV 原生 App）
```text
https://raw.githubusercontent.com/lesliehua/DualSubs-Streaming-Gemini/main/dist/DualSubs.Streaming.Gemini.srmodule
```

### 独立模块（按需单选）
- **仅 Apple TV 原生 App**：
  ```text
  https://raw.githubusercontent.com/lesliehua/DualSubs-Streaming-Gemini/main/dist/DualSubs.AppleTV.Gemini.srmodule
  ```
- **仅 Netflix（App + 网页）**：
  ```text
  https://raw.githubusercontent.com/lesliehua/DualSubs-Streaming-Gemini/main/dist/DualSubs.Netflix.Gemini.srmodule
  ```

---

## 安装与使用指南

1. 确认 Shadowrocket 已开启 **HTTPS 解密（MITM）** 并信任 CA 根证书。
2. 在「配置 → 模块 → 新建模块」填入上方永久订阅链接（推荐合体主力版）。
3. 点击模块 → 编辑 `#!arguments` 参数，将 `YOUR_GEMINI_API_KEY` 替换为你的 Google AI Studio API Key（紧挨冒号无空格；如本机曾使用过旧版 `DualSubs-Netflix-iOS-Gemini` 会自动继承已缓存 Key）。
4. 保存后**开关一次 Shadowrocket VPN 连接**，划掉重开 Apple TV / Netflix App 即可生效。
5. **省钱小技巧（Netflix）**：在 Netflix 任意有官方中字的剧集里选一次「中文（简体）」作为默认字幕偏好——有官中的剧会自动走官中跳过翻译（\$0），无官中的剧会自动回退英文并触发 AI 上英下中。

### 可配置参数说明

| 参数名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `apiKey` | `YOUR_GEMINI_API_KEY` | **必填**，Google AI Studio API Key（仅存本机，首次生效后自动防丢缓存；填 `CLEAR` 可清空） |
| `model` | `gemini-3.5-flash-lite` | Gemini / Gemma 模型 ID（可改 `gemini-3.8-flash` / `gemini-4-hydrogen` 等） |
| `targetLang` | `ZH` | `ZH`（简体中文）/ `ZH-HANT`（繁体中文） |
| `position` | `Forward` | `Forward`（上英下中）/ `Reverse`（上中下英） |
| `showOnly` | `false` | `false` 双语对照；`true` 仅中文（无英字借他语转译时自动纯中文） |
| `thinkingLevel` | `minimal` | `minimal`（最快）/ `low` / `off` |
| `style` | `natural` | `natural`（地道影视字幕口语）/ `literal`（贴近原意） |
| `fallback` | `true` | AI 异常或漏译个别条时是否用免费机翻自动补齐 |

---

## 本地开发、构建与测试

```bash
# 零外部依赖（Node.js >= 18），构建全部发布产物与局域网联调产物
npm run build

# 运行 12 项自动化单元测试（含真实 Passengers/Contact/Titanic 样本与 VM 语法校验）
npm test

# 启动局域网联调与遥测服务（默认端口 8789）
npm run dev
```

---

## License

Apache-2.0
