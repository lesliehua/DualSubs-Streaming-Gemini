#!name = {{NAME}}
#!desc = {{DESC}}
#!homepage = https://github.com/lesliehua/DualSubs-Streaming-Gemini
#!icon = https://github.com/DualSubs/Netflix/raw/main/src/assets/icon_rounded.png
#!category = 🍿️ DualSubs AI
#!date = {{DATE}}
#!version = {{VERSION}}
#!arguments = apiKey:YOUR_GEMINI_API_KEY,model:gemini-3.5-flash-lite,targetLang:ZH,position:Forward,showOnly:false,thinkingLevel:minimal,style:natural,fallback:true
#!arguments-desc = apiKey: Google AI Studio API Key（必填，仅存本机 Shadowrocket，自动防丢缓存）\nmodel: Gemini / Gemma 模型 ID（默认 gemini-3.5-flash-lite，可改 gemini-3.8-flash / gemini-4-hydrogen）\ntargetLang: 目标语言（ZH 简体中文 / ZH-HANT 繁体中文）\nposition: 双语排版（Forward 上英下中 / Reverse 上中下英）\nshowOnly: 是否仅显示中文（false 双语 / true 仅译文）\nthinkingLevel: 思考深度（minimal 最快 / low / off）\nstyle: 译文风格（natural 地道影视口语 / literal 贴近原意）\nfallback: AI 异常或缺失条时是否用免费机翻自动兜底（true / false）

[Script]
✨ DualSubs.Netflix.Request = type=http-request, pattern=^https?:\/\/(.+)\.oca\.nflxvideo\.net\/\?o=\d+&v=\d+&e=\d+&t=.+, timeout=45, script-path={{NETFLIX_REQUEST_URL}}, argument=apiKey={{{apiKey}}}&model={{{model}}}&targetLang={{{targetLang}}}&position={{{position}}}&showOnly={{{showOnly}}}&thinkingLevel={{{thinkingLevel}}}&style={{{style}}}&fallback={{{fallback}}}

✨ DualSubs.Netflix.Response = type=http-response, pattern=^https?:\/\/(.+)\.oca\.nflxvideo\.net\/\?o=\d+&v=\d+&e=\d+&t=.+, requires-body=1, max-size=2097152, timeout=45, script-path={{NETFLIX_RESPONSE_URL}}, argument=apiKey={{{apiKey}}}&model={{{model}}}&targetLang={{{targetLang}}}&position={{{position}}}&showOnly={{{showOnly}}}&thinkingLevel={{{thinkingLevel}}}&style={{{style}}}&fallback={{{fallback}}}

[MITM]
hostname = %APPEND% *.oca.nflxvideo.net
tcp-connection = true
