/**
 * Parses `NOTE SegmentIndex` byte ranges from Netflix iOS `webvtt-lssdh-ios8` HTTP 200 files
 * and caches them in Shadowrocket `$persistentStore` so `http-request` can recognize
 * subtitle `Range` requests with zero false positives.
 */
const SEGINDEX_STORE_KEY = "@DualSubs.Netflix.Gemini.SegIndex";
const SEGINDEX_MAX_RANGES = 500;

export function extractSegmentRanges(vttText) {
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

export function saveSegmentRanges(ranges, store = typeof $persistentStore !== "undefined" ? $persistentStore : null) {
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

export function loadKnownSegmentRanges(store = typeof $persistentStore !== "undefined" ? $persistentStore : null) {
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
export function matchSubtitleRangeRequest({ method, headers, knownRanges }) {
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
