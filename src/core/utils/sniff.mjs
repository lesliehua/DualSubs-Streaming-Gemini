import { getHeader } from "./utf8.mjs";

const TIMESTAMP_LINE_RE = /^\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[.,]\d{3}/;
const HEADERLESS_VTT_RE = /^(?:[^\r\n]{1,32}\r?\n)?\d{2}:\d{2}:\d{2}[.,]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[.,]\d{3}/;

/**
 * Strip UTF-8 BOM if present.
 */
export function stripBom(text) {
	if (typeof text !== "string") return "";
	return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Fast check for binary / non-subtitle payloads (MP4 ftyp/moof, PNG/nflx-cmisc, empty bodies).
 */
export function isLikelyBinary(body) {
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
export function sniffSubtitleResponse({ status, reqHeaders, resHeaders, body }) {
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
