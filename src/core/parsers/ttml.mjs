/**
 * Lightweight, attribute-preserving Netflix TTML / IMSC 1.1 parser & rewriter.
 * Keeps <head>, <styling>, <layout>, namespaces, and all <p> attributes verbatim.
 */

export function escapeXml(text) {
	return String(text ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

export function unescapeXml(text) {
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
export function parseTtml(raw) {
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
export function stringifyTtml(parsed, { ShowOnly = false, Position = "Forward" } = {}) {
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
