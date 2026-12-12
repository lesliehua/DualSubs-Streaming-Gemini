/*!
 * DualSubs: Streaming (Netflix + Apple TV, Gemini AI Edition for Shadowrocket) - appletv-uts
 * Version: 1.0.0
 * Built: 2026-12-12T15:18:47.425Z
 * License: Apache-2.0
 */
(function () {
"use strict";
// ==== src/core/utils/lang.mjs ====
/**
 * Language helpers to avoid re-translating tracks that are already in Chinese
 * and to recognize official Apple TV / HLS Chinese language codes (`zh`, `cmn`, `yue`).
 */
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/g;
const KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/g;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff]/g;
const LETTER_RE = /[A-Za-z\u00c0-\u024f\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff\u3400-\u4dbf]/g;

function isChineseTarget(targetLang) {
	return /^(?:zh|cmn|yue)(?:\b|-)/i.test(String(targetLang || "ZH").trim());
}

/**
 * Recognize official Chinese language tags in HLS `#EXT-X-MEDIA` (`zh-Hans`, `zh-Hant`, `cmn-Hans`, `cmn-Hant`, `yue`, etc.).
 */
function isChineseLangTag(langTag, trackName = "") {
	const tag = String(langTag || "").trim();
	if (/^(?:zh|cmn|yue)(?:-|$)/i.test(tag)) return true;
	const name = String(trackName || "").trim();
	if (/中文|简体|繁體|繁体|國語|国语|粵語|粤语|Chinese|Mandarin|Cantonese/i.test(name)) return true;
	return false;
}

function isEnglishLangTag(langTag) {
	return /^en(?:-|$)/i.test(String(langTag || "").trim());
}

/**
 * Determine whether a sample of subtitle lines is already Chinese
 * (distinguishes Chinese from Japanese by checking Kana presence).
 */
function isAlreadyChineseTrack(lines) {
	if (!Array.isArray(lines) || lines.length === 0) return false;
	const sample = lines.slice(0, 40).join(" ");
	const letters = (sample.match(LETTER_RE) || []).length;
	if (letters < 8) return false;
	const cjk = (sample.match(CJK_RE) || []).length;
	const kana = (sample.match(KANA_RE) || []).length;
	const hangul = (sample.match(HANGUL_RE) || []).length;
	if (kana > cjk * 0.15 || hangul > cjk * 0.15) return false;
	return cjk / letters >= 0.45;
}

// ==== src/platforms/appletv/hls.mjs ====
const APPLETV_BRIDGE_HOST = "hls-amt.itunes.apple.com";
const APPLETV_MASTER_BRIDGE_PREFIX = `https://${APPLETV_BRIDGE_HOST}/__ds_master/playlist.m3u8?src=`;
const APPLETV_SUB_BRIDGE_PREFIX = `https://${APPLETV_BRIDGE_HOST}/__ds_sub/playlist.m3u8?src=`;
const APPLETV_VTT_BRIDGE_PREFIX = `https://${APPLETV_BRIDGE_HOST}/__ds_vtt/seg.webvtt?src=`;

function parseQueryParam(url, key) {
	const q = String(url || "").split("?")[1]?.split("#")[0] || "";
	for (const part of q.split("&")) {
		const eq = part.indexOf("=");
		const k = eq < 0 ? part : part.slice(0, eq);
		if (k === key) {
			try {
				return decodeURIComponent(eq < 0 ? "" : part.slice(eq + 1));
			} catch (_) {
				return eq < 0 ? "" : part.slice(eq + 1);
			}
		}
	}
	return "";
}

function isAllowedAppleUpstreamUrl(url) {
	return /^https:\/\/[a-z0-9.-]+\.apple\.com\//i.test(String(url || ""));
}

function resolveAbsoluteUrl(value, baseUrl) {
	if (!value) return value;
	if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
	const originMatch = String(baseUrl || "").match(/^(https?:\/\/[^/]+)/i);
	if (!originMatch) return value;
	if (value.startsWith("//")) return `https:${value}`;
	if (value.startsWith("/")) return `${originMatch[1]}${value}`;
	const basePath = String(baseUrl || "")
		.replace(/^https?:\/\/[^/]+/i, "")
		.split("?")[0];
	const dir = basePath.slice(0, basePath.lastIndexOf("/") + 1);
	const parts = (dir + value).split("/");
	const normalized = [];
	for (const part of parts) {
		if (!part || part === ".") continue;
		if (part === "..") normalized.pop();
		else normalized.push(part);
	}
	return `${originMatch[1]}/${normalized.join("/")}`;
}

function parseHlsAttributes(line) {
	const idx = line.indexOf(":");
	if (idx < 0) return {};
	const text = line.slice(idx + 1);
	const out = {};
	let quoted = false;
	let start = 0;
	for (let i = 0; i <= text.length; i++) {
		const ch = text.charAt(i);
		if (ch === '"') quoted = !quoted;
		if ((ch === "," && !quoted) || i === text.length) {
			const part = text.slice(start, i);
			start = i + 1;
			const eq = part.indexOf("=");
			if (eq > 0) {
				const k = part.slice(0, eq).trim();
				let v = part.slice(eq + 1).trim();
				if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
				out[k] = v;
			}
		}
	}
	return out;
}

function setHlsAttribute(line, name, value, quoted = false) {
	const pattern = new RegExp(`${name}=(?:"[^"]*"|[^,]*)`);
	const rendered = `${name}=${quoted ? `"${value}"` : value}`;
	return pattern.test(line) ? line.replace(pattern, rendered) : `${line},${rendered}`;
}

function removeHlsAttribute(line, name) {
	return line.replace(new RegExp(`,${name}=(?:"[^"]*"|[^,]*)`), "");
}

function absolutizeMasterLine(line, sourceUrl) {
	if (!line) return line;
	if (!line.startsWith("#")) return resolveAbsoluteUrl(line, sourceUrl);
	return line.replace(/([A-Z0-9-]*URI)="([^"]+)"/g, (_, attrName, value) => `${attrName}="${resolveAbsoluteUrl(value, sourceUrl)}"`);
}

/**
 * Rewrite `uts-api.itunes.apple.com` JSON responses so `play(-edge).itunes.apple.com`
 * `hlsUrl` values route through our real-DNS, non-pinned `hls-amt.itunes.apple.com` bridge.
 */
function rewriteUtsPayload(rawBody) {
	if (typeof rawBody !== "string" || !rawBody.includes("hlsUrl")) {
		return { modified: false, rewrittenCount: 0, body: rawBody };
	}

	let obj;
	try {
		obj = JSON.parse(rawBody);
	} catch (_) {
		return { modified: false, rewrittenCount: 0, body: rawBody };
	}

	let rewrittenCount = 0;

	function walk(node) {
		if (Array.isArray(node)) {
			for (let i = 0; i < node.length; i++) walk(node[i]);
			return;
		}
		if (!node || typeof node !== "object") return;
		for (const key of Object.keys(node)) {
			const val = node[key];
			if (
				key === "hlsUrl" &&
				typeof val === "string" &&
				/^https:\/\/(?:play(?:-edge)?|hls)\.itunes\.apple\.com\/.*\.m3u8/i.test(val)
			) {
				node[key] = `${APPLETV_MASTER_BRIDGE_PREFIX}${encodeURIComponent(val)}`;
				rewrittenCount++;
			} else if (val && typeof val === "object") {
				walk(val);
			}
		}
	}

	walk(obj);
	if (rewrittenCount === 0) {
		return { modified: false, rewrittenCount: 0, body: rawBody };
	}
	return {
		modified: true,
		rewrittenCount,
		body: JSON.stringify(obj),
	};
}

function donorPriorityScore(track) {
	const lang = String(track.attrs.LANGUAGE || "").toLowerCase();
	const chars = String(track.attrs.CHARACTERISTICS || "").toLowerCase();
	const isSdh = chars.includes("describes-music-and-sound") || chars.includes("transcribes-spoken-dialog");

	if (isEnglishLangTag(lang)) {
		return isSdh ? 20 : 10;
	}
	if (/^es(?:-|$)/.test(lang)) return 30;
	if (/^fr(?:-|$)/.test(lang)) return 35;
	if (/^de(?:-|$)/.test(lang)) return 40;
	if (/^ja(?:-|$)/.test(lang)) return 45;
	if (/^ko(?:-|$)/.test(lang)) return 50;
	return 80;
}

/**
 * Inspect an Apple TV HLS Master Playlist:
 * - If official Chinese (`zh*`, `cmn*`, `yue*`, non-forced) ALREADY exists -> skip injection (user rule A1),
 *   only absolutize relative URIs so playback through `hls-amt` bridge is seamless.
 * - If NO official Chinese track exists -> clone the best donor track (English preferred, fallback e.g. `es-419`
 *   for titles like Contact) per `(GROUP-ID, PATHWAY-ID)` and inject a selectable AI Chinese/Bilingual track.
 */
function processAppleTvMasterPlaylist(masterBody, sourceUrl, settings = {}) {
	if (typeof masterBody !== "string" || !masterBody.startsWith("#EXTM3U")) {
		return { ok: false, injected: false, reason: "not-m3u8", body: masterBody };
	}

	const lineEnding = masterBody.includes("\r\n") ? "\r\n" : "\n";
	const lines = masterBody.replace(/\r\n?/g, "\n").split("\n");

	const subtitleEntries = [];
	let title = "";
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (line.startsWith("#EXT-X-SESSION-DATA:")) {
			const a = parseHlsAttributes(line);
			if (a["DATA-ID"] === "com.apple.hls.title" && a.VALUE) {
				title = a.VALUE;
			}
		} else if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=SUBTITLES/.test(line)) {
			const attrs = parseHlsAttributes(line);
			subtitleEntries.push({ index: i, line, attrs });
		}
	}

	const targetLang = String((settings.Languages && settings.Languages[1]) || "ZH").toUpperCase();
	const isTraditional = /HANT|TW|HK/i.test(targetLang);
	const hlsLang = isTraditional ? "zh-Hant" : "zh-Hans";
	const stableId = `dualsubs-ai-${hlsLang.toLowerCase()}`;

	const hasOfficialChinese = subtitleEntries.some(
		e => String(e.attrs.FORCED || "").toUpperCase() !== "YES" && isChineseLangTag(e.attrs.LANGUAGE, e.attrs.NAME),
	);

	if (hasOfficialChinese) {
		return {
			ok: true,
			injected: false,
			reason: "has-official-chinese",
			title,
			donorLang: "",
			body: lines.map(l => absolutizeMasterLine(l, sourceUrl)).join(lineEnding),
		};
	}

	if (masterBody.includes(`STABLE-RENDITION-ID="${stableId}"`)) {
		return {
			ok: true,
			injected: false,
			reason: "already-injected",
			title,
			donorLang: "",
			body: lines.map(l => absolutizeMasterLine(l, sourceUrl)).join(lineEnding),
		};
	}

	const candidates = subtitleEntries.filter(
		e => String(e.attrs.FORCED || "").toUpperCase() !== "YES" && Boolean(e.attrs.URI),
	);
	if (candidates.length === 0) {
		return {
			ok: true,
			injected: false,
			reason: "no-donor-subtitles",
			title,
			donorLang: "",
			body: lines.map(l => absolutizeMasterLine(l, sourceUrl)).join(lineEnding),
		};
	}

	// Pick the best single donor per (GROUP-ID, PATHWAY-ID) pair
	const buckets = new Map();
	for (const entry of candidates) {
		const key = `${entry.attrs["GROUP-ID"] || ""}|${entry.attrs["PATHWAY-ID"] || ""}`;
		const prev = buckets.get(key);
		if (!prev || donorPriorityScore(entry) < donorPriorityScore(prev)) {
			buckets.set(key, entry);
		}
	}

	const selectedDonors = Array.from(buckets.values());
	const primaryDonorLang = selectedDonors[0].attrs.LANGUAGE || "en";
	const isEnglishDonor = isEnglishLangTag(primaryDonorLang);
	const trackName =
		isEnglishDonor && !settings.ShowOnly
			? isTraditional
				? "中英雙語 (AI)"
				: "中英双语 (AI)"
			: isTraditional
				? "繁體中文 (AI)"
				: "简体中文 (AI)";

	const injectedLines = selectedDonors.map(entry => {
		const absDonorUri = resolveAbsoluteUrl(entry.attrs.URI, sourceUrl);
		const dl = entry.attrs.LANGUAGE || "en";
		const bridgedSubUri = `${APPLETV_SUB_BRIDGE_PREFIX}${encodeURIComponent(absDonorUri)}&dl=${encodeURIComponent(dl)}`;
		let out = entry.line;
		out = setHlsAttribute(out, "LANGUAGE", hlsLang, true);
		out = setHlsAttribute(out, "NAME", trackName, true);
		out = setHlsAttribute(out, "DEFAULT", "NO", false);
		out = setHlsAttribute(out, "AUTOSELECT", "YES", false);
		out = setHlsAttribute(out, "FORCED", "NO", false);
		out = setHlsAttribute(out, "ASSOC-LANGUAGE", "zh", true);
		out = setHlsAttribute(out, "STABLE-RENDITION-ID", stableId, true);
		out = removeHlsAttribute(out, "CHARACTERISTICS");
		out = setHlsAttribute(out, "URI", bridgedSubUri, true);
		return out;
	});

	const absolutized = lines.map(l => absolutizeMasterLine(l, sourceUrl));
	const insertAt = subtitleEntries[0].index;
	absolutized.splice(insertAt, 0, ...injectedLines);

	return {
		ok: true,
		injected: true,
		reason: "injected",
		title,
		donorLang: primaryDonorLang,
		injectedCount: injectedLines.length,
		trackName,
		body: absolutized.join(lineEnding),
	};
}

/**
 * Rewrite an Apple TV Subtitle Media Playlist:
 * - Resolves all relative segment URLs against `sourceUrl`.
 * - Leaves empty pre-roll segments (e.g. `empty-8126.webvtt`) direct.
 * - Strips `#EXT-X-BYTERANGE` so AVPlayer fetches plain HTTP 200 without Range length locks
 *   (and forwards `&br=len@offset` only if multiple byte-range slices share the same underlying URL).
 * - Routes real `.webvtt` segments to our `hls-amt.itunes.apple.com/__ds_vtt/seg.webvtt` translator.
 */
function processAppleTvSubPlaylist(subBody, sourceUrl, donorLang = "en") {
	if (typeof subBody !== "string" || !subBody.startsWith("#EXTM3U")) {
		return { ok: false, bridgedCount: 0, reason: "not-m3u8", body: subBody };
	}

	const lineEnding = subBody.includes("\r\n") ? "\r\n" : "\n";
	const lines = subBody.replace(/\r\n?/g, "\n").split("\n");

	// Guard against encrypted subtitle segments
	const encrypted = lines.some(l => l.startsWith("#EXT-X-KEY:") && !/METHOD=NONE\b/i.test(l));
	if (encrypted) {
		return {
			ok: true,
			bridgedCount: 0,
			reason: "encrypted-subtitles",
			body: lines
				.map(l => {
					if (l && !l.startsWith("#")) return resolveAbsoluteUrl(l.trim(), sourceUrl);
					if (l.startsWith("#EXT-X-MAP:") || l.startsWith("#EXT-X-KEY:")) {
						return l.replace(/URI="([^"]+)"/, (_, u) => `URI="${resolveAbsoluteUrl(u, sourceUrl)}"`);
					}
					return l;
				})
				.join(lineEnding),
		};
	}

	// Count how many times each resolved segment URL appears (detects multi-slice ByteRange files)
	const urlCounts = new Map();
	for (const line of lines) {
		if (!line || line.startsWith("#")) continue;
		const abs = resolveAbsoluteUrl(line.trim(), sourceUrl);
		urlCounts.set(abs, (urlCounts.get(abs) || 0) + 1);
	}

	const outLines = [];
	let pendingByteRange = "";
	let lastOffset = 0;
	let bridgedCount = 0;

	for (const line of lines) {
		if (line.startsWith("#EXT-X-BYTERANGE:")) {
			const rawBr = line.slice(17).trim();
			const m = rawBr.match(/^(\d+)(?:@(\d+))?$/);
			if (m) {
				const len = Number(m[1]);
				const offset = m[2] !== undefined ? Number(m[2]) : lastOffset;
				pendingByteRange = `${len}@${offset}`;
				lastOffset = offset + len;
			}
			// Always drop #EXT-X-BYTERANGE from output playlist so AVPlayer expects HTTP 200
			continue;
		}
		if (line.startsWith("#EXT-X-MAP:")) {
			outLines.push(line.replace(/URI="([^"]+)"/, (_, u) => `URI="${resolveAbsoluteUrl(u, sourceUrl)}"`));
			continue;
		}
		if (!line || line.startsWith("#")) {
			outLines.push(line);
			continue;
		}

		const abs = resolveAbsoluteUrl(line.trim(), sourceUrl);
		const isEmptyPreRoll = /\/empty(?:[-_.]|\d)[^/]*\.webvtt(?:[?#]|$)/i.test(abs);
		const isVtt = /\.webvtt(?:[?#]|$)|\.vtt(?:[?#]|$)/i.test(abs);

		if (isEmptyPreRoll || !isVtt) {
			pendingByteRange = "";
			outLines.push(abs);
			continue;
		}

		const isMultiSlice = (urlCounts.get(abs) || 0) > 1;
		let bridgedUrl = `${APPLETV_VTT_BRIDGE_PREFIX}${encodeURIComponent(abs)}&dl=${encodeURIComponent(donorLang || "en")}`;
		if (isMultiSlice && pendingByteRange) {
			bridgedUrl += `&br=${encodeURIComponent(pendingByteRange)}`;
		}
		pendingByteRange = "";
		bridgedCount++;
		outLines.push(bridgedUrl);
	}

	return {
		ok: true,
		bridgedCount,
		reason: bridgedCount > 0 ? "bridged" : "no-vtt-segments",
		body: outLines.join(lineEnding),
	};
}

// ==== src/platforms/appletv/uts.response.js ====
/**
 * Shadowrocket `type=http-response` runtime entry for Apple TV `uts-api.itunes.apple.com`.
 * Rewrites `play(-edge).itunes.apple.com` / `hls.itunes.apple.com` `hlsUrl` fields to our
 * real-DNS `hls-amt` bridge so AVPlayer bypasses SSL Pinning seamlessly.
 */
if (typeof $response !== "undefined" && typeof $done === "function") {
	try {
		const rawBody = $response.body;
		const res = rewriteUtsPayload(rawBody);
		const out = {};

		if (res.modified) {
			const outHeaders = {};
			for (const k of Object.keys($response.headers || {})) {
				if (/^(?:etag|cache-control|content-length)$/i.test(k)) continue;
				outHeaders[k] = $response.headers[k];
			}
			outHeaders["Cache-Control"] = "no-store";
			out.headers = outHeaders;
			out.body = res.body;
		}

		const devTelemetryUrl = "";
		if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined") {
			const reqUrl = typeof $request !== "undefined" ? String($request.url || "").split("?")[0] : "";
			let doneCalled = false;
			const finish = () => {
				if (!doneCalled) {
					doneCalled = true;
					$done(out);
				}
			};
			const t = setTimeout(finish, 250);
			try {
				$httpClient.post(
					{
						url: devTelemetryUrl,
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							ts: new Date().toISOString(),
							phase: "appletv-uts",
							status: $response.status || 200,
							bodyLen: typeof rawBody === "string" ? rawBody.length : 0,
							reqUrl,
							modified: res.modified,
							rewrittenCount: res.rewrittenCount,
							hasPlayDomain: typeof rawBody === "string" && /(?:play(?:-edge)?|hls)\.itunes\.apple\.com/i.test(rawBody),
						}),
						timeout: 1,
					},
					() => {
						clearTimeout(t);
						finish();
					},
				);
			} catch (_) {
				clearTimeout(t);
				finish();
			}
		} else {
			$done(out);
		}
	} catch (err) {
		console.log(`[DualSubs-AppleTV-UTS][ERROR] ${err?.stack || err}`);
		$done({});
	}
}

})();
