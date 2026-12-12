/**
 * Subtitle Translation Orchestrator (Gemini AI Primary + Free Google/Bing Fallback).
 *
 * Shared across Netflix (App 206 + Web TTML) and Apple TV (single-file movie VTT + 60s series segments):
 * - Compact `index|translation` batches cut output tokens ~45%.
 * - Single-wave HTTP/2 parallelization for full-length episodes/movies (>350 cues)
 *   with configurable long-tail JS deadline guard (`largeEpisodeDeadlineMs`: 5500ms Netflix Web, 9500ms Apple TV).
 * - Repairs any rare missing indices or straggler batch via free Google/Bing fallback when enabled.
 */
import { defaultHttpRequest, translateLinesFreeFallback } from "./fallback.mjs";
import { estimateGeminiCostUsd, translateBatchGemini } from "./gemini.mjs";

export function chunkCuesForGemini(lines, { maxLines = 60, maxChars = 4800 } = {}) {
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

export async function translateLinesWithGemini(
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
