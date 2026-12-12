import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { loadSettings } from "../src/core/utils/settings.mjs";
import { isChineseLangTag } from "../src/core/utils/lang.mjs";
import { stripEchoedSourcePrefix } from "../src/core/translators/gemini.mjs";
import { parseVtt, stringifyVtt } from "../src/core/parsers/vtt.mjs";
import { parseTtml, stringifyTtml } from "../src/core/parsers/ttml.mjs";
import { utf8ByteLength } from "../src/core/utils/utf8.mjs";
import {
	rewriteUtsPayload,
	processAppleTvMasterPlaylist,
	processAppleTvSubPlaylist,
} from "../src/platforms/appletv/hls.mjs";
import { handleAppleTvBridgeRequest, translateAppleTvVtt } from "../src/platforms/appletv/bridge.request.js";
import { buildAppleTvVttCacheKey, readAppleTvVttCache, writeAppleTvVttCache } from "../src/platforms/appletv/vttcache.mjs";
import { processNetflixRequest } from "../src/platforms/netflix/request.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");

const silentLog = { debug() {}, info() {}, warn() {}, error() {} };

function mockGeminiHttp(translationsMap) {
	return async ({ url, body }) => {
		if (url.includes("generativelanguage.googleapis.com")) {
			const req = JSON.parse(body);
			const inputText = req.contents[0].parts[0].text;
			const outLines = inputText
				.split("\n")
				.filter(Boolean)
				.map(line => {
					const idx = line.slice(0, line.indexOf("|"));
					const src = line.slice(line.indexOf("|") + 1);
					const tr = translationsMap[src] || `[译]${src}`;
					return `${idx}|${tr}`;
				})
				.join("\n");
			return {
				status: 200,
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					candidates: [{ content: { parts: [{ text: outLines }] }, finishReason: "STOP" }],
					usageMetadata: { promptTokenCount: 80, candidatesTokenCount: 40, totalTokenCount: 120 },
				}),
			};
		}
		return { status: 404, headers: {}, body: "" };
	};
}

test("1. settings.mjs persists Streaming key AND migrates legacy Netflix key seamlessly", () => {
	const store = new Map();
	store.set("@DualSubs.Netflix.Gemini.SavedApiKey", "AIzaLegacyNetflixKey123");

	const migrated = loadSettings({
		storeReader: () => null,
		rawStoreReader: k => store.get(k) || null,
		rawStoreWriter: (v, k) => store.set(k, v),
		rawArgument: "apiKey=YOUR_GEMINI_API_KEY&model=gemini-3.5-flash-lite",
	});
	assert.equal(migrated.GeminiApiKey, "AIzaLegacyNetflixKey123");

	const updated = loadSettings({
		storeReader: () => null,
		rawStoreReader: k => store.get(k) || null,
		rawStoreWriter: (v, k) => store.set(k, v),
		rawArgument: "apiKey=AIzaNewStreamingKey999",
	});
	assert.equal(updated.GeminiApiKey, "AIzaNewStreamingKey999");
	assert.equal(store.get("@DualSubs.Streaming.Gemini.SavedApiKey"), "AIzaNewStreamingKey999");
});

test("2. Apple TV UTS rewriter rewrites play/play-edge hlsUrl to hls-amt bridge cleanly", () => {
	const sample = JSON.stringify({
		data: {
			items: [
				{ hlsUrl: "https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8?a=6828244914&id=1541550672" },
				{ hlsUrl: "https://play.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8?a=123&id=456" },
				{ otherUrl: "https://play-edge.itunes.apple.com/WebObjects/ignore.m3u8" },
			],
		},
	});
	const res = rewriteUtsPayload(sample);
	assert.equal(res.modified, true);
	assert.equal(res.rewrittenCount, 2);
	const out = JSON.parse(res.body);
	assert.match(out.data.items[0].hlsUrl, /^https:\/\/hls-amt\.itunes\.apple\.com\/__ds_master\/playlist\.m3u8\?src=/);
	assert.match(out.data.items[1].hlsUrl, /^https:\/\/hls-amt\.itunes\.apple\.com\/__ds_master\/playlist\.m3u8\?src=/);
	assert.equal(out.data.items[2].otherUrl, "https://play-edge.itunes.apple.com/WebObjects/ignore.m3u8");
});

test("3. Apple TV Master strictly skips titles that already have official cmn-Hans / zh-Hans Chinese", () => {
	assert.equal(isChineseLangTag("cmn-Hans"), true);
	assert.equal(isChineseLangTag("zh-Hant"), true);
	assert.equal(isChineseLangTag("en"), false);

	const masterWithCmn = [
		"#EXTM3U",
		'#EXT-X-SESSION-DATA:DATA-ID="com.apple.hls.title",VALUE="Stick"',
		'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub_ap",LANGUAGE="en",NAME="English",AUTOSELECT=YES,FORCED=NO,PATHWAY-ID="ap",URI="sub_en.m3u8"',
		'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub_ap",LANGUAGE="cmn-Hans",NAME="中文（简体）",AUTOSELECT=YES,FORCED=NO,PATHWAY-ID="ap",URI="sub_zh.m3u8"',
		'#EXT-X-STREAM-INF:BANDWIDTH=8000000,SUBTITLES="sub_ap",PATHWAY-ID="ap"',
		"video/stream.m3u8",
	].join("\n");

	const res = processAppleTvMasterPlaylist(
		masterWithCmn,
		"https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8?a=1",
		{ Languages: ["AUTO", "ZH"], ShowOnly: false },
	);
	assert.equal(res.ok, true);
	assert.equal(res.injected, false);
	assert.equal(res.reason, "has-official-chinese");
	assert.ok(res.body.includes("https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/video/stream.m3u8"));
});

test("4. Apple TV Master injects 中英双语 (AI) for all 3 pathways on Passengers (no official Chinese)", () => {
	const passengersMaster = [
		"#EXTM3U",
		'#EXT-X-SESSION-DATA:DATA-ID="com.apple.hls.title",VALUE="Passengers"',
		'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subtitles_vod-ap-aoc.tv.apple.com",LANGUAGE="en",NAME="English",AUTOSELECT=YES,FORCED=NO,PATHWAY-ID="ap",URI="stream/playlist.m3u8?p=ap"',
		'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subtitles_vod-fa-aoc.tv.apple.com",LANGUAGE="en",NAME="English",AUTOSELECT=YES,FORCED=NO,PATHWAY-ID="fa",URI="stream/playlist.m3u8?p=fa"',
		'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subtitles_vod-ak-aoc.tv.apple.com",LANGUAGE="en",NAME="English",AUTOSELECT=YES,FORCED=NO,PATHWAY-ID="ak",URI="stream/playlist.m3u8?p=ak"',
		'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subtitles_vod-ap-aoc.tv.apple.com",LANGUAGE="es-419",NAME="Español",AUTOSELECT=YES,FORCED=NO,PATHWAY-ID="ap",URI="stream/playlist.m3u8?p=ap_es"',
		'#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay-key-id"',
		"video/main.m3u8",
	].join("\n");

	const res = processAppleTvMasterPlaylist(
		passengersMaster,
		"https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8?a=6828244914",
		{ Languages: ["AUTO", "ZH"], ShowOnly: false },
	);
	assert.equal(res.injected, true);
	assert.equal(res.injectedCount, 3);
	assert.equal(res.donorLang, "en");
	assert.equal(res.trackName, "中英双语 (AI)");
	assert.ok(res.body.includes('NAME="中英双语 (AI)"'));
	assert.ok(res.body.includes('LANGUAGE="zh-Hans"'));
	assert.ok(res.body.includes('URI="skd://fairplay-key-id"'));
	assert.ok(res.body.includes("https://hls-amt.itunes.apple.com/__ds_sub/playlist.m3u8?src="));
});

test("5. Apple TV Master falls back to es-419 donor on Contact (no Chinese, no English)", () => {
	const contactMaster = [
		"#EXTM3U",
		'#EXT-X-SESSION-DATA:DATA-ID="com.apple.hls.title",VALUE="Contact"',
		'#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="sub_ap",LANGUAGE="es-419",NAME="Español (Latinoamérica)",AUTOSELECT=YES,FORCED=NO,PATHWAY-ID="ap",URI="stream/es.m3u8"',
		"video/main.m3u8",
	].join("\n");

	const res = processAppleTvMasterPlaylist(
		contactMaster,
		"https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8?a=6825998148",
		{ Languages: ["AUTO", "ZH"], ShowOnly: false },
	);
	assert.equal(res.injected, true);
	assert.equal(res.donorLang, "es-419");
	assert.equal(res.trackName, "简体中文 (AI)");
});

test("6. Apple TV Subtitle Playlist handles Passengers (empty pre-roll + BYTERANGE) & multi-slice BYTERANGE", () => {
	const passengersSub = [
		"#EXTM3U",
		"#EXT-X-TARGETDURATION:6970",
		"#EXTINF:8.126,",
		"https://vod-ap-aoc.tv.apple.com/itunes-assets/HLSVideo211/empty-8126.webvtt?tok=1",
		"#EXT-X-DISCONTINUITY",
		"#EXTINF:6969.516,",
		"#EXT-X-BYTERANGE:145606@0",
		"https://vod-ap-aoc.tv.apple.com/itunes-assets/HLSAppleVideo211/P1541550672_A6828244914_en_subtitles_V2-.webvtt?tok=2",
		"#EXT-X-ENDLIST",
	].join("\n");

	const res = processAppleTvSubPlaylist(
		passengersSub,
		"https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/stream/playlist.m3u8",
		"en",
	);
	assert.equal(res.bridgedCount, 1);
	assert.ok(!res.body.includes("#EXT-X-BYTERANGE:"));
	assert.ok(res.body.includes("https://vod-ap-aoc.tv.apple.com/itunes-assets/HLSVideo211/empty-8126.webvtt?tok=1"));
	assert.ok(res.body.includes("https://hls-amt.itunes.apple.com/__ds_vtt/seg.webvtt?src="));

	// Multi-slice ByteRange sharing one URL forwards &br=len@offset while stripping #EXT-X-BYTERANGE
	const multiSlice = [
		"#EXTM3U",
		"#EXTINF:60.0,",
		"#EXT-X-BYTERANGE:1000@0",
		"https://vod-ap-aoc.tv.apple.com/sub.webvtt",
		"#EXTINF:60.0,",
		"#EXT-X-BYTERANGE:1200@1000",
		"https://vod-ap-aoc.tv.apple.com/sub.webvtt",
		"#EXT-X-ENDLIST",
	].join("\n");
	const resMulti = processAppleTvSubPlaylist(multiSlice, "https://vod-ap-aoc.tv.apple.com/sub.m3u8", "en");
	assert.equal(resMulti.bridgedCount, 2);
	assert.ok(!resMulti.body.includes("#EXT-X-BYTERANGE:"));
	assert.ok(resMulti.body.includes("&br=1000%400"));
	assert.ok(resMulti.body.includes("&br=1200%401000"));
});

test("7. Apple TV WebVTT preserves X-TIMESTAMP-MAP, STYLE, <c.italic> and renders 上英下中", async () => {
	const realPassengersSample = [
		"WEBVTT",
		"X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000",
		"",
		"STYLE",
		"::cue(.italic) { font-style:italic }",
		"",
		"1",
		"00:04:24.806 --> 00:04:26.600 align:middle line:85%,start position:50%,middle",
		"<c.italic>Good morning, James.</c>",
		"",
		"2",
		"00:04:26.683 --> 00:04:27.893 align:middle line:85%,start position:50%,middle",
		"<c.italic>How do you feel?</c>",
		"",
	].join("\n");

	const settings = loadSettings({ rawArgument: "apiKey=AIzaTest&position=Forward&showOnly=false" });
	const res = await translateAppleTvVtt({
		vttBody: realPassengersSample,
		donorLang: "en",
		settings,
		httpRequest: mockGeminiHttp({
			"Good morning, James.": "早上好，詹姆斯。",
			"How do you feel?": "你感觉怎么样？",
		}),
		log: silentLog,
	});

	assert.equal(res.modified, true);
	assert.equal(res.translatedCount, 2);
	assert.ok(res.body.includes("X-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000"));
	assert.ok(res.body.includes("::cue(.italic) { font-style:italic }"));
	assert.ok(res.body.includes("<c.italic>Good morning, James.</c>\n早上好，詹姆斯。"));

	// Non-English donor (e.g. Contact es-419) renders pure Chinese automatically
	const resEs = await translateAppleTvVtt({
		vttBody: realPassengersSample,
		donorLang: "es-419",
		settings,
		httpRequest: mockGeminiHttp({
			"Good morning, James.": "早上好，詹姆斯。",
			"How do you feel?": "你感觉怎么样？",
		}),
		log: silentLog,
	});
	assert.equal(resEs.effectiveShowOnly, true);
	assert.ok(!resEs.body.includes("Good morning, James."));
	assert.ok(resEs.body.includes("早上好，詹姆斯。"));
});

test("8. End-to-end Apple TV Bridge router blocks non-Apple SSRF and caches translated VTT", async () => {
	const settings = loadSettings({ rawArgument: "apiKey=AIzaTest" });
	const bad = await handleAppleTvBridgeRequest({
		request: { url: "https://hls-amt.itunes.apple.com/__ds_vtt/seg.webvtt?src=https%3A%2F%2Fevil.example.com%2Fx.vtt", headers: {} },
		settings,
		log: silentLog,
	});
	assert.equal(bad.status, 400);

	const vttUrl = "https://vod-ap-aoc.tv.apple.com/itunes-assets/test.webvtt";
	const ok = await handleAppleTvBridgeRequest({
		request: {
			url: `https://hls-amt.itunes.apple.com/__ds_vtt/seg.webvtt?src=${encodeURIComponent(vttUrl)}&dl=en`,
			headers: { "User-Agent": "AppleCoreMedia/1.0" },
		},
		settings,
		httpRequest: async opts => {
			if (opts.url === vttUrl) {
				return {
					status: 200,
					headers: { "Content-Type": "text/vtt" },
					body: "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n1\n00:01.000 --> 00:03.000\nHello world\n\n",
				};
			}
			return mockGeminiHttp({ "Hello world": "你好世界" })(opts);
		},
		log: silentLog,
	});
	assert.equal(ok.status, 200);
	assert.equal(ok.headers["Cache-Control"], "private, max-age=3600");
	assert.ok(ok.body.includes("Hello world\n你好世界"));
});

test("9. Netflix App HTTP 206 exact-byte-packing & Web TTML regression tests pass", async () => {
	const vttSeg = [
		"1",
		"00:00:01.000 --> 00:00:03.000 position:50.00%,middle align:middle size:80.00% line:84.67%",
		"<c.bg_transparent>Don't look back.</c.bg_transparent>",
		"",
		"2",
		"00:00:04.000 --> 00:00:06.000 position:50.00%,middle align:middle size:80.00% line:84.67%",
		"<c.bg_transparent>We have to move now.</c.bg_transparent>",
		"",
		"",
	].join("\n");
	const origBytes = utf8ByteLength(vttSeg);
	const knownRanges = new Map([["1000-" + (1000 + origBytes - 1), { start: 1000, end: 1000 + origBytes - 1 }]]);
	const settings = loadSettings({ rawArgument: "apiKey=AIzaTest" });

	const nfRes = await processNetflixRequest({
		request: {
			method: "GET",
			url: "https://ipv4-c001.oca.nflxvideo.net/?o=1&v=1&e=1&t=abc",
			headers: { "User-Agent": "AppleCoreMedia/1.0", Range: `bytes=1000-${1000 + origBytes - 1}` },
		},
		settings,
		knownRanges,
		httpRequest: async opts => {
			if (opts.url.includes("oca.nflxvideo.net")) {
				return {
					status: 206,
					headers: {
						"Content-Type": "text/vtt",
						"Content-Length": String(origBytes),
						"Content-Range": `bytes 1000-${1000 + origBytes - 1}/99999`,
					},
					body: vttSeg,
				};
			}
			return mockGeminiHttp({
				"Don't look back.": "别回头。",
				"We have to move now.": "我们必须马上走。",
			})(opts);
		},
		log: silentLog,
	});
	assert.equal(nfRes.handled, true);
	assert.equal(nfRes.fitted, true);
	assert.equal(utf8ByteLength(nfRes.body), origBytes);
	assert.ok(nfRes.body.includes("别回头。"));

	const ttml = `<tt><body><div><p xml:id="p0" begin="1s" end="2s"/><p xml:id="p1" begin="2s" end="4s">Hello</p></div></body></tt>`;
	const parsedTtml = parseTtml(ttml);
	assert.equal(parsedTtml.cues.length, 1);
	parsedTtml.cues[0].translatedText = "你好";
	const outTtml = stringifyTtml(parsedTtml, { ShowOnly: false, Position: "Forward" });
	assert.ok(outTtml.includes("Hello<br/><span>你好</span>"));
});

test("10. All 4 built Shadowrocket release bundles parse cleanly in isolated JS VM", () => {
	const bundles = [
		"dist/DualSubs.AppleTV.Gemini.uts.bundle.js",
		"dist/DualSubs.AppleTV.Gemini.bridge.bundle.js",
		"dist/DualSubs.Netflix.Gemini.request.bundle.js",
		"dist/DualSubs.Netflix.Gemini.response.bundle.js",
	];
	for (const rel of bundles) {
		const full = path.join(ROOT, rel);
		assert.ok(fs.existsSync(full), `Missing built bundle: ${rel}`);
		const code = fs.readFileSync(full, "utf8");
		assert.doesNotThrow(() => new vm.Script(code, { filename: rel }));
		assert.ok(!code.includes("__DEV_TELEMETRY_URL__"), `${rel} still contains raw dev telemetry placeholder`);
	}
});

test("11. stripEchoedSourcePrefix removes accidental LLM bilingual echo before Chinese", () => {
	assert.equal(stripEchoedSourcePrefix("Are you okay?", "Are you okay?\n你还好吗？", "ZH"), "你还好吗？");
	assert.equal(
		stripEchoedSourcePrefix("- Are you okay?\n- I'm fine.", "- Are you okay?\n- I'm fine.\n- 你还好吗？\n- 我没事。", "ZH"),
		"- 你还好吗？\n- 我没事。",
	);
	assert.equal(stripEchoedSourcePrefix("Good morning.", "早上好。", "ZH"), "早上好。");
});

test("12. Apple TV VTT ring cache hits across ap/fa/ak pathways and expiring tokens", () => {
	const mem = new Map();
	const store = { read: k => mem.get(k) || null, write: (v, k) => mem.set(k, v) };
	const settings = loadSettings({ rawArgument: "apiKey=AIzaTest" });
	const keyAp = buildAppleTvVttCacheKey({
		sourceUrl: "https://vod-ap-aoc.tv.apple.com/a/b/P1541550672_A6828244914_en_subtitles_V2-.webvtt?token=aaa",
		settings,
		effectiveShowOnly: false,
	});
	const keyFa = buildAppleTvVttCacheKey({
		sourceUrl: "https://vod-fa-aoc.tv.apple.com/a/b/P1541550672_A6828244914_en_subtitles_V2-.webvtt?token=bbb",
		settings,
		effectiveShowOnly: false,
	});
	assert.equal(keyAp, keyFa);
	assert.equal(readAppleTvVttCache(keyAp, store), null);
	assert.equal(writeAppleTvVttCache(keyAp, "WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.000\n你好\n", store), true);
	assert.ok(readAppleTvVttCache(keyFa, store).includes("你好"));
});
