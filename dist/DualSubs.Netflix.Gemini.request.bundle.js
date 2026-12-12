/*!
 * DualSubs: Streaming (Netflix + Apple TV, Gemini AI Edition for Shadowrocket) - netflix-request
 * Version: 1.0.1
 * Built: 2026-12-12T19:23:07.918Z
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

// ==== src/core/utils/segindex.mjs ====
/**
 * Parses `NOTE SegmentIndex` byte ranges from Netflix iOS `webvtt-lssdh-ios8` HTTP 200 files
 * and caches them in Shadowrocket `$persistentStore` so `http-request` can recognize
 * subtitle `Range` requests with zero false positives.
 */
const SEGINDEX_STORE_KEY = "@DualSubs.Netflix.Gemini.SegIndex";
const SEGINDEX_MAX_RANGES = 500;

function extractSegmentRanges(vttText) {
	if (typeof vttText !== "string") return [];
	const head = vttText.slice(0, 8192);
	if (!/NOTE\s+SegmentIndex\b/.test(head)) return [];

	const ranges = [];
	const re = /^NOTE\s+Segment=[\d.]+\s+(\d+)@(\d+)\s+\d+/gm;
	let m;
	while ((m = re.exec(head)) !== null) {
		const len = Number(m[1]);
		const offset = Number(m[2]);
		if (len > 0 && offset > 0) {
			ranges.push(`${offset}-${offset + len - 1}`);
		}
	}
	return ranges;
}

function saveSegmentRanges(ranges, store = typeof $persistentStore !== "undefined" ? $persistentStore : null) {
	if (!store || !Array.isArray(ranges) || ranges.length === 0) return;
	try {
		let existing = [];
		const raw = store.read(SEGINDEX_STORE_KEY);
		if (raw) {
			const parsed = JSON.parse(raw);
			if (Array.isArray(parsed)) existing = parsed;
		}
		const merged = [...ranges, ...existing.filter(r => !ranges.includes(r))].slice(0, SEGINDEX_MAX_RANGES);
		store.write(JSON.stringify(merged), SEGINDEX_STORE_KEY);
	} catch (_) {}
}

function loadKnownSegmentRanges(store = typeof $persistentStore !== "undefined" ? $persistentStore : null) {
	if (!store) return new Set();
	try {
		const raw = store.read(SEGINDEX_STORE_KEY);
		if (!raw) return new Set();
		const parsed = JSON.parse(raw);
		return new Set(Array.isArray(parsed) ? parsed : []);
	} catch (_) {
		return new Set();
	}
}

/**
 * Decide whether an outgoing `AppleCoreMedia` Range request is a Netflix subtitle segment.
 *
 * Returns `{ match: boolean, start: number, end: number, length: number, source: string }`
 */
function matchSubtitleRangeRequest({ method, headers, knownRanges }) {
	if (String(method || "GET").toUpperCase() !== "GET") return { match: false, source: "not-get" };

	let ua = "";
	let range = "";
	for (const k of Object.keys(headers || {})) {
		const lk = k.toLowerCase();
		if (lk === "user-agent") ua = String(headers[k] || "");
		else if (lk === "range") range = String(headers[k] || "");
		else if (lk === "x-dualsubs-internal") return { match: false, source: "internal-bypass" };
	}

	if (!ua.includes("AppleCoreMedia")) return { match: false, source: "not-applecoremedia" };

	const rm = range.match(/^bytes=(\d+)-(\d+)$/i);
	if (!rm) return { match: false, source: "no-exact-range" };

	const start = Number(rm[1]);
	const end = Number(rm[2]);
	const length = end - start + 1;
	if (length <= 0) return { match: false, source: "invalid-range" };

	const key = `${start}-${end}`;
	if (knownRanges && knownRanges.has(key)) {
		return { match: true, start, end, length, source: "segindex-exact" };
	}

	return { match: false, source: "not-in-segindex" };
}

// ==== src/core/parsers/ttml.mjs ====
/**
 * Lightweight, attribute-preserving Netflix TTML / IMSC 1.1 parser & rewriter.
 * Keeps <head>, <styling>, <layout>, namespaces, and all <p> attributes verbatim.
 */

function escapeXml(text) {
	return String(text ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function unescapeXml(text) {
	return String(text ?? "")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&#x000A;|&#10;/gi, "\n")
		.replace(/&amp;/gi, "&");
}

function extractParagraphPlainText(innerXml) {
	// Convert <br/> to newline, strip remaining tags, collapse whitespace per line
	const withBreaks = innerXml.replace(/<br\s*\/?>/gi, "\n");
	const stripped = unescapeXml(withBreaks.replace(/<\/?[^>]+>/g, ""));
	const lines = stripped
		.split(/\r?\n/)
		.map(l => l.replace(/\s+/g, " ").trim())
		.filter(Boolean);
	if (lines.length <= 1) return lines[0] || "";
	let joined = lines[0];
	for (let i = 1; i < lines.length; i++) {
		joined += /^[-–—]/.test(lines[i]) ? `\n${lines[i]}` : ` ${lines[i]}`;
	}
	return joined;
}

/**
 * Parse all <p ...>...</p> elements inside a TTML document.
 */
function parseTtml(raw) {
	// Match either self-closing <p .../> (skipped cleanly without consuming the next <p>) or <p ...>...</p>
	const pRegex = /<p\b((?:[^>"']|"[^"]*"|'[^']*')*?)(?:\/>|>([\s\S]*?)<\/p>)/gi;
	const matches = [];
	let m;
	while ((m = pRegex.exec(raw)) !== null) {
		if (m[2] === undefined) continue;
		const attrs = m[1];
		const inner = m[2];
		const plainText = extractParagraphPlainText(inner);
		// Reuse first span's style attribute if present
		const styleMatch = inner.match(/<span\b([^>]*)>/i);
		const spanAttrs = styleMatch ? styleMatch[1] : "";
		matches.push({
			start: m.index,
			end: m.index + m[0].length,
			attrs,
			inner,
			spanAttrs,
			plainText,
			translatedText: null,
		});
	}
	return { raw, cues: matches };
}

/**
 * Reconstruct TTML with translated cues injected.
 */
function stringifyTtml(parsed, { ShowOnly = false, Position = "Forward" } = {}) {
	const { raw, cues } = parsed;
	if (cues.length === 0) return raw;

	let result = "";
	let cursor = 0;

	for (const cue of cues) {
		result += raw.slice(cursor, cue.start);
		cursor = cue.end;

		if (!cue.translatedText || cue.translatedText === cue.plainText) {
			result += `<p${cue.attrs}>${cue.inner}</p>`;
			continue;
		}

		const escapedLines = String(cue.translatedText)
			.split(/\r?\n/)
			.map(l => l.trim())
			.filter(Boolean)
			.map(l => `<span${cue.spanAttrs}>${escapeXml(l)}</span>`);

		const transXml = escapedLines.join("<br/>");
		let finalInner;
		if (ShowOnly) {
			finalInner = transXml;
		} else if (Position === "Reverse") {
			finalInner = `${transXml}<br/>${cue.inner.trim()}`;
		} else {
			finalInner = `${cue.inner.trim()}<br/>${transXml}`;
		}
		result += `<p${cue.attrs}>${finalInner}</p>`;
	}

	result += raw.slice(cursor);
	return result;
}

// ==== src/platforms/netflix/response.js ====
const GEMINI_LOG_LEVELS = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };

function createGeminiLogger(levelName = "INFO") {
	const threshold = GEMINI_LOG_LEVELS[String(levelName).toUpperCase()] ?? 1;
	return {
		debug: msg => {
			if (threshold <= 0) console.log(`[DualSubs-NF-Gemini][DEBUG] ${msg}`);
		},
		info: msg => {
			if (threshold <= 1) console.log(`[DualSubs-NF-Gemini][INFO] ${msg}`);
		},
		warn: msg => {
			if (threshold <= 2) console.log(`[DualSubs-NF-Gemini][WARN] ${msg}`);
		},
		error: msg => {
			if (threshold <= 3) console.log(`[DualSubs-NF-Gemini][ERROR] ${msg}`);
		},
	};
}

/**
 * Pure async processor for Netflix subtitle responses (Web 200 TTML/VTT & App 206 VTT segments).
 */
async function processNetflixResponse({ request, response, settings, httpRequest, log }) {
	const reqHeaders = request?.headers || {};
	const resHeaders = response?.headers || {};
	const status = response?.status || 200;
	const rawBody = response?.body;

	if (!settings.Switch) {
		return { modified: false, reason: "switch-off" };
	}

	const sniff = sniffSubtitleResponse({ status, reqHeaders, resHeaders, body: rawBody });
	if (sniff.action !== "translate") {
		log.debug(`passthrough (${sniff.reason}) status=${status} len=${rawBody?.length || 0}`);
		return { modified: false, reason: sniff.reason };
	}

	const cleanBody = sniff.hasBom ? stripBom(rawBody) : rawBody;
	const [sourceLang, targetLang] = settings.Languages || ["AUTO", "ZH"];

	let parsed;
	let texts;
	if (sniff.format === "vtt" || sniff.format === "vtt-segment") {
		parsed = parseVtt(cleanBody);
		texts = parsed.cues.map(c => c.plainText);
	} else if (sniff.format === "ttml") {
		parsed = parseTtml(cleanBody);
		texts = parsed.cues.map(c => c.plainText);
	} else {
		return { modified: false, reason: "unsupported-format" };
	}

	if (!texts.length) {
		return { modified: false, reason: "zero-cues" };
	}

	if (settings.SkipChineseTrack && isChineseTarget(targetLang) && isAlreadyChineseTrack(texts)) {
		log.info(`skip already-Chinese track (${texts.length} cues, format=${sniff.format})`);
		return { modified: false, reason: "already-chinese" };
	}

	const startMs = Date.now();
	log.info(
		`translating ${texts.length} cues | format=${sniff.format} | status=${status} | model=${settings.GeminiModel} | thinking=${settings.GeminiThinkingLevel} | ${sourceLang}->${targetLang}`,
	);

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
		timeout: settings.GeminiTimeout,
		largeEpisodeDeadlineMs: 10000,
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
		log.warn("all translation batches returned empty; passing through original subtitles");
		return { modified: false, reason: "translation-empty", stats };
	}

	let newBody;
	let fitInfo = null;
	if (sniff.format === "ttml") {
		newBody = stringifyTtml(parsed, { ShowOnly: settings.ShowOnly, Position: settings.Position });
	} else if (Number(status) === 206 || sniff.format === "vtt-segment") {
		const targetBytes = Number(getHeader(resHeaders, "Content-Length")) || utf8ByteLength(rawBody);
		const bomBytes = sniff.hasBom ? 3 : 0;
		fitInfo = stringifyVttFitBytes(parsed, Math.max(0, targetBytes - bomBytes), {
			ShowOnly: settings.ShowOnly,
			Position: settings.Position,
		});
		newBody = fitInfo.body;
	} else {
		newBody = stringifyVtt(parsed, { ShowOnly: settings.ShowOnly, Position: settings.Position });
	}

	if (sniff.hasBom) newBody = `\uFEFF${newBody}`;

	const newHeaders = buildUpdatedHeaders(resHeaders, status, newBody);
	const elapsed = Date.now() - startMs;
	log.info(
		`done in ${elapsed}ms | provider=${stats.provider} | model=${stats.model} | translated=${successCount}/${texts.length} (ai=${stats.geminiCues}, fb=${stats.fallbackCues}) | tokens=${stats.promptTokens}in/${stats.outputTokens}out (~$${stats.estimatedCostUsd.toFixed(5)}) | tier=${fitInfo ? fitInfo.tier : "-"}`,
	);

	return {
		modified: true,
		format: sniff.format,
		cuesCount: texts.length,
		translatedCount: successCount,
		elapsedMs: elapsed,
		fitTier: fitInfo ? fitInfo.tier : null,
		fitted: fitInfo ? fitInfo.fitted : null,
		stats,
		status,
		headers: newHeaders,
		body: newBody,
	};
}

if (typeof $response !== "undefined" && typeof $done === "function") {
	(async () => {
		const settings = loadSettings();
		const log = createGeminiLogger(settings.LogLevel);
		try {
			const req = typeof $request !== "undefined" ? $request : {};
			const status = Number($response.status || 200);
			const ua = String(getHeader(req.headers, "User-Agent") || "");

			if (getHeader(req.headers, "X-DualSubs-Internal")) {
				$done({});
				return;
			}

			// Capture NOTE SegmentIndex from BOTH HTTP 200 (Netflix/CFNetwork) AND HTTP 206 header fetches (AppleCoreMedia bytes=0-xxxx)
			if (typeof $response.body === "string" && $response.body.includes("NOTE SegmentIndex")) {
				const ranges = extractSegmentRanges($response.body);
				if (ranges.length > 0) {
					saveSegmentRanges(ranges);
					log.info(`cached ${ranges.length} SegmentIndex byte ranges from HTTP ${status} (${ua.slice(0, 28)})`);
					const devTelemetryUrl = "";
					if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined") {
						await new Promise(resolve => {
							const t = setTimeout(resolve, 250);
							try {
								$httpClient.post(
									{
										url: devTelemetryUrl,
										headers: { "Content-Type": "application/json" },
										body: JSON.stringify({
											ts: new Date().toISOString(),
											phase: "netflix-segindex",
											status,
											ua: ua.slice(0, 40),
											count: ranges.length,
											ranges: ranges.slice(0, 8),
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
					$done({});
					return;
				}
			}

			if (status === 206) {
				$done({});
				return;
			}

			const res = await processNetflixResponse({
				request: req,
				response: $response,
				settings,
				log,
			});

			const devTelemetryUrl = "";
			if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined" && res.modified) {
				await new Promise(resolve => {
					const t = setTimeout(resolve, 350);
					try {
						$httpClient.post(
							{
								url: devTelemetryUrl,
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({
									ts: new Date().toISOString(),
									phase: "netflix-web-resp",
									modified: res.modified,
									format: res.format,
									cues: res.cuesCount,
									translated: res.translatedCount,
									elapsedMs: res.elapsedMs,
									stats: res.stats || null,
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

			if (res.modified) {
				$done({ body: res.body });
			} else {
				$done({});
			}
		} catch (err) {
			log.error(`fatal error: ${err?.stack || err}`);
			$done({});
		}
	})();
}

// ==== src/platforms/netflix/request.js ====
/**
 * Pure async `http-request` handler for iOS/iPadOS/tvOS Native Netflix App (`AppleCoreMedia` HTTP 206).
 */
async function processNetflixRequest({ request, settings, knownRanges, httpRequest = defaultHttpRequest, log }) {
	if (!settings.Switch) {
		return { handled: false, reason: "switch-off" };
	}

	const check = matchSubtitleRangeRequest({
		method: request?.method,
		headers: request?.headers,
		knownRanges,
	});

	if (!check.match) {
		return { handled: false, reason: check.source };
	}

	const upstreamHeaders = {
		Range: `bytes=${check.start}-${check.end}`,
		"User-Agent": getHeader(request.headers, "User-Agent") || "AppleCoreMedia/1.0.0",
		Accept: "*/*",
		"Accept-Encoding": "identity",
		"X-DualSubs-Internal": "1",
	};

	const upstream = await httpRequest({
		method: "GET",
		url: request.url,
		headers: upstreamHeaders,
		timeout: 12,
	});

	if (!upstream || (upstream.status !== 206 && upstream.status !== 200) || !upstream.body) {
		return { handled: false, reason: `upstream-empty-${upstream?.status || 0}` };
	}

	const translated = await processNetflixResponse({
		request,
		response: {
			status: upstream.status,
			headers: upstream.headers,
			body: upstream.body,
		},
		settings,
		httpRequest,
		log,
	});

	if (!translated.modified) {
		return { handled: false, reason: translated.reason, stats: translated.stats };
	}

	const contentRange = getHeader(translated.headers, "Content-Range") || getHeader(upstream.headers, "Content-Range");
	const contentType = getHeader(upstream.headers, "Content-Type") || "application/octet-stream";
	const outHeaders = {
		"Content-Type": contentType,
		"Content-Length": getHeader(translated.headers, "Content-Length"),
		"Accept-Ranges": "bytes",
	};
	if (upstream.status === 206 && contentRange) {
		outHeaders["Content-Range"] = contentRange;
	}

	return {
		handled: true,
		matchSource: check.source,
		status: upstream.status,
		headers: outHeaders,
		body: translated.body,
		cuesCount: translated.cuesCount,
		translatedCount: translated.translatedCount,
		elapsedMs: translated.elapsedMs,
		fitTier: translated.fitTier,
		fitted: translated.fitted,
		stats: translated.stats,
	};
}

if (typeof $request !== "undefined" && typeof $response === "undefined" && typeof $done === "function") {
	const reqMethod = String($request.method || "GET").toUpperCase();
	const reqUa = String(getHeader($request.headers, "User-Agent") || "");
	const reqRange = String(getHeader($request.headers, "Range") || "");
	const isInternal = Boolean(getHeader($request.headers, "X-DualSubs-Internal"));
	const rangeMatch = !isInternal && reqMethod === "GET" && reqUa.includes("AppleCoreMedia") ? reqRange.match(/^bytes=(\d+)-(\d+)$/i) : null;

	if (!rangeMatch || Number(rangeMatch[1]) < 150 || Number(rangeMatch[2]) > 3000000 || Number(rangeMatch[2]) - Number(rangeMatch[1]) + 1 > 260000) {
		$done({});
	} else {
		const knownRanges = loadKnownSegmentRanges();
		const precheck = matchSubtitleRangeRequest({
			method: $request.method,
			headers: $request.headers,
			knownRanges,
		});

		if (!precheck.match) {
			const devTelemetryUrl = "";
			if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined") {
				$httpClient.post(
					{
						url: devTelemetryUrl,
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							ts: new Date().toISOString(),
							phase: "netflix-req-skip",
							reason: precheck.source,
							range: reqRange,
							knownCount: knownRanges.size,
						}),
						timeout: 1,
					},
					() => $done({}),
				);
			} else {
				$done({});
			}
		} else {
			(async () => {
				const settings = loadSettings();
				const log = {
					debug: () => {},
					info: msg => console.log(`[DualSubs-NF-Gemini-Req][INFO] ${msg}`),
					warn: msg => console.log(`[DualSubs-NF-Gemini-Req][WARN] ${msg}`),
					error: msg => console.log(`[DualSubs-NF-Gemini-Req][ERROR] ${msg}`),
				};
				try {
					const result = await processNetflixRequest({
						request: $request,
						settings,
						knownRanges,
						log,
					});

					const devTelemetryUrl = "";
					if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined" && result.handled) {
						await new Promise(resolve => {
							const t = setTimeout(resolve, 350);
							try {
								$httpClient.post(
									{
										url: devTelemetryUrl,
										headers: { "Content-Type": "application/json" },
										body: JSON.stringify({
											ts: new Date().toISOString(),
											phase: "netflix-app-206",
											cues: result.cuesCount,
											translated: result.translatedCount,
											elapsedMs: result.elapsedMs,
											fitTier: result.fitTier,
											stats: result.stats || null,
											preview: result.body ? result.body.slice(0, 260) : "",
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

					if (result.handled) {
						$done({
							response: {
								status: result.status,
								headers: result.headers,
								body: result.body,
							},
						});
					} else {
						$done({});
					}
				} catch (err) {
					log.error(`fatal: ${err?.stack || err}`);
					$done({});
				}
			})();
		}
	}
}

})();
