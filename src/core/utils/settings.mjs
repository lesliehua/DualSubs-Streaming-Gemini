/**
 * Unified Settings Loader for DualSubs Streaming (Netflix + Apple TV, Gemini AI Edition).
 *
 * Configuration priority (lowest -> highest):
 *   1. Built-in defaults (`gemini-3.5-flash-lite`, bilingual Forward/上英下中, ZH, fallback enabled)
 *   2. Shadowrocket `$persistentStore` (`@DualSubs.Streaming.Gemini.Settings` + auto-saved `SavedApiKey`)
 *      - Automatically migrates/reuses existing `@DualSubs.Netflix.Gemini.SavedApiKey` if present!
 *   3. Shadowrocket Module `#!arguments` -> `$argument` (never committed to GitHub!)
 */
export const DEFAULT_SETTINGS = {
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
export function parseScriptArgument(rawArg) {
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

export function loadSettings({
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
