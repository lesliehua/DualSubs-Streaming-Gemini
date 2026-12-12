import { utf8ByteLength } from "../utils/utf8.mjs";

/**
 * WebVTT parser & serializer supporting:
 * - Apple TV HLS WebVTT (preserving `X-TIMESTAMP-MAP`, `STYLE`, `REGION`, cue settings, `<c.italic>`, short `MM:SS.mmm` or `HH:MM:SS.mmm` timestamps)
 * - Netflix iOS/iPadOS `webvtt-lssdh-ios8` full files AND headerless HTTP 206 segments with Exact-Byte-Length Packing (`stringifyVttFitBytes`).
 */
const TIMING_RE = /^((?:\d{2}:)?\d{2}:\d{2}[.,]\d{3}\s*-->\s*(?:\d{2}:)?\d{2}:\d{2}[.,]\d{3})(.*)$/;

export function escapeVttText(text) {
	return String(text ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

export function unescapeVttText(text) {
	return String(text ?? "")
		.replace(/&lrm;|&rlm;/gi, "")
		.replace(/&nbsp;/gi, " ")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&amp;/gi, "&");
}

export function extractCuePlainText(rawTextLines) {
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

export function parseVtt(raw) {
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

export function stringifyVtt(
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

export function padVttToExactBytes(vttText, targetByteLen) {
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

export function stringifyVttFitBytes(parsed, targetByteLen, { ShowOnly = false, Position = "Forward" } = {}) {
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
