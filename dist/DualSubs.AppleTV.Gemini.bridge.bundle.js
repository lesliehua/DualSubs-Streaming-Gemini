/*!
 * DualSubs: Streaming (Netflix + Apple TV, Gemini AI Edition for Shadowrocket) - appletv-bridge
 * Version: 1.0.1
 * Built: 2026-12-12T19:23:07.917Z
 * License: Apache-2.0
 */
(function () {
"use strict";
// ==== src/core/utils/utf8.mjs ====
/**
 * Pure-JS exact UTF-8 byte length calculation (works in Shadowrocket JSC & Node.js
 * without relying on TextEncoder or Buffer availability).
 */
function utf8ByteLength(str) {
	if (typeof str !== "string") return 0;
	let bytes = 0;
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			// High surrogate pair (4 UTF-8 bytes total for pair)
			bytes += 4;
			i += 1;
		} else {
			bytes += 3;
		}
	}
	return bytes;
}

/**
 * Case-insensitive header lookup & mutation helpers.
 */
function getHeader(headers, name) {
	if (!headers || typeof headers !== "object") return undefined;
	const target = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === target) return headers[key];
	}
	return undefined;
}

function setHeader(headers, name, value) {
	const out = { ...(headers || {}) };
	const target = name.toLowerCase();
	for (const key of Object.keys(out)) {
		if (key.toLowerCase() === target) delete out[key];
	}
	out[name] = value;
	return out;
}

function deleteHeader(headers, name) {
	const out = { ...(headers || {}) };
	const target = name.toLowerCase();
	for (const key of Object.keys(out)) {
		if (key.toLowerCase() === target) delete out[key];
	}
	return out;
}

/**
 * Rebuild HTTP response headers after modifying response body.
 * Crucial for AppleCoreMedia HTTP 206 Partial Content responses:
 * ensures Content-Length and Content-Range match the exact UTF-8 byte length
 * of the translated subtitle fragment.
 */
function buildUpdatedHeaders(origHeaders, status, newBody) {
	const newByteLen = utf8ByteLength(newBody);
	let headers = { ...(origHeaders || {}) };

	// Remove transfer/encoding headers that could conflict with modified plaintext body
	headers = deleteHeader(headers, "Content-Encoding");
	headers = deleteHeader(headers, "Transfer-Encoding");
	headers = deleteHeader(headers, "ETag");
	headers = setHeader(headers, "Content-Length", String(newByteLen));

	const origContentRange = getHeader(origHeaders, "Content-Range");
	if (Number(status) === 206 && origContentRange) {
		const m = String(origContentRange).match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i);
		if (m) {
			const start = Number(m[1]);
			const origTotal = m[3] === "*" ? 0 : Number(m[3]);
			const newEnd = start + Math.max(0, newByteLen - 1);
			const newTotal = m[3] === "*" ? "*" : String(Math.max(origTotal, newEnd + 1));
			headers = setHeader(headers, "Content-Range", `bytes ${start}-${newEnd}/${newTotal}`);
		}
	}

	return headers;
}

// ==== src/core/utils/sniff.mjs ====
const TIMESTAMP_LINE_RE = /^\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[.,]\d{3}/;
const HEADERLESS_VTT_RE = /^(?:[^\r\n]{1,32}\r?\n)?\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[.,]\d{3}/;

/**
 * Strip UTF-8 BOM if present.
 */
function stripBom(text) {
	if (typeof text !== "string") return "";
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Fast check for binary / non-subtitle payloads (MP4 ftyp/moof, PNG/nflx-cmisc, empty bodies).
 */
function isLikelyBinary(body) {
	if (typeof body !== "string" || body.length < 12) return true;
	// Check MP4/CMAF box signatures or PNG header in first 16 bytes
	const head16 = body.slice(0, 16);
	if (/ftyp|moof|styp|sidx|mdat|free/.test(head16)) return true;
	if (head16.charCodeAt(0) === 0x89 && head16.slice(1, 4) === "PNG") return true;

	// Count control characters in sample (excluding \t \r \n and BOM)
	const sampleLen = Math.min(body.length, 96);
	let ctrl = 0;
	for (let i = 0; i < sampleLen; i++) {
		const c = body.charCodeAt(i);
		if ((c < 9 || (c > 13 && c < 32)) && c !== 0xfeff) ctrl++;
	}
	return ctrl / sampleLen > 0.08;
}

/**
 * Detect subtitle payload format and Netflix iOS delivery mode.
 *
 * Returns:
 * - { action: "passthrough", reason: string }
 * - { action: "translate", format: "vtt" | "vtt-segment" | "ttml", hasBom: boolean }
 */
function sniffSubtitleResponse({ status, reqHeaders, resHeaders, body }) {
	if (typeof body !== "string" || body.length < 12) {
		return { action: "passthrough", reason: "empty-or-too-short" };
	}
	if (isLikelyBinary(body)) {
		return { action: "passthrough", reason: "binary-payload" };
	}

	const hasBom = body.charCodeAt(0) === 0xfeff;
	const clean = stripBom(body);
	const trimmed = clean.trimStart();
	const contentType = (getHeader(resHeaders, "Content-Type") || "").split(";")[0].trim().toLowerCase();
	const ua = String(getHeader(reqHeaders, "User-Agent") || "");

	// 1. Full WebVTT (starts with WEBVTT)
	// Note: Translate BOTH HTTP 200 (Netflix/CFNetwork full webvtt-lssdh-ios8 + Safari Web)
	// and any full WebVTT response containing cues, while preserving NOTE SegmentIndex verbatim
	// so CDN byte-range requests from AppleCoreMedia remain valid!
	if (trimmed.startsWith("WEBVTT")) {
		// Check if there are actually any cues (header-only range fetch has 0 cues)
		if (!TIMESTAMP_LINE_RE.test(trimmed) && !/\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->/.test(trimmed)) {
			return { action: "passthrough", reason: "vtt-header-only-no-cues" };
		}
		return { action: "translate", format: "vtt", hasBom };
	}

	// 2. Headerless WebVTT segment (AppleCoreMedia HTTP 206 byte-range chunk from webvtt-lssdh-ios8/ios13)
	if (HEADERLESS_VTT_RE.test(trimmed)) {
		return { action: "translate", format: "vtt-segment", hasBom };
	}

	// 3. TTML / IMSC 1.1 XML (Netflix Web / some clients)
	if (
		trimmed.startsWith("<?xml") ||
		trimmed.startsWith("<tt ") ||
		trimmed.startsWith("<tt>") ||
		contentType === "application/ttml+xml" ||
		contentType === "text/xml" ||
		contentType === "application/xml"
	) {
		if (/<tt[\s>]/i.test(trimmed.slice(0, 1024)) && /<p[\s>]/i.test(trimmed)) {
			return { action: "translate", format: "ttml", hasBom };
		}
		return { action: "passthrough", reason: "xml-not-ttml" };
	}

	// 4. Fallback: explicit text/vtt content-type with cues inside
	if ((contentType === "text/vtt" || contentType === "application/vtt" || contentType === "application/x-webvtt") && /\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->/.test(trimmed)) {
		return { action: "translate", format: trimmed.startsWith("WEBVTT") ? "vtt" : "vtt-segment", hasBom };
	}

	return { action: "passthrough", reason: "unrecognized-format" };
}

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

// ==== src/core/utils/settings.mjs ====
/**
 * Unified Settings Loader for DualSubs Streaming (Netflix + Apple TV, Gemini AI Edition).
 *
 * Configuration priority (lowest -> highest):
 *   1. Built-in defaults (`gemini-3.5-flash-lite`, bilingual Forward/上英下中, ZH, fallback enabled)
 *   2. Shadowrocket `$persistentStore` (`@DualSubs.Streaming.Gemini.Settings` + auto-saved `SavedApiKey`)
 *      - Automatically migrates/reuses existing `@DualSubs.Netflix.Gemini.SavedApiKey` if present!
 *   3. Shadowrocket Module `#!arguments` -> `$argument` (never committed to GitHub!)
 */
const DEFAULT_SETTINGS = {
	Switch: true,
	Languages: ["AUTO", "ZH"],
	Position: "Forward", // "Forward" = Original on top, Chinese below (上英下中); "Reverse" = Chinese on top
	ShowOnly: false,
	GeminiApiKey: "",
	GeminiModel: "gemini-3.5-flash-lite",
	GeminiThinkingLevel: "minimal", // "minimal" | "low" | "medium" | "high" | "off"
	GeminiApiBase: "https://generativelanguage.googleapis.com/v1beta",
	GeminiBatchSize: 60,
	GeminiMaxChars: 4800,
	GeminiConcurrency: 8,
	GeminiTimeout: 10,
	Style: "natural", // "natural" (idiomatic TV/film subtitles) | "literal"
	FallbackToFree: true,
	SkipChineseTrack: true,
	LogLevel: "INFO", // "DEBUG" | "INFO" | "WARN" | "ERROR"
};

const SETTINGS_SAVED_KEY_STORE = "@DualSubs.Streaming.Gemini.SavedApiKey";
const LEGACY_NETFLIX_KEY_STORE = "@DualSubs.Netflix.Gemini.SavedApiKey";

function settingsReadRaw(key) {
	try {
		if (typeof $persistentStore !== "undefined" && $persistentStore.read) {
			return $persistentStore.read(key) || null;
		}
	} catch (_) {}
	return null;
}

function settingsWriteRaw(val, key) {
	try {
		if (typeof $persistentStore !== "undefined" && $persistentStore.write) {
			$persistentStore.write(String(val), key);
		}
	} catch (_) {}
}

function settingsReadStore(key) {
	const raw = settingsReadRaw(key);
	if (!raw) return null;
	try {
		return typeof raw === "string" ? JSON.parse(raw) : raw;
	} catch (_) {
		return null;
	}
}

function settingsParseBool(v, fallback) {
	if (typeof v === "boolean") return v;
	const s = String(v ?? "")
		.trim()
		.toLowerCase();
	if (s === "true" || s === "1" || s === "yes" || s === "on") return true;
	if (s === "false" || s === "0" || s === "no" || s === "off") return false;
	return fallback;
}

function settingsIsPlaceholder(val) {
	const s = String(val ?? "").trim();
	if (!s) return true;
	if (s === "YOUR_GEMINI_API_KEY" || s === "CHANGE_ME" || s === "null" || s === "undefined") return true;
	if (/^\{\{\{.*\}\}\}$/.test(s)) return true;
	return false;
}

/**
 * Parse Shadowrocket `$argument` (supports both query-string `k=v&k2=v2` and JSON `{...}`).
 */
function parseScriptArgument(rawArg) {
	if (!rawArg) return {};
	if (typeof rawArg === "object") return rawArg;
	const str = String(rawArg).trim();
	if (!str) return {};

	if (str.startsWith("{") && str.endsWith("}")) {
		try {
			const parsed = JSON.parse(str);
			if (parsed && typeof parsed === "object") return parsed;
		} catch (_) {}
	}

	const out = {};
	for (const part of str.split("&")) {
		if (!part) continue;
		const eqIdx = part.indexOf("=");
		if (eqIdx === -1) continue;
		const rawKey = part.slice(0, eqIdx).trim();
		const rawVal = part.slice(eqIdx + 1).trim();
		if (!rawKey) continue;
		let key = rawKey;
		let val = rawVal;
		try {
			key = decodeURIComponent(rawKey);
		} catch (_) {}
		try {
			val = decodeURIComponent(rawVal);
		} catch (_) {}
		out[key] = val;
	}
	return out;
}

function loadSettings({
	storeReader = settingsReadStore,
	rawStoreReader = settingsReadRaw,
	rawStoreWriter = settingsWriteRaw,
	rawArgument = typeof $argument !== "undefined" ? $argument : "",
} = {}) {
	const merged = {
		...DEFAULT_SETTINGS,
		Languages: [...DEFAULT_SETTINGS.Languages],
	};

	const storeLayers = [
		storeReader("@DualSubs.Netflix.Gemini.Settings"),
		storeReader("@DualSubs.Streaming.Gemini.Settings"),
	].filter(Boolean);

	for (const layer of storeLayers) {
		if (layer.Switch !== undefined) merged.Switch = settingsParseBool(layer.Switch, merged.Switch);
		if (Array.isArray(layer.Languages) && layer.Languages.length >= 2) {
			merged.Languages = [String(layer.Languages[0] || "AUTO").toUpperCase(), String(layer.Languages[1] || "ZH").toUpperCase()];
		}
		if (layer.Position) merged.Position = String(layer.Position);
		if (layer.ShowOnly !== undefined) merged.ShowOnly = settingsParseBool(layer.ShowOnly, merged.ShowOnly);
		if (layer.GeminiApiKey && !settingsIsPlaceholder(layer.GeminiApiKey)) merged.GeminiApiKey = String(layer.GeminiApiKey).trim();
		if (layer.GeminiModel && !settingsIsPlaceholder(layer.GeminiModel)) merged.GeminiModel = String(layer.GeminiModel).trim();
		if (layer.GeminiThinkingLevel && !settingsIsPlaceholder(layer.GeminiThinkingLevel)) merged.GeminiThinkingLevel = String(layer.GeminiThinkingLevel).trim().toLowerCase();
		if (layer.GeminiApiBase && !settingsIsPlaceholder(layer.GeminiApiBase)) merged.GeminiApiBase = String(layer.GeminiApiBase).trim().replace(/\/+$/, "");
		if (layer.GeminiBatchSize) merged.GeminiBatchSize = Math.max(10, Math.min(120, Number(layer.GeminiBatchSize) || merged.GeminiBatchSize));
		if (layer.GeminiConcurrency) merged.GeminiConcurrency = Math.max(1, Math.min(20, Number(layer.GeminiConcurrency) || merged.GeminiConcurrency));
		if (layer.GeminiTimeout) merged.GeminiTimeout = Math.max(4, Math.min(35, Number(layer.GeminiTimeout) || merged.GeminiTimeout));
		if (layer.Style && !settingsIsPlaceholder(layer.Style)) merged.Style = String(layer.Style).trim().toLowerCase();
		if (layer.FallbackToFree !== undefined) merged.FallbackToFree = settingsParseBool(layer.FallbackToFree, merged.FallbackToFree);
		if (layer.SkipChineseTrack !== undefined) merged.SkipChineseTrack = settingsParseBool(layer.SkipChineseTrack, merged.SkipChineseTrack);
		if (layer.LogLevel && !settingsIsPlaceholder(layer.LogLevel)) merged.LogLevel = String(layer.LogLevel).trim().toUpperCase();
	}

	const arg = parseScriptArgument(rawArgument);
	if (arg.switch !== undefined && !settingsIsPlaceholder(arg.switch)) merged.Switch = settingsParseBool(arg.switch, merged.Switch);

	if (arg.apiKey && String(arg.apiKey).trim().toUpperCase() === "CLEAR") {
		rawStoreWriter("", SETTINGS_SAVED_KEY_STORE);
		rawStoreWriter("", LEGACY_NETFLIX_KEY_STORE);
		merged.GeminiApiKey = "";
	} else if (arg.apiKey && !settingsIsPlaceholder(arg.apiKey)) {
		const validKey = String(arg.apiKey).trim();
		merged.GeminiApiKey = validKey;
		if (rawStoreReader(SETTINGS_SAVED_KEY_STORE) !== validKey) {
			rawStoreWriter(validKey, SETTINGS_SAVED_KEY_STORE);
		}
	} else if (!merged.GeminiApiKey) {
		const savedKey = rawStoreReader(SETTINGS_SAVED_KEY_STORE) || rawStoreReader(LEGACY_NETFLIX_KEY_STORE);
		if (savedKey && !settingsIsPlaceholder(savedKey)) {
			merged.GeminiApiKey = String(savedKey).trim();
		}
	}

	if (arg.model && !settingsIsPlaceholder(arg.model)) merged.GeminiModel = String(arg.model).trim();
	if (arg.thinkingLevel && !settingsIsPlaceholder(arg.thinkingLevel)) merged.GeminiThinkingLevel = String(arg.thinkingLevel).trim().toLowerCase();
	if (arg.apiBase && !settingsIsPlaceholder(arg.apiBase)) merged.GeminiApiBase = String(arg.apiBase).trim().replace(/\/+$/, "");
	if (arg.targetLang && !settingsIsPlaceholder(arg.targetLang)) merged.Languages[1] = String(arg.targetLang).trim().toUpperCase();
	if (arg.sourceLang && !settingsIsPlaceholder(arg.sourceLang)) merged.Languages[0] = String(arg.sourceLang).trim().toUpperCase();
	if (arg.position && !settingsIsPlaceholder(arg.position)) {
		const pos = String(arg.position).trim().toLowerCase();
		merged.Position = pos === "reverse" ? "Reverse" : "Forward";
	}
	if (arg.showOnly !== undefined && !settingsIsPlaceholder(arg.showOnly)) merged.ShowOnly = settingsParseBool(arg.showOnly, merged.ShowOnly);
	if (arg.fallback !== undefined && !settingsIsPlaceholder(arg.fallback)) merged.FallbackToFree = settingsParseBool(arg.fallback, merged.FallbackToFree);
	if (arg.style && !settingsIsPlaceholder(arg.style)) merged.Style = String(arg.style).trim().toLowerCase();
	if (arg.concurrency && !settingsIsPlaceholder(arg.concurrency)) {
		merged.GeminiConcurrency = Math.max(1, Math.min(20, Number(arg.concurrency) || merged.GeminiConcurrency));
	}
	if (arg.logLevel && !settingsIsPlaceholder(arg.logLevel)) merged.LogLevel = String(arg.logLevel).trim().toUpperCase();

	if (!merged.GeminiApiKey && typeof process !== "undefined" && process.env && process.env.GEMINI_API_KEY) {
		merged.GeminiApiKey = String(process.env.GEMINI_API_KEY).trim();
	}

	return merged;
}

// ==== src/core/parsers/vtt.mjs ====
/**
 * WebVTT parser & serializer supporting:
 * - Apple TV HLS WebVTT (preserving `X-TIMESTAMP-MAP`, `STYLE`, `REGION`, cue settings, `<c.italic>`, short `MM:SS.mmm` or `HH:MM:SS.mmm` timestamps)
 * - Netflix iOS/iPadOS `webvtt-lssdh-ios8` full files AND headerless HTTP 206 segments with Exact-Byte-Length Packing (`stringifyVttFitBytes`).
 */
const TIMING_RE = /^((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3}\s*-->\s*(?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})(.*)$/;

function escapeVttText(text) {
	return String(text ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function unescapeVttText(text) {
	return String(text ?? "")
		.replace(/&lrm;|&rlm;/gi, "")
		.replace(/&nbsp;/gi, " ")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&amp;/gi, "&");
}

function extractCuePlainText(rawTextLines) {
	const cleanedLines = rawTextLines
		.map(line =>
			unescapeVttText(line.replace(/<\/?[^<>]+>/g, ""))
				.replace(/\s+/g, " ")
				.trim(),
		)
		.filter(Boolean);

	if (cleanedLines.length <= 1) return cleanedLines[0] || "";

	let joined = cleanedLines[0];
	for (let i = 1; i < cleanedLines.length; i++) {
		const curr = cleanedLines[i];
		if (/^[-–—]/.test(curr)) {
			joined += `\n${curr}`;
		} else {
			joined += ` ${curr}`;
		}
	}
	return joined;
}

function compactTimingLine(timingLine) {
	const m = timingLine.match(TIMING_RE);
	if (!m) return timingLine.trimEnd();
	const timePart = m[1];
	const settingsPart = m[2] || "";
	const lineMatch = settingsPart.match(/\bline:(\d+(?:\.\d+)?)%/i);
	if (lineMatch) {
		const pct = parseFloat(lineMatch[1]);
		if (pct <= 35) {
			return `${timePart} line:${Math.round(pct)}%`;
		}
	}
	return timePart;
}

function formatTranslatedLines(translated, rawTextLines, lineBreak, { stripWrapperTags = false } = {}) {
	const safeLines = String(translated ?? "")
		.split(/\r?\n/)
		.map(l => escapeVttText(l.trim()))
		.filter(Boolean);

	if (safeLines.length === 0) return "";

	if (!stripWrapperTags) {
		const sample = rawTextLines[0] || "";
		if (/<c\.bg_transparent>/i.test(sample)) {
			return safeLines.map(l => `<c.bg_transparent>&lrm;${l}</c.bg_transparent>`).join(lineBreak);
		}
	}
	return safeLines.join(lineBreak);
}

function formatOriginalLines(block, lineBreak, { stripWrapperTags = false, collapseWrapped = false } = {}) {
	if (!stripWrapperTags && !collapseWrapped) {
		return block.textLines.join(lineBreak);
	}
	if (collapseWrapped) {
		return block.plainText
			.split(/\r?\n/)
			.map(l => escapeVttText(l.trim()))
			.filter(Boolean)
			.join(lineBreak);
	}
	return block.textLines
		.map(line =>
			escapeVttText(
				unescapeVttText(line.replace(/<\/?c(?:\.[^<>]+)?>/gi, ""))
					.replace(/\s+/g, " ")
					.trim(),
			),
		)
		.filter(Boolean)
		.join(lineBreak);
}

function parseVtt(raw) {
	const lineBreak = raw.includes("\r\n") ? "\r\n" : "\n";
	const trailingNewlinesMatch = raw.match(/(\r?\n)+$/);
	const trailingNewlines = trailingNewlinesMatch ? trailingNewlinesMatch[0] : lineBreak + lineBreak;
	const leadingNewlinesMatch = raw.match(/^(\r?\n)+/);
	const leadingNewlines = leadingNewlinesMatch ? leadingNewlinesMatch[0] : "";

	const trimmed = raw.slice(leadingNewlines.length, raw.length - (trailingNewlinesMatch ? trailingNewlinesMatch[0].length : 0));
	const tokens = trimmed.split(/((?:\r?\n){2,})/);

	const blocks = [];
	const cues = [];

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i];
		if (i % 2 === 1) {
			blocks.push({ type: "sep", raw: token });
			continue;
		}
		if (!token) {
			blocks.push({ type: "raw", raw: token });
			continue;
		}

		const lines = token.split(/\r?\n/);
		let timingIdx = -1;
		if (TIMING_RE.test(lines[0])) {
			timingIdx = 0;
		} else if (lines.length >= 2 && TIMING_RE.test(lines[1])) {
			timingIdx = 1;
		}

		if (timingIdx === -1 || lines.length <= timingIdx + 1) {
			blocks.push({ type: "raw", raw: token });
			continue;
		}

		const idLine = timingIdx === 1 ? lines[0] : null;
		const timingLine = lines[timingIdx];
		const textLines = lines.slice(timingIdx + 1);
		const plainText = extractCuePlainText(textLines);

		const cue = {
			type: "cue",
			idLine,
			timingLine,
			textLines,
			plainText,
			translatedText: null,
		};
		blocks.push(cue);
		cues.push(cue);
	}

	return {
		lineBreak,
		leadingNewlines,
		trailingNewlines,
		blocks,
		cues,
	};
}

function stringifyVtt(
	parsed,
	{
		ShowOnly = false,
		Position = "Forward",
		compactTiming = false,
		dropCueId = false,
		stripWrapperTags = false,
		collapseWrapped = false,
		showOnlyFromCueIdx = Number.POSITIVE_INFINITY,
	} = {},
) {
	const { lineBreak, leadingNewlines, trailingNewlines, blocks } = parsed;
	let cueIdx = 0;

	const out = blocks.map(block => {
		if (block.type === "sep") {
			return compactTiming ? lineBreak + lineBreak : block.raw;
		}
		if (block.type !== "cue") return block.raw;

		const thisCueIdx = cueIdx++;
		const forceShowOnly = ShowOnly || thisCueIdx >= showOnlyFromCueIdx;
		const origBlock = formatOriginalLines(block, lineBreak, { stripWrapperTags, collapseWrapped });
		const translated = block.translatedText ? formatTranslatedLines(block.translatedText, block.textLines, lineBreak, { stripWrapperTags }) : "";

		let finalText = origBlock;
		if (translated && translated !== block.plainText) {
			if (forceShowOnly) {
				finalText = translated;
			} else if (Position === "Reverse") {
				finalText = `${translated}${lineBreak}${origBlock}`;
			} else {
				finalText = `${origBlock}${lineBreak}${translated}`;
			}
		}

		const parts = [];
		if (!dropCueId && block.idLine !== null) parts.push(block.idLine);
		parts.push(compactTiming ? compactTimingLine(block.timingLine) : block.timingLine);
		parts.push(finalText);
		return parts.join(lineBreak);
	});

	const lead = compactTiming ? "" : leadingNewlines;
	const trail = compactTiming ? lineBreak + lineBreak : trailingNewlines;
	return `${lead}${out.join("")}${trail}`;
}

function padVttToExactBytes(vttText, targetByteLen) {
	const currBytes = utf8ByteLength(vttText);
	const delta = targetByteLen - currBytes;
	if (delta <= 0) return vttText;

	if (delta <= 8) {
		return vttText + "\n".repeat(delta);
	}
	const endsWithBlank = /\n\n$/.test(vttText);
	const prefix = endsWithBlank ? "NOTE " : "\n\nNOTE ";
	const suffix = "\n\n";
	const overhead = prefix.length + suffix.length;
	if (delta >= overhead) {
		return vttText + prefix + " ".repeat(delta - overhead) + suffix;
	}
	return vttText + "\n".repeat(delta);
}

function stringifyVttFitBytes(parsed, targetByteLen, { ShowOnly = false, Position = "Forward" } = {}) {
	const tiers = [
		{ ShowOnly, Position, compactTiming: false, dropCueId: false, stripWrapperTags: false, collapseWrapped: false },
		{ ShowOnly, Position, compactTiming: true, dropCueId: false, stripWrapperTags: true, collapseWrapped: false },
		{ ShowOnly, Position, compactTiming: true, dropCueId: true, stripWrapperTags: true, collapseWrapped: true },
	];

	for (let t = 0; t < tiers.length; t++) {
		const candidate = stringifyVtt(parsed, tiers[t]);
		const bytes = utf8ByteLength(candidate);
		if (bytes <= targetByteLen) {
			return {
				body: padVttToExactBytes(candidate, targetByteLen),
				tier: t,
				contentBytes: bytes,
				fitted: true,
			};
		}
	}

	let lo = 0;
	let hi = parsed.cues.length;
	let best = null;
	while (lo <= hi) {
		const mid = Math.floor((lo + hi) / 2);
		const candidate = stringifyVtt(parsed, {
			ShowOnly,
			Position,
			compactTiming: true,
			dropCueId: true,
			stripWrapperTags: true,
			collapseWrapped: true,
			showOnlyFromCueIdx: mid,
		});
		const bytes = utf8ByteLength(candidate);
		if (bytes <= targetByteLen) {
			best = { candidate, bytes };
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}

	if (best) {
		return {
			body: padVttToExactBytes(best.candidate, targetByteLen),
			tier: 3,
			contentBytes: best.bytes,
			fitted: true,
		};
	}

	const fallback = stringifyVtt(parsed, tiers[2]);
	return {
		body: fallback,
		tier: -1,
		contentBytes: utf8ByteLength(fallback),
		fitted: false,
	};
}

// ==== src/core/translators/fallback.mjs ====
/**
 * HTTP client adapter (Shadowrocket `$httpClient` + Node.js `fetch`)
 * and zero-key free fallback translator (Google iOS Mobile POST -> Bing Web Translator).
 */

const FALLBACK_LANG_MAP = {
	Google: {
		AUTO: "auto",
		EN: "en",
		"EN-US": "en",
		"EN-GB": "en",
		JA: "ja",
		KO: "ko",
		ES: "es",
		FR: "fr",
		DE: "de",
		IT: "it",
		PT: "pt",
		RU: "ru",
		ZH: "zh-CN",
		"ZH-HANS": "zh-CN",
		"ZH-HANT": "zh-TW",
		"ZH-HK": "zh-TW",
	},
	Microsoft: {
		AUTO: "",
		EN: "en",
		"EN-US": "en",
		"EN-GB": "en",
		JA: "ja",
		KO: "ko",
		ES: "es",
		FR: "fr",
		DE: "de",
		IT: "it",
		PT: "pt",
		RU: "ru",
		ZH: "zh-Hans",
		"ZH-HANS": "zh-Hans",
		"ZH-HANT": "zh-Hant",
		"ZH-HK": "yue",
	},
};

function fallbackMapLang(group, code) {
	const upper = String(code || "AUTO").toUpperCase();
	const table = FALLBACK_LANG_MAP[group] || FALLBACK_LANG_MAP.Google;
	return table[upper] ?? table[upper.split(/[-_]/)[0]] ?? (upper === "AUTO" ? (group === "Google" ? "auto" : "") : upper.toLowerCase());
}

/**
 * Default HTTP adapter supporting both Shadowrocket `$httpClient` and Node.js `fetch`.
 */
function defaultHttpRequest(options) {
	const method = (options.method || "GET").toUpperCase();
	if (typeof $httpClient !== "undefined") {
		return new Promise((resolve, reject) => {
			const fn = method === "POST" ? $httpClient.post : $httpClient.get;
			const reqOpts = {
				url: options.url,
				headers: options.headers || {},
				timeout: options.timeout || 15,
			};
			if (method === "POST" && options.body !== undefined) {
				reqOpts.body = options.body;
			}
			fn.call($httpClient, reqOpts, (err, resp, data) => {
				if (err) return reject(new Error(String(err)));
				resolve({
					status: resp?.status || resp?.statusCode || 200,
					headers: resp?.headers || {},
					body: typeof data === "string" ? data : resp?.body || "",
				});
			});
		});
	}

	const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
	const timeoutMs = (options.timeout || 25) * 1000;
	const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

	return fetch(options.url, {
		method,
		headers: options.headers,
		body: method === "POST" ? options.body : undefined,
		signal: controller ? controller.signal : undefined,
	})
		.then(async resp => ({
			status: resp.status,
			headers: Object.fromEntries(resp.headers.entries()),
			body: await resp.text(),
		}))
		.finally(() => {
			if (timer) clearTimeout(timer);
		});
}

const FALLBACK_INLINE_BR = " ⟪BR⟫ ";
const FALLBACK_GOOGLE_COOLDOWN_KEY = "@DualSubs.Netflix.Gemini.GoogleCooldown";
const FALLBACK_BING_TOKEN_KEY = "@DualSubs.Netflix.Gemini.BingToken";

let fallbackGoogleCooldownUntil = 0;
let fallbackBingAuth = { ig: "", key: "", token: "", host: "www.bing.com", expiresAt: 0 };
let fallbackBingPromise = null;

function fallbackEncodeLine(line) {
	const raw = String(line ?? "").trim();
	return raw ? raw.replace(/\r?\n/g, FALLBACK_INLINE_BR) : "\u200b";
}

function fallbackDecodeLine(line) {
	return String(line ?? "")
		.replace(/\u200b/g, "")
		.replace(/\s*⟪\s*BR\s*⟫\s*/gi, "\n")
		.trim();
}

function fallbackIsGoogleInCooldown() {
	const now = Date.now();
	if (fallbackGoogleCooldownUntil > now) return true;
	try {
		if (typeof $persistentStore !== "undefined" && $persistentStore.read) {
			const val = Number($persistentStore.read(FALLBACK_GOOGLE_COOLDOWN_KEY) || 0);
			if (val > now) {
				fallbackGoogleCooldownUntil = val;
				return true;
			}
		}
	} catch (_) {}
	return false;
}

function fallbackTriggerGoogleCooldown(ms = 3 * 60 * 1000) {
	fallbackGoogleCooldownUntil = Date.now() + ms;
	try {
		if (typeof $persistentStore !== "undefined" && $persistentStore.write) {
			$persistentStore.write(String(fallbackGoogleCooldownUntil), FALLBACK_GOOGLE_COOLDOWN_KEY);
		}
	} catch (_) {}
}

function resetFallbackState() {
	fallbackGoogleCooldownUntil = 0;
	fallbackBingAuth = { ig: "", key: "", token: "", host: "www.bing.com", expiresAt: 0 };
	fallbackBingPromise = null;
}

async function fallbackTranslateGoogleChunk(texts, source, target, httpRequest) {
	const sl = fallbackMapLang("Google", source);
	const tl = fallbackMapLang("Google", target);
	const joined = texts.map(fallbackEncodeLine).join("\n");

	const endpoints = [
		{
			url: `https://translate.google.com/translate_a/single?client=at&dt=t&dj=1&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&ie=UTF-8&oe=UTF-8`,
			ua: "GoogleTranslate/6.29.59279 (iPhone; iOS 15.4; en; iPhone14,2)",
		},
		{
			url: `https://translate.google.com/translate_a/single?client=it&dt=t&dj=1&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&ie=UTF-8&oe=UTF-8`,
			ua: "GoogleTranslate/6.29.59279 (iPhone; iOS 15.4; en; iPhone14,2)",
		},
		{
			url: `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t`,
			ua: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
		},
	];

	let lastStatus = 0;
	let all429 = true;
	for (const ep of endpoints) {
		try {
			const resp = await httpRequest({
				method: "POST",
				url: ep.url,
				headers: {
					"Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
					"User-Agent": ep.ua,
					Accept: "*/*",
				},
				body: `q=${encodeURIComponent(joined)}`,
				timeout: 8,
			});
			lastStatus = resp.status;
			if (resp.status !== 429) all429 = false;
			if (resp.status >= 200 && resp.status < 300 && resp.body) {
				const parsed = JSON.parse(resp.body);
				let merged = "";
				if (Array.isArray(parsed?.sentences)) {
					merged = parsed.sentences.map(s => s?.trans || "").join("");
				} else if (Array.isArray(parsed) && Array.isArray(parsed[0])) {
					merged = parsed[0].map(seg => (Array.isArray(seg) ? seg[0] || "" : "")).join("");
				}
				if (merged) {
					const lines = merged.split(/\r?\n/);
					if (lines.length >= texts.length) {
						return lines.slice(0, texts.length).map(fallbackDecodeLine);
					}
				}
			}
		} catch (_) {
			all429 = false;
		}
	}

	const err = new Error(`Google fallback failed (status=${lastStatus})`);
	err.status = all429 && lastStatus === 429 ? 429 : lastStatus;
	throw err;
}

async function fallbackGetBingAuth(httpRequest, forceRefresh = false) {
	const now = Date.now();
	if (!forceRefresh && fallbackBingAuth.token && fallbackBingAuth.expiresAt > now + 15000) {
		return fallbackBingAuth;
	}
	if (!forceRefresh) {
		try {
			if (typeof $persistentStore !== "undefined" && $persistentStore.read) {
				const raw = $persistentStore.read(FALLBACK_BING_TOKEN_KEY);
				if (raw) {
					const obj = JSON.parse(raw);
					if (obj.token && obj.ig && obj.key && obj.expiresAt > now + 15000) {
						fallbackBingAuth = obj;
						return obj;
					}
				}
			}
		} catch (_) {}
	}

	if (fallbackBingPromise) return fallbackBingPromise;
	fallbackBingPromise = (async () => {
		const hosts = ["www.bing.com", "cn.bing.com"];
		let lastErr = null;
		for (const host of hosts) {
			try {
				const resp = await httpRequest({
					method: "GET",
					url: `https://${host}/translator`,
					headers: {
						"User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
						Accept: "text/html,application/xhtml+xml",
					},
					timeout: 8,
				});
				if (resp.status >= 200 && resp.status < 300 && resp.body) {
					const ig = resp.body.match(/IG:"([^"]+)"/)?.[1];
					const params = resp.body.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)"/);
					if (ig && params) {
						fallbackBingAuth = {
							ig,
							key: params[1],
							token: params[2],
							host,
							expiresAt: Date.now() + 25 * 60 * 1000,
						};
						try {
							if (typeof $persistentStore !== "undefined" && $persistentStore.write) {
								$persistentStore.write(JSON.stringify(fallbackBingAuth), FALLBACK_BING_TOKEN_KEY);
							}
						} catch (_) {}
						return fallbackBingAuth;
					}
				}
			} catch (e) {
				lastErr = e;
			}
		}
		throw lastErr || new Error("Bing fallback auth failed");
	})().finally(() => {
		fallbackBingPromise = null;
	});
	return fallbackBingPromise;
}

async function fallbackTranslateBingChunk(texts, source, target, httpRequest) {
	const from = fallbackMapLang("Microsoft", source) || "auto-detect";
	const to = fallbackMapLang("Microsoft", target) || "zh-Hans";
	const encoded = texts.map(fallbackEncodeLine);

	const subBatches = [];
	let cur = [];
	let curLen = 0;
	for (const line of encoded) {
		if (cur.length > 0 && curLen + line.length + 1 > 750) {
			subBatches.push(cur);
			cur = [];
			curLen = 0;
		}
		cur.push(line);
		curLen += line.length + 1;
	}
	if (cur.length > 0) subBatches.push(cur);

	const out = [];
	for (const sub of subBatches) {
		const joined = sub.join("\n");
		let auth = await fallbackGetBingAuth(httpRequest, false);
		let resp = await httpRequest({
			method: "POST",
			url: `https://${auth.host}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(auth.ig)}&IID=translator.5028.1`,
			headers: {
				"Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
				"User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
				Referer: `https://${auth.host}/translator`,
			},
			body: `&fromLang=${encodeURIComponent(from)}&text=${encodeURIComponent(joined)}&to=${encodeURIComponent(to)}&token=${encodeURIComponent(auth.token)}&key=${encodeURIComponent(auth.key)}`,
			timeout: 10,
		});

		let parsed = null;
		try {
			parsed = JSON.parse(resp.body || "null");
		} catch (_) {}

		if (!Array.isArray(parsed) || !parsed[0]?.translations?.[0]?.text) {
			auth = await fallbackGetBingAuth(httpRequest, true);
			resp = await httpRequest({
				method: "POST",
				url: `https://${auth.host}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(auth.ig)}&IID=translator.5028.1`,
				headers: {
					"Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
					"User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
					Referer: `https://${auth.host}/translator`,
				},
				body: `&fromLang=${encodeURIComponent(from)}&text=${encodeURIComponent(joined)}&to=${encodeURIComponent(to)}&token=${encodeURIComponent(auth.token)}&key=${encodeURIComponent(auth.key)}`,
				timeout: 10,
			});
			parsed = JSON.parse(resp.body || "null");
		}

		if (!Array.isArray(parsed) || !parsed[0]?.translations?.[0]?.text) {
			throw new Error(`Bing fallback failed (status=${resp.status})`);
		}

		const translatedLines = parsed[0].translations[0].text.split(/\r?\n/).map(fallbackDecodeLine);
		for (let k = 0; k < sub.length; k++) {
			out.push(translatedLines[k] ?? "");
		}
	}
	return out;
}

/**
 * Translate a slice of lines using free Google mobile POST with automatic Bing fallback.
 */
async function translateLinesFreeFallback(texts, { source = "AUTO", target = "ZH", httpRequest = defaultHttpRequest, log = () => {} } = {}) {
	if (!Array.isArray(texts) || texts.length === 0) return [];

	// Split into <= 40 lines / <= 1700 chars chunks for Google/Bing
	const chunks = [];
	let cur = [];
	let curChars = 0;
	for (let i = 0; i < texts.length; i++) {
		const raw = String(texts[i] ?? "").trim();
		const cost = raw.length + 1;
		if (cur.length > 0 && (cur.length >= 40 || curChars + cost > 1700)) {
			chunks.push(cur);
			cur = [];
			curChars = 0;
		}
		cur.push({ idx: i, text: raw });
		curChars += cost;
	}
	if (cur.length > 0) chunks.push(cur);

	const results = new Array(texts.length).fill("");
	for (const chunk of chunks) {
		const chunkTexts = chunk.map(c => c.text);
		let out = null;
		if (!fallbackIsGoogleInCooldown()) {
			try {
				out = await fallbackTranslateGoogleChunk(chunkTexts, source, target, httpRequest);
			} catch (err) {
				if (err?.status === 429) fallbackTriggerGoogleCooldown();
				log(`[Fallback] Google failed (${err.message}), trying Bing`);
			}
		}
		if (!out) {
			try {
				out = await fallbackTranslateBingChunk(chunkTexts, source, target, httpRequest);
			} catch (err) {
				log(`[Fallback] Bing failed (${err.message})`);
			}
		}
		if (out) {
			for (let j = 0; j < chunk.length; j++) {
				results[chunk[j].idx] = out[j] || "";
			}
		}
	}
	return results;
}

// ==== src/core/translators/gemini.mjs ====
/**
 * Google AI Studio (Gemini / Gemma) Subtitle Translator.
 *
 * Shared across Netflix (App + Web) and Apple TV (Native App):
 * - Ultra-compact indexed-line wire protocol (`0|translation`) cutting output tokens ~45%.
 * - `safetySettings: BLOCK_NONE` across all 4 harm categories so drama/crime/R-rated dialogue is never dropped.
 * - Automatic `thinkingConfig` compatibility across Gemini 3.x/4.x, Gemini 2.5, and Gemma.
 */

const GEMINI_SAFETY_SETTINGS = [
	{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_NONE" },
	{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_NONE" },
	{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_NONE" },
	{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
];

const GEMINI_INLINE_NL = " ⏎ ";

const GEMINI_TARGET_LABELS = {
	ZH: "Simplified Chinese (简体中文)",
	"ZH-HANS": "Simplified Chinese (简体中文)",
	"ZH-CN": "Simplified Chinese (简体中文)",
	"ZH-HANT": "Traditional Chinese (繁體中文)",
	"ZH-TW": "Traditional Chinese (繁體中文)",
	"ZH-HK": "Traditional Chinese (繁體中文，香港用语)",
	EN: "English",
	JA: "Japanese (日本語)",
	KO: "Korean (한국어)",
};

const GEMINI_PRICE_TABLE = [
	{ match: /flash-lite/i, inputPer1M: 0.3, outputPer1M: 2.5 },
	{ match: /hydrogen/i, inputPer1M: 1.5, outputPer1M: 7.5 },
	{ match: /3\.8-flash|3-flash|2\.5-flash/i, inputPer1M: 0.75, outputPer1M: 3.75 },
	{ match: /gemma/i, inputPer1M: 0.2, outputPer1M: 1.0 },
];

function estimateGeminiCostUsd(model, promptTokens = 0, outputTokens = 0, thoughtTokens = 0) {
	const row = GEMINI_PRICE_TABLE.find(p => p.match.test(String(model || ""))) || { inputPer1M: 0.3, outputPer1M: 2.5 };
	const totalOut = Number(outputTokens || 0) + Number(thoughtTokens || 0);
	return (Number(promptTokens || 0) / 1e6) * row.inputPer1M + (totalOut / 1e6) * row.outputPer1M;
}

function buildSubtitleSystemPrompt({ target = "ZH", source = "AUTO", style = "natural" } = {}) {
	const targetLabel = GEMINI_TARGET_LABELS[String(target || "ZH").toUpperCase()] || target;
	const sourceHint = source && String(source).toUpperCase() !== "AUTO" ? `from ${source} ` : "";
	const styleLine =
		style === "literal"
			? "Stay faithful to the original wording while remaining clear and natural."
			: "Translate naturally like a top professional film/TV subtitle translator (影视字幕组水准): capture tone, slang, sarcasm, profanity, and spoken rhythm authentically instead of stiff literal translation.";

	return [
		`You are a professional streaming film & TV subtitle translator translating ${sourceHint}into ${targetLabel}.`,
		styleLine,
		"Strict format rules:",
		"1. Input lines are formatted as `index|source`. Output ONLY `index|translation` lines with the EXACT same count and indices (0 to N-1). Never merge, skip, split, or add commentary.",
		"2. Output ONLY the translated text after `|` — NEVER repeat, echo, or keep the original source text before or after the translation.",
		"3. Use surrounding lines for context (pronouns, gender, tone, recurring names, split sentences).",
		"4. Keep translations concise for subtitle reading; translate sound cues like `[sighs]` concisely (e.g. `[叹气]`). Keep `⏎` only to mark a line break within one translated cue.",
		"5. If a line is pure symbols/music (e.g. `♪♪`), return `index|♪♪` as-is.",
	].join("\n");
}

function geminiEncodeIndexedPayload(texts) {
	return texts
		.map((s, idx) => {
			const clean = String(s ?? "")
				.trim()
				.replace(/\r?\n/g, GEMINI_INLINE_NL);
			return `${idx}|${clean}`;
		})
		.join("\n");
}

function geminiDecodeLine(str) {
	return String(str ?? "")
		.replace(/\s*[|｜]\s*$/, "")
		.replace(/\s*⏎\s*/g, "\n")
		.trim();
}

function geminiBuildThinkingConfig(model, thinkingLevel) {
	const m = String(model || "").toLowerCase();
	const level = String(thinkingLevel || "minimal").toLowerCase();

	if (m.startsWith("gemma")) return null;
	if (level === "off" || level === "none") {
		if (m.includes("gemini-2.5")) return { thinkingBudget: 0 };
		return null;
	}
	if (m.includes("gemini-2.5")) {
		return { thinkingBudget: level === "minimal" ? 0 : level === "low" ? 256 : 1024 };
	}
	if (["minimal", "low", "medium", "high"].includes(level)) {
		return { thinkingLevel: level };
	}
	return { thinkingLevel: "minimal" };
}

function buildGeminiRequestBody(
	texts,
	{ model = "gemini-3.5-flash-lite", source = "AUTO", target = "ZH", style = "natural", thinkingLevel = "minimal", includeThinkingConfig = true } = {},
) {
	const indexedInput = geminiEncodeIndexedPayload(texts);
	const systemPrompt = buildSubtitleSystemPrompt({ target, source, style });
	const generationConfig = {
		temperature: 0.25,
	};

	if (includeThinkingConfig) {
		const tc = geminiBuildThinkingConfig(model, thinkingLevel);
		if (tc) generationConfig.thinkingConfig = tc;
	}

	const isLegacyGemma = /^gemma-[123]\b/i.test(String(model || ""));
	if (isLegacyGemma) {
		return {
			contents: [
				{
					role: "user",
					parts: [{ text: `${systemPrompt}\n\nInput:\n${indexedInput}` }],
				},
			],
			generationConfig,
			safetySettings: GEMINI_SAFETY_SETTINGS,
		};
	}

	return {
		systemInstruction: {
			parts: [{ text: systemPrompt }],
		},
		contents: [
			{
				role: "user",
				parts: [{ text: indexedInput }],
			},
		],
		generationConfig,
		safetySettings: GEMINI_SAFETY_SETTINGS,
	};
}

function geminiNormalizeCompare(str) {
	return String(str || "")
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
}

/**
 * Guard against occasional LLM bilingual echo (e.g. returning `Original English\n中文翻译`
 * when only `中文翻译` was requested), which would otherwise display double English in bilingual mode.
 */
function stripEchoedSourcePrefix(sourceText, translatedText, target = "ZH") {
	const raw = String(translatedText || "").trim();
	if (!raw || !/^(?:zh|cmn|yue)\b/i.test(String(target || "ZH"))) return raw;
	const lines = raw
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(Boolean);
	if (lines.length < 2) return raw;

	const srcLines = String(sourceText || "")
		.split(/\r?\n/)
		.map(l => l.trim())
		.filter(Boolean);
	const srcNorm = geminiNormalizeCompare(sourceText);
	if (!srcNorm) return raw;

	// Case 1: First N lines echo all source lines verbatim, followed by Chinese translation lines
	if (lines.length > srcLines.length) {
		const prefixNorm = geminiNormalizeCompare(lines.slice(0, srcLines.length).join(" "));
		const rest = lines.slice(srcLines.length).join("\n");
		if (prefixNorm === srcNorm && /[\u4e00-\u9fff]/.test(rest)) {
			return rest;
		}
	}

	// Case 2: First line echoes the entire source text, followed by Chinese translation
	const firstNorm = geminiNormalizeCompare(lines[0]);
	const tail = lines.slice(1).join("\n");
	if (firstNorm === srcNorm && /[\u4e00-\u9fff]/.test(tail)) {
		return tail;
	}

	// Case 3: Leading pure-ASCII line(s) matching source words before Chinese lines
	let drop = 0;
	while (drop < lines.length - 1 && !/[\u4e00-\u9fff]/.test(lines[drop])) {
		const ln = geminiNormalizeCompare(lines[drop]);
		if (ln && srcNorm.includes(ln)) drop++;
		else break;
	}
	if (drop > 0) {
		const cleaned = lines.slice(drop).join("\n");
		if (/[\u4e00-\u9fff]/.test(cleaned)) return cleaned;
	}

	return raw;
}

function parseGeminiTranslationResponse(rawJsonBody, expectedCount, { sourceTexts = null, target = "ZH" } = {}) {
	const parsed = typeof rawJsonBody === "string" ? JSON.parse(rawJsonBody) : rawJsonBody;
	const candidate = parsed?.candidates?.[0];
	const finishReason = candidate?.finishReason || "";

	const parts = candidate?.content?.parts || [];
	const text = parts
		.filter(p => p && typeof p.text === "string" && !p.thought)
		.map(p => p.text)
		.join("")
		.trim();

	const usage = parsed?.usageMetadata || {};
	const usageStats = {
		promptTokens: Number(usage.promptTokenCount || 0),
		outputTokens: Number(usage.candidatesTokenCount || 0),
		thoughtTokens: Number(usage.thoughtsTokenCount || 0),
		totalTokens: Number(usage.totalTokenCount || 0),
	};

	if (!text) {
		const blockReason = parsed?.promptFeedback?.blockReason || finishReason || "EMPTY_CANDIDATE";
		const err = new Error(`Gemini returned empty content (${blockReason})`);
		err.blockReason = blockReason;
		throw err;
	}

	let cleaned = text;
	const fenceMatch = cleaned.match(/```(?:\w+)?\s*([\s\S]*?)```/);
	if (fenceMatch) cleaned = fenceMatch[1].trim();

	const translations = new Array(expectedCount).fill("");
	let matchedCount = 0;

	for (const line of cleaned.split(/\r?\n/)) {
		const m = line.match(/^\s*(\d+)\s*[|｜]\s*(.*)$/);
		if (!m) continue;
		const idx = Number(m[1]);
		const val = geminiDecodeLine(m[2]);
		if (Number.isInteger(idx) && idx >= 0 && idx < expectedCount && val) {
			translations[idx] = val;
			matchedCount++;
		}
	}

	if (matchedCount === 0 && cleaned.includes("[") && cleaned.includes("]")) {
		try {
			const arr = JSON.parse(cleaned.slice(cleaned.indexOf("["), cleaned.lastIndexOf("]") + 1));
			if (Array.isArray(arr)) {
				for (const item of arr) {
					if (!item || typeof item !== "object") continue;
					const idx = Number(item.i);
					const val = typeof item.t === "string" ? geminiDecodeLine(item.t) : "";
					if (Number.isInteger(idx) && idx >= 0 && idx < expectedCount && val) {
						translations[idx] = val;
						matchedCount++;
					}
				}
			}
		} catch (_) {}
	}

	if (matchedCount === 0) {
		throw new Error("Gemini output did not match indexed line format");
	}

	if (Array.isArray(sourceTexts)) {
		for (let i = 0; i < expectedCount; i++) {
			if (translations[i] && sourceTexts[i]) {
				translations[i] = stripEchoedSourcePrefix(sourceTexts[i], translations[i], target);
			}
		}
	}

	const missingIndices = [];
	for (let i = 0; i < expectedCount; i++) {
		if (!translations[i]) missingIndices.push(i);
	}

	return {
		translations,
		missingIndices,
		finishReason,
		usage: usageStats,
	};
}

async function translateBatchGemini(
	texts,
	{
		apiKey,
		model = "gemini-3.5-flash-lite",
		apiBase = "https://generativelanguage.googleapis.com/v1beta",
		source = "AUTO",
		target = "ZH",
		style = "natural",
		thinkingLevel = "minimal",
		timeout = 10,
		deadlineMs = 0,
		httpRequest = defaultHttpRequest,
	} = {},
) {
	if (!apiKey) {
		const err = new Error("Missing Gemini API key");
		err.nonRetryable = true;
		throw err;
	}

	const cleanModel = String(model || "gemini-3.5-flash-lite").replace(/^models\//, "");
	const url = `${apiBase.replace(/\/+$/, "")}/models/${encodeURIComponent(cleanModel)}:generateContent`;
	const headers = {
		"Content-Type": "application/json; charset=utf-8",
		"x-goog-api-key": apiKey,
	};

	const execute = async includeThinkingConfig => {
		const payload = buildGeminiRequestBody(texts, {
			model: cleanModel,
			source,
			target,
			style,
			thinkingLevel,
			includeThinkingConfig,
		});
		const reqPromise = httpRequest({
			method: "POST",
			url,
			headers,
			body: JSON.stringify(payload),
			timeout,
		});
		if (deadlineMs > 0) {
			let timer;
			const timeoutPromise = new Promise((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Gemini batch deadline (${deadlineMs}ms)`)), deadlineMs);
			});
			return Promise.race([reqPromise, timeoutPromise]).finally(() => clearTimeout(timer));
		}
		return reqPromise;
	};

	let resp = await execute(true);

	if (resp.status === 400 && typeof resp.body === "string" && /thinking|Developer instruction/i.test(resp.body)) {
		resp = await execute(false);
	}

	if (resp.status < 200 || resp.status >= 300) {
		let detail = "";
		try {
			const errJson = JSON.parse(resp.body || "{}");
			detail = errJson?.error?.message || "";
		} catch (_) {
			detail = String(resp.body || "").slice(0, 160);
		}
		const err = new Error(`Gemini API HTTP ${resp.status}${detail ? `: ${detail}` : ""}`);
		err.status = resp.status;
		if (resp.status === 400 || resp.status === 401 || resp.status === 403 || resp.status === 404) {
			err.nonRetryable = true;
		}
		throw err;
	}

	return parseGeminiTranslationResponse(resp.body, texts.length, { sourceTexts: texts, target });
}

// ==== src/core/translators/index.mjs ====
/**
 * Subtitle Translation Orchestrator (Gemini AI Primary + Free Google/Bing Fallback).
 *
 * Shared across Netflix (App 206 + Web TTML) and Apple TV (single-file movie VTT + 60s series segments):
 * - Compact `index|translation` batches cut output tokens ~45%.
 * - Single-wave HTTP/2 parallelization for full-length episodes/movies (>350 cues)
 *   with configurable long-tail JS deadline guard (`largeEpisodeDeadlineMs`: 5500ms Netflix Web, 9500ms Apple TV).
 * - Repairs any rare missing indices or straggler batch via free Google/Bing fallback when enabled.
 */


function chunkCuesForGemini(lines, { maxLines = 60, maxChars = 4800 } = {}) {
	const batches = [];
	let current = [];
	let currentChars = 0;

	for (let i = 0; i < lines.length; i++) {
		const text = String(lines[i] ?? "").trim();
		const cost = text.length + 5;
		if (current.length > 0 && (current.length >= maxLines || currentChars + cost > maxChars)) {
			batches.push(current);
			current = [];
			currentChars = 0;
		}
		current.push({ index: i, text });
		currentChars += cost;
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

async function translateLinesWithGemini(
	lines,
	{
		apiKey = "",
		model = "gemini-3.5-flash-lite",
		apiBase = "https://generativelanguage.googleapis.com/v1beta",
		source = "AUTO",
		target = "ZH",
		style = "natural",
		thinkingLevel = "minimal",
		batchSize = 60,
		maxChars = 4800,
		concurrency = 8,
		timeout = 10,
		largeEpisodeDeadlineMs = 5500,
		fallbackToFree = true,
		httpRequest = defaultHttpRequest,
		log = () => {},
	} = {},
) {
	const emptyStats = {
		provider: "none",
		model,
		batches: 0,
		geminiCues: 0,
		fallbackCues: 0,
		failedCues: 0,
		promptTokens: 0,
		outputTokens: 0,
		thoughtTokens: 0,
		totalTokens: 0,
		estimatedCostUsd: 0,
		errors: [],
	};

	if (!Array.isArray(lines) || lines.length === 0) {
		return { translations: [], stats: emptyStats };
	}

	if (!apiKey) {
		log("[Gemini] No API key configured in module arguments; falling back to free translator.");
		if (!fallbackToFree) {
			return {
				translations: new Array(lines.length).fill(""),
				stats: { ...emptyStats, provider: "unconfigured", failedCues: lines.length },
			};
		}
		const fallbackRes = await translateLinesFreeFallback(lines, { source, target, httpRequest, log });
		const filled = fallbackRes.filter(Boolean).length;
		return {
			translations: fallbackRes,
			stats: {
				...emptyStats,
				provider: "free-fallback",
				fallbackCues: filled,
				failedCues: lines.length - filled,
			},
		};
	}

	const isLargeEpisode = lines.length > 350;
	const targetWaveCount = lines.length > 1400 ? 20 : 16;
	const effectiveBatchSize = isLargeEpisode ? Math.min(110, Math.max(55, Math.ceil(lines.length / targetWaveCount))) : batchSize;
	const effectiveMaxChars = isLargeEpisode ? Math.max(maxChars, 6200) : maxChars;
	const batches = chunkCuesForGemini(lines, { maxLines: effectiveBatchSize, maxChars: effectiveMaxChars });
	const results = new Array(lines.length).fill("");
	const stats = {
		provider: "gemini",
		model,
		batches: batches.length,
		geminiCues: 0,
		fallbackCues: 0,
		failedCues: 0,
		promptTokens: 0,
		outputTokens: 0,
		thoughtTokens: 0,
		totalTokens: 0,
		estimatedCostUsd: 0,
		errors: [],
	};

	const targetConcurrency = isLargeEpisode ? Math.max(concurrency, Math.min(20, batches.length)) : concurrency;
	const workerCount = Math.min(Math.max(1, targetConcurrency), batches.length);
	const batchDeadlineMs = isLargeEpisode && fallbackToFree ? largeEpisodeDeadlineMs : 0;
	const batchTimeoutSec = batchDeadlineMs > 0 ? Math.min(timeout, Math.ceil(batchDeadlineMs / 1000) + 1) : timeout;
	const startTime = Date.now();
	const retryCutoffMs = 4000;

	let nextIdx = 0;
	let fatalAuthError = false;

	async function runWorker() {
		while (nextIdx < batches.length) {
			const bIdx = nextIdx++;
			const batch = batches[bIdx];
			const batchTexts = batch.map(item => item.text);

			let geminiResult = null;
			if (!fatalAuthError) {
				const maxAttempts = isLargeEpisode && fallbackToFree ? 1 : 2;
				for (let attempt = 0; attempt < maxAttempts; attempt++) {
					try {
						geminiResult = await translateBatchGemini(batchTexts, {
							apiKey,
							model,
							apiBase,
							source,
							target,
							style,
							thinkingLevel,
							timeout: batchTimeoutSec,
							deadlineMs: batchDeadlineMs,
							httpRequest,
						});
						break;
					} catch (err) {
						const errMsg = `b#${bIdx}: ${err.message}`;
						if (stats.errors.length < 5) stats.errors.push(errMsg);
						log(`[Gemini] batch#${bIdx} attempt#${attempt + 1} failed: ${err.message}`);
						if (err?.status === 401 || err?.status === 403 || err?.status === 404) {
							fatalAuthError = true;
							break;
						}
						if (err?.nonRetryable || attempt + 1 >= maxAttempts || Date.now() - startTime > retryCutoffMs) break;
						await new Promise(r => setTimeout(r, 200));
					}
				}
			}

			if (geminiResult) {
				stats.promptTokens += geminiResult.usage.promptTokens;
				stats.outputTokens += geminiResult.usage.outputTokens;
				stats.thoughtTokens += geminiResult.usage.thoughtTokens;
				stats.totalTokens += geminiResult.usage.totalTokens;

				for (let j = 0; j < batch.length; j++) {
					if (geminiResult.translations[j]) {
						results[batch[j].index] = geminiResult.translations[j];
						stats.geminiCues++;
					}
				}

				if (geminiResult.missingIndices.length > 0 && fallbackToFree) {
					const missingTexts = geminiResult.missingIndices.map(m => batch[m].text);
					log(`[Gemini] batch#${bIdx} missing ${missingTexts.length}/${batch.length} cues -> repairing via free fallback`);
					const repaired = await translateLinesFreeFallback(missingTexts, { source, target, httpRequest, log });
					for (let k = 0; k < geminiResult.missingIndices.length; k++) {
						const localIdx = geminiResult.missingIndices[k];
						if (repaired[k]) {
							results[batch[localIdx].index] = repaired[k];
							stats.fallbackCues++;
						}
					}
				}
			} else if (fallbackToFree) {
				log(`[Gemini] batch#${bIdx} falling back to free translator (${batchTexts.length} cues)`);
				const fallbackOut = await translateLinesFreeFallback(batchTexts, { source, target, httpRequest, log });
				for (let j = 0; j < batch.length; j++) {
					if (fallbackOut[j]) {
						results[batch[j].index] = fallbackOut[j];
						stats.fallbackCues++;
					}
				}
			}
		}
	}

	const workers = [];
	for (let w = 0; w < workerCount; w++) workers.push(runWorker());
	await Promise.all(workers);

	stats.failedCues = lines.length - stats.geminiCues - stats.fallbackCues;
	if (stats.geminiCues === 0 && stats.fallbackCues > 0) {
		stats.provider = "free-fallback";
	} else if (stats.geminiCues > 0 && stats.fallbackCues > 0) {
		stats.provider = "gemini+fallback";
	}
	stats.estimatedCostUsd = estimateGeminiCostUsd(model, stats.promptTokens, stats.outputTokens, stats.thoughtTokens);

	return { translations: results, stats };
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

// ==== src/platforms/appletv/vttcache.mjs ====
/**
 * Bounded stable-asset VTT cache in Shadowrocket `$persistentStore`.
 *
 * Why this matters:
 *   AVPlayer routinely re-fetches the same single-file movie `.webvtt` 2-3 times within
 *   the first 30 seconds (pathway switches ap/fa/ak, adaptive bitrate shifts, scrubbing).
 *   Keying by canonical filename (host- and token-agnostic) + ByteRange + render settings
 *   turns repeat fetches into <2ms free cache hits, cutting Gemini API cost by ~67%+.
 */
const VTT_CACHE_INDEX_KEY = "@DualSubs.AppleTV.VttCache.Index";
const VTT_CACHE_SLOT_PREFIX = "@DualSubs.AppleTV.VttCache.S";
const VTT_CACHE_MAX_TOTAL_CHARS = 550000;
const VTT_CACHE_MAX_SINGLE_CHARS = 400000;
const VTT_CACHE_MAX_SLOTS = 20;

function buildAppleTvVttCacheKey({ sourceUrl, br = "", settings = {}, effectiveShowOnly = false }) {
	const cleanPath = String(sourceUrl || "").split("?")[0].split("#")[0];
	const filename = decodeURIComponent(cleanPath.slice(cleanPath.lastIndexOf("/") + 1) || cleanPath);
	const targetLang = String((settings.Languages && settings.Languages[1]) || "ZH").toUpperCase();
	const pos = settings.Position || "Forward";
	const model = settings.GeminiModel || "gemini-3.5-flash-lite";
	const style = settings.Style || "natural";
	return `${filename}|${br || ""}|${targetLang}|${effectiveShowOnly ? "1" : "0"}|${pos}|${model}|${style}`;
}

function readIndex(store) {
	try {
		const raw = store.read(VTT_CACHE_INDEX_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed : [];
	} catch (_) {
		return [];
	}
}

function writeIndex(store, entries) {
	try {
		store.write(JSON.stringify(entries), VTT_CACHE_INDEX_KEY);
	} catch (_) {}
}

function readAppleTvVttCache(cacheKey, store = typeof $persistentStore !== "undefined" ? $persistentStore : null) {
	if (!store || !cacheKey) return null;
	try {
		const entries = readIndex(store);
		const hit = entries.find(e => e && e.key === cacheKey);
		if (!hit) return null;
		const body = store.read(`${VTT_CACHE_SLOT_PREFIX}${hit.slot}`);
		if (typeof body === "string" && body.length > 0) {
			return body;
		}
	} catch (_) {}
	return null;
}

function writeAppleTvVttCache(cacheKey, body, store = typeof $persistentStore !== "undefined" ? $persistentStore : null) {
	if (!store || !cacheKey || typeof body !== "string" || body.length === 0) return false;
	if (body.length > VTT_CACHE_MAX_SINGLE_CHARS) return false;

	try {
		let entries = readIndex(store).filter(e => e && typeof e.slot === "number" && e.key);

		// Reuse existing slot if key already cached
		const existingIdx = entries.findIndex(e => e.key === cacheKey);
		let slot;
		if (existingIdx !== -1) {
			slot = entries[existingIdx].slot;
			entries.splice(existingIdx, 1);
		} else {
			// Evict oldest entries while over byte budget or slot cap
			let totalChars = entries.reduce((sum, e) => sum + (Number(e.chars) || 0), 0);
			const freedSlots = [];
			while (entries.length > 0 && (totalChars + body.length > VTT_CACHE_MAX_TOTAL_CHARS || entries.length >= VTT_CACHE_MAX_SLOTS)) {
				const oldest = entries.shift();
				totalChars -= Number(oldest.chars) || 0;
				freedSlots.push(oldest.slot);
				try {
					store.write("", `${VTT_CACHE_SLOT_PREFIX}${oldest.slot}`);
				} catch (_) {}
			}

			if (freedSlots.length > 0) {
				slot = freedSlots[0];
			} else {
				const used = new Set(entries.map(e => e.slot));
				slot = 0;
				while (used.has(slot) && slot < VTT_CACHE_MAX_SLOTS) slot++;
			}
		}

		store.write(body, `${VTT_CACHE_SLOT_PREFIX}${slot}`);
		entries.push({ slot, key: cacheKey, chars: body.length, ts: Date.now() });
		writeIndex(store, entries);
		return true;
	} catch (_) {
		return false;
	}
}

// ==== src/platforms/appletv/bridge.request.js ====
function filterUpstreamHeaders(reqHeaders, { rangeHeader = "" } = {}) {
	const out = {};
	for (const k of Object.keys(reqHeaders || {})) {
		if (/^(?:host|content-length|accept-encoding|range)$/i.test(k)) continue;
		out[k] = reqHeaders[k];
	}
	if (rangeHeader) out.Range = rangeHeader;
	return out;
}

function parseByteRangeToHttpRange(br) {
	const m = String(br || "").match(/^(\d+)@(\d+)$/);
	if (!m) return "";
	const len = Number(m[1]);
	const start = Number(m[2]);
	if (!Number.isFinite(len) || len <= 0 || !Number.isFinite(start) || start < 0) return "";
	return `bytes=${start}-${start + len - 1}`;
}

/**
 * Pure async processor for Apple TV WebVTT translation (exported for unit tests & runtime).
 */
async function translateAppleTvVtt({ vttBody, donorLang = "en", settings, httpRequest = defaultHttpRequest, log }) {
	if (typeof vttBody !== "string" || !vttBody.trim()) {
		return { modified: false, reason: "empty-vtt", body: vttBody || "" };
	}

	const hasBom = vttBody.charCodeAt(0) === 0xfeff;
	const cleanBody = hasBom ? stripBom(vttBody) : vttBody;
	const parsed = parseVtt(cleanBody);
	const texts = parsed.cues.map(c => c.plainText);

	if (texts.length === 0) {
		return { modified: false, reason: "zero-cues", body: vttBody };
	}

	const [sourceLang, targetLang] = settings.Languages || ["AUTO", "ZH"];
	if (settings.SkipChineseTrack && isChineseTarget(targetLang) && isAlreadyChineseTrack(texts)) {
		return { modified: false, reason: "already-chinese", body: vttBody };
	}

	const isEnglishDonor = isEnglishLangTag(donorLang);
	const effectiveShowOnly = isEnglishDonor ? Boolean(settings.ShowOnly) : true;
	const startMs = Date.now();

	const { translations, stats } = await translateLinesWithGemini(texts, {
		apiKey: settings.GeminiApiKey,
		model: settings.GeminiModel,
		apiBase: settings.GeminiApiBase,
		source: sourceLang,
		target: targetLang,
		style: settings.Style,
		thinkingLevel: settings.GeminiThinkingLevel,
		batchSize: settings.GeminiBatchSize,
		maxChars: settings.GeminiMaxChars,
		concurrency: settings.GeminiConcurrency,
		timeout: Math.max(settings.GeminiTimeout || 10, 12),
		largeEpisodeDeadlineMs: 9500,
		fallbackToFree: settings.FallbackToFree,
		httpRequest,
		log: msg => log.warn(msg),
	});

	let successCount = 0;
	for (let i = 0; i < parsed.cues.length; i++) {
		if (translations[i]) {
			parsed.cues[i].translatedText = translations[i];
			successCount++;
		}
	}

	if (successCount === 0) {
		return { modified: false, reason: "translation-empty", body: vttBody, stats };
	}

	let newBody = stringifyVtt(parsed, {
		ShowOnly: effectiveShowOnly,
		Position: settings.Position,
	});
	if (hasBom) newBody = `\uFEFF${newBody}`;

	return {
		modified: true,
		cuesCount: texts.length,
		translatedCount: successCount,
		elapsedMs: Date.now() - startMs,
		donorLang,
		effectiveShowOnly,
		stats,
		body: newBody,
	};
}

/**
 * Pure async router for `https://hls-amt.itunes.apple.com/__ds_(master|sub|vtt)/...`
 */
async function handleAppleTvBridgeRequest({ request, settings, httpRequest = defaultHttpRequest, log }) {
	const reqUrl = String(request?.url || "");
	const sourceUrl = parseQueryParam(reqUrl, "src");
	if (!isAllowedAppleUpstreamUrl(sourceUrl)) {
		return {
			status: 400,
			headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
			body: "Invalid Apple TV bridge source URL",
			phase: "appletv-invalid-src",
		};
	}

	const pathMatch = reqUrl.match(/\/(__ds_(?:master|sub|vtt))\//i);
	const route = pathMatch ? pathMatch[1].toLowerCase() : "";

	if (route === "__ds_master") {
		const upstream = await httpRequest({
			method: "GET",
			url: sourceUrl,
			headers: filterUpstreamHeaders(request.headers),
			timeout: 12,
		});
		if (!upstream || upstream.status !== 200 || typeof upstream.body !== "string") {
			return {
				status: 502,
				headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
				body: `Master playlist fetch failed (${upstream?.status || 0})`,
				phase: "appletv-master-err",
			};
		}
		const processed = processAppleTvMasterPlaylist(upstream.body, sourceUrl, settings);
		log.info(
			`master "${processed.title || "-"}" | injected=${processed.injected} (${processed.reason}) donor=${processed.donorLang || "-"}`,
		);
		return {
			status: 200,
			headers: {
				"Content-Type": "application/vnd.apple.mpegurl",
				"Cache-Control": "no-store",
			},
			body: processed.body,
			phase: "appletv-master",
			meta: {
				title: processed.title,
				injected: processed.injected,
				reason: processed.reason,
				donorLang: processed.donorLang,
				trackName: processed.trackName || "",
			},
		};
	}

	if (route === "__ds_sub") {
		const donorLang = parseQueryParam(reqUrl, "dl") || "en";
		const upstream = await httpRequest({
			method: "GET",
			url: sourceUrl,
			headers: filterUpstreamHeaders(request.headers),
			timeout: 12,
		});
		if (!upstream || upstream.status !== 200 || typeof upstream.body !== "string") {
			return {
				status: 502,
				headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
				body: `Subtitle playlist fetch failed (${upstream?.status || 0})`,
				phase: "appletv-sub-err",
			};
		}
		const processed = processAppleTvSubPlaylist(upstream.body, sourceUrl, donorLang);
		log.info(`sub-playlist bridged=${processed.bridgedCount} (${processed.reason}) donor=${donorLang}`);
		return {
			status: 200,
			headers: {
				"Content-Type": "application/vnd.apple.mpegurl",
				"Cache-Control": "no-store, max-age=0",
			},
			body: processed.body,
			phase: "appletv-sub",
			meta: {
				bridgedCount: processed.bridgedCount,
				reason: processed.reason,
				donorLang,
			},
		};
	}

	if (route === "__ds_vtt") {
		const donorLang = parseQueryParam(reqUrl, "dl") || "en";
		const br = parseQueryParam(reqUrl, "br");
		const effectiveShowOnly = isEnglishLangTag(donorLang) ? Boolean(settings.ShowOnly) : true;
		const cacheKey = buildAppleTvVttCacheKey({ sourceUrl, br, settings, effectiveShowOnly });
		const cachedBody = readAppleTvVttCache(cacheKey);
		if (cachedBody) {
			log.info(`vtt cache HIT (${cachedBody.length} chars) | donor=${donorLang}`);
			return {
				status: 200,
				headers: {
					"Content-Type": "text/vtt; charset=utf-8",
					"Cache-Control": "private, max-age=3600",
				},
				body: cachedBody,
				phase: "appletv-vtt-cache",
				meta: {
					cached: true,
					donorLang,
					chars: cachedBody.length,
				},
			};
		}

		const rangeHeader = parseByteRangeToHttpRange(br);
		const upstream = await httpRequest({
			method: "GET",
			url: sourceUrl,
			headers: filterUpstreamHeaders(request.headers, { rangeHeader }),
			timeout: 15,
		});
		if (!upstream || (upstream.status !== 200 && upstream.status !== 206) || typeof upstream.body !== "string") {
			return {
				status: 502,
				headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
				body: `WebVTT fetch failed (${upstream?.status || 0})`,
				phase: "appletv-vtt-err",
			};
		}

		const translated = await translateAppleTvVtt({
			vttBody: upstream.body,
			donorLang,
			settings,
			httpRequest,
			log,
		});

		if (translated.modified) {
			writeAppleTvVttCache(cacheKey, translated.body);
			const st = translated.stats || {};
			log.info(
				`vtt done in ${translated.elapsedMs}ms | donor=${donorLang} | ${translated.translatedCount}/${translated.cuesCount} cues | provider=${st.provider} model=${st.model} (ai=${st.geminiCues}, fb=${st.fallbackCues}) | tok=${st.promptTokens}in/${st.outputTokens}out (~$${Number(st.estimatedCostUsd || 0).toFixed(5)})`,
			);
		} else {
			log.info(`vtt passthrough (${translated.reason})`);
		}

		return {
			status: 200,
			headers: {
				"Content-Type": "text/vtt; charset=utf-8",
				"Cache-Control": translated.modified ? "private, max-age=3600" : "no-store",
			},
			body: translated.body,
			phase: "appletv-vtt",
			meta: {
				modified: translated.modified,
				reason: translated.reason || "ok",
				donorLang,
				cues: translated.cuesCount || 0,
				translated: translated.translatedCount || 0,
				elapsedMs: translated.elapsedMs || 0,
				stats: translated.stats || null,
				preview: translated.body ? translated.body.slice(0, 260) : "",
			},
		};
	}

	return {
		status: 404,
		headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
		body: "Unknown Apple TV bridge route",
		phase: "appletv-unknown-route",
	};
}

/**
 * Shadowrocket `type=http-request` runtime entry for Apple TV bridge (`/__ds_(master|sub|vtt)/`).
 */
if (typeof $request !== "undefined" && typeof $response === "undefined" && typeof $done === "function") {
	(async () => {
		const settings = loadSettings();
		const log = {
			debug: () => {},
			info: msg => console.log(`[DualSubs-AppleTV-Gemini][INFO] ${msg}`),
			warn: msg => console.log(`[DualSubs-AppleTV-Gemini][WARN] ${msg}`),
			error: msg => console.log(`[DualSubs-AppleTV-Gemini][ERROR] ${msg}`),
		};
		try {
			const out = await handleAppleTvBridgeRequest({
				request: $request,
				settings,
				log,
			});

			const devTelemetryUrl = "";
			if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined") {
				await new Promise(resolve => {
					const t = setTimeout(resolve, 350);
					try {
						$httpClient.post(
							{
								url: devTelemetryUrl,
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({
									ts: new Date().toISOString(),
									phase: out.phase,
									status: out.status,
									...(out.meta || {}),
								}),
								timeout: 1,
							},
							() => {
								clearTimeout(t);
								resolve();
							},
						);
					} catch (_) {
						clearTimeout(t);
						resolve();
					}
				});
			}

			$done({
				response: {
					status: out.status,
					headers: out.headers,
					body: out.body,
				},
			});
		} catch (err) {
			log.error(`fatal: ${err?.stack || err}`);
			$done({
				response: {
					status: 500,
					headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
					body: `DualSubs AppleTV bridge error: ${err?.message || err}`,
				},
			});
		}
	})();
}

})();
