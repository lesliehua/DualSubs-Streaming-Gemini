/**
 * Google AI Studio (Gemini / Gemma) Subtitle Translator.
 *
 * Shared across Netflix (App + Web) and Apple TV (Native App):
 * - Ultra-compact indexed-line wire protocol (`0|translation`) cutting output tokens ~45%.
 * - `safetySettings: BLOCK_NONE` across all 4 harm categories so drama/crime/R-rated dialogue is never dropped.
 * - Automatic `thinkingConfig` compatibility across Gemini 3.x/4.x, Gemini 2.5, and Gemma.
 */
import { defaultHttpRequest } from "./fallback.mjs";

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

export function estimateGeminiCostUsd(model, promptTokens = 0, outputTokens = 0, thoughtTokens = 0) {
	const row = GEMINI_PRICE_TABLE.find(p => p.match.test(String(model || ""))) || { inputPer1M: 0.3, outputPer1M: 2.5 };
	const totalOut = Number(outputTokens || 0) + Number(thoughtTokens || 0);
	return (Number(promptTokens || 0) / 1e6) * row.inputPer1M + (totalOut / 1e6) * row.outputPer1M;
}

export function buildSubtitleSystemPrompt({ target = "ZH", source = "AUTO", style = "natural" } = {}) {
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

export function buildGeminiRequestBody(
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
export function stripEchoedSourcePrefix(sourceText, translatedText, target = "ZH") {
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

export function parseGeminiTranslationResponse(rawJsonBody, expectedCount, { sourceTexts = null, target = "ZH" } = {}) {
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

export async function translateBatchGemini(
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
