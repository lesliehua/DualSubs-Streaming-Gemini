#!name = 🧪 Apple TV Subtitle Probe v2 (hls-amt Bridge)
#!desc = 只读抓包探针 v2：改用公网可解析的 hls-amt.itunes.apple.com 桥接，解决 play-edge-cdn NXDOMAIN 问题
#!category = 🧪 DualSubs Probe
#!date = {{DATE}}

[Script]
# 1) 拦截 uts-api，仅将 play(-edge).itunes.apple.com 的 hlsUrl 桥接到 hls-amt.itunes.apple.com
🧪 AppleTV.Probe.UTS = type=http-response, pattern=^https:\/\/uts-api\.itunes\.apple\.com\/uts\/(?:v1|v2|v3)\/, requires-body=1, max-size=2097152, timeout=15, script-path=http://{{HOST_PORT}}/probe/probe-uts.js?v={{TS}}

# 2) 代拉 Master Playlist：只读上报所有字幕轨信息 + 把字幕清单 URI 桥接到探针
🧪 AppleTV.Probe.Master = type=http-request, pattern=^https:\/\/hls-amt\.itunes\.apple\.com\/__ds_probe_master\/playlist\.m3u8\?src=.+, requires-body=0, timeout=20, script-path=http://{{HOST_PORT}}/probe/probe-master.js?v={{TS}}

# 3) 代拉 Subtitle Media Playlist：只读上报分片时长、BYTERANGE、加密标记
🧪 AppleTV.Probe.Sub = type=http-request, pattern=^https:\/\/hls-amt\.itunes\.apple\.com\/__ds_probe_sub\/playlist\.m3u8\?src=.+, requires-body=0, timeout=20, script-path=http://{{HOST_PORT}}/probe/probe-sub.js?v={{TS}}

# 4) 只读观察 WebVTT 字幕文件头、状态码、X-TIMESTAMP-MAP 与条数
🧪 AppleTV.Probe.VTT = type=http-response, pattern=^https:\/\/vod-(?:ap|fa|ak)-(?:aoc|amt)\.tv\.apple\.com\/.*\.webvtt, requires-body=1, max-size=2097152, timeout=15, script-path=http://{{HOST_PORT}}/probe/probe-vtt.js?v={{TS}}

[MITM]
hostname = %APPEND% uts-api.itunes.apple.com, hls-amt.itunes.apple.com, hls.itunes.apple.com, vod-ap-aoc.tv.apple.com, vod-fa-aoc.tv.apple.com, vod-ak-aoc.tv.apple.com, vod-ap-amt.tv.apple.com, vod-fa-amt.tv.apple.com, vod-ak-amt.tv.apple.com
tcp-connection = true
