import { sniffSubtitleResponse, stripBom } from "../../core/utils/sniff.mjs";
import { buildUpdatedHeaders, getHeader, utf8ByteLength } from "../../core/utils/utf8.mjs";
import { loadSettings } from "../../core/utils/settings.mjs";
import { isAlreadyChineseTrack, isChineseTarget } from "../../core/utils/lang.mjs";
import { parseVtt, stringifyVtt, stringifyVttFitBytes } from "../../core/parsers/vtt.mjs";
import { parseTtml, stringifyTtml } from "../../core/parsers/ttml.mjs";
import { translateLinesWithGemini } from "../../core/translators/index.mjs";
import { extractSegmentRanges, saveSegmentRanges } from "../../core/utils/segindex.mjs";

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
export async function processNetflixResponse({ request, response, settings, httpRequest, log }) {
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
					const devTelemetryUrl = "__DEV_TELEMETRY_URL__";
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

			const devTelemetryUrl = "__DEV_TELEMETRY_URL__";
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
