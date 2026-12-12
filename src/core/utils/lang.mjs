/**
 * Language helpers to avoid re-translating tracks that are already in Chinese
 * and to recognize official Apple TV / HLS Chinese language codes (`zh`, `cmn`, `yue`).
 */
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/g;
const KANA_RE = /[\u3040-\u309f\u30a0-\u30ff]/g;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff]/g;
const LETTER_RE = /[A-Za-z\u00c0-\u024f\u0400-\u04ff\u0600-\u06ff\u0e00-\u0e7f\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff\u3400-\u4dbf]/g;

export function isChineseTarget(targetLang) {
	return /^(?:zh|cmn|yue)(?:\b|-)/i.test(String(targetLang || "ZH").trim());
}

/**
 * Recognize official Chinese language tags in HLS `#EXT-X-MEDIA` (`zh-Hans`, `zh-Hant`, `cmn-Hans`, `cmn-Hant`, `yue`, etc.).
 */
export function isChineseLangTag(langTag, trackName = "") {
	const tag = String(langTag || "").trim();
	if (/^(?:zh|cmn|yue)(?:-|$)/i.test(tag)) return true;
	const name = String(trackName || "").trim();
	if (/中文|简体|繁體|繁体|國語|国语|粵語|粤语|Chinese|Mandarin|Cantonese/i.test(name)) return true;
	return false;
}

export function isEnglishLangTag(langTag) {
	return /^en(?:-|$)/i.test(String(langTag || "").trim());
}

/**
 * Determine whether a sample of subtitle lines is already Chinese
 * (distinguishes Chinese from Japanese by checking Kana presence).
 */
export function isAlreadyChineseTrack(lines) {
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
