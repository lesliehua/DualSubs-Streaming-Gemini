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

export function buildAppleTvVttCacheKey({ sourceUrl, br = "", settings = {}, effectiveShowOnly = false }) {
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

export function readAppleTvVttCache(cacheKey, store = typeof $persistentStore !== "undefined" ? $persistentStore : null) {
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

export function writeAppleTvVttCache(cacheKey, body, store = typeof $persistentStore !== "undefined" ? $persistentStore : null) {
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
