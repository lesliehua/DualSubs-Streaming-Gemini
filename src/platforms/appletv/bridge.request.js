import { loadSettings } from "../../core/utils/settings.mjs";
import { stripBom } from "../../core/utils/sniff.mjs";
import { isAlreadyChineseTrack, isChineseTarget, isEnglishLangTag } from "../../core/utils/lang.mjs";
import { parseVtt, stringifyVtt } from "../../core/parsers/vtt.mjs";
import { defaultHttpRequest } from "../../core/translators/fallback.mjs";
import { translateLinesWithGemini } from "../../core/translators/index.mjs";
import {
	isAllowedAppleUpstreamUrl,
	parseQueryParam,
	processAppleTvMasterPlaylist,
	processAppleTvSubPlaylist,
} from "./hls.mjs";
import { buildAppleTvVttCacheKey, readAppleTvVttCache, writeAppleTvVttCache } from "./vttcache.mjs";

function filterUpstreamHeaders(reqHeaders, { rangeHeader = "" } = {}) {
	const out = {};
	for (const k of Object.keys(reqHeaders || {})) {
		if (/^(?:host|content-length|accept-encoding|range)$/i.test(k)) continue;
		out[k] = reqHeaders[k];
	}
	if (rangeHeader) out.Range = rangeHeader;
	return out;
}

function parseByteRangeToHttpRange(br) {
	const m = String(br || "").match(/^(\d+)@(\d+)$/);
	if (!m) return "";
	const len = Number(m[1]);
	const start = Number(m[2]);
	if (!Number.isFinite(len) || len <= 0 || !Number.isFinite(start) || start < 0) return "";
	return `bytes=${start}-${start + len - 1}`;
}

/**
 * Pure async processor for Apple TV WebVTT translation (exported for unit tests & runtime).
 */
export async function translateAppleTvVtt({ vttBody, donorLang = "en", settings, httpRequest = defaultHttpRequest, log }) {
	if (typeof vttBody !== "string" || !vttBody.trim()) {
		return { modified: false, reason: "empty-vtt", body: vttBody || "" };
	}

	const hasBom = vttBody.charCodeAt(0) === 0xfeff;
	const cleanBody = hasBom ? stripBom(vttBody) : vttBody;
	const parsed = parseVtt(cleanBody);
	const texts = parsed.cues.map(c => c.plainText);

	if (texts.length === 0) {
		return { modified: false, reason: "zero-cues", body: vttBody };
	}

	const [sourceLang, targetLang] = settings.Languages || ["AUTO", "ZH"];
	if (settings.SkipChineseTrack && isChineseTarget(targetLang) && isAlreadyChineseTrack(texts)) {
		return { modified: false, reason: "already-chinese", body: vttBody };
	}

	const isEnglishDonor = isEnglishLangTag(donorLang);
	const effectiveShowOnly = isEnglishDonor ? Boolean(settings.ShowOnly) : true;
	const startMs = Date.now();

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
		timeout: Math.max(settings.GeminiTimeout || 10, 12),
		largeEpisodeDeadlineMs: 9500,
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
		return { modified: false, reason: "translation-empty", body: vttBody, stats };
	}

	let newBody = stringifyVtt(parsed, {
		ShowOnly: effectiveShowOnly,
		Position: settings.Position,
	});
	if (hasBom) newBody = `\uFEFF${newBody}`;

	return {
		modified: true,
		cuesCount: texts.length,
		translatedCount: successCount,
		elapsedMs: Date.now() - startMs,
		donorLang,
		effectiveShowOnly,
		stats,
		body: newBody,
	};
}

/**
 * Pure async router for `https://hls-amt.itunes.apple.com/__ds_(master|sub|vtt)/...`
 */
export async function handleAppleTvBridgeRequest({ request, settings, httpRequest = defaultHttpRequest, log }) {
	const reqUrl = String(request?.url || "");
	const sourceUrl = parseQueryParam(reqUrl, "src");
	if (!isAllowedAppleUpstreamUrl(sourceUrl)) {
		return {
			status: 400,
			headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
			body: "Invalid Apple TV bridge source URL",
			phase: "appletv-invalid-src",
		};
	}

	const pathMatch = reqUrl.match(/\/(__ds_(?:master|sub|vtt))\//i);
	const route = pathMatch ? pathMatch[1].toLowerCase() : "";

	if (route === "__ds_master") {
		const upstream = await httpRequest({
			method: "GET",
			url: sourceUrl,
			headers: filterUpstreamHeaders(request.headers),
			timeout: 12,
		});
		if (!upstream || upstream.status !== 200 || typeof upstream.body !== "string") {
			return {
				status: 502,
				headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
				body: `Master playlist fetch failed (${upstream?.status || 0})`,
				phase: "appletv-master-err",
			};
		}
		const processed = processAppleTvMasterPlaylist(upstream.body, sourceUrl, settings);
		log.info(
			`master "${processed.title || "-"}" | injected=${processed.injected} (${processed.reason}) donor=${processed.donorLang || "-"}`,
		);
		return {
			status: 200,
			headers: {
				"Content-Type": "application/vnd.apple.mpegurl",
				"Cache-Control": "no-store",
			},
			body: processed.body,
			phase: "appletv-master",
			meta: {
				title: processed.title,
				injected: processed.injected,
				reason: processed.reason,
				donorLang: processed.donorLang,
				trackName: processed.trackName || "",
			},
		};
	}

	if (route === "__ds_sub") {
		const donorLang = parseQueryParam(reqUrl, "dl") || "en";
		const upstream = await httpRequest({
			method: "GET",
			url: sourceUrl,
			headers: filterUpstreamHeaders(request.headers),
			timeout: 12,
		});
		if (!upstream || upstream.status !== 200 || typeof upstream.body !== "string") {
			return {
				status: 502,
				headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
				body: `Subtitle playlist fetch failed (${upstream?.status || 0})`,
				phase: "appletv-sub-err",
			};
		}
		const processed = processAppleTvSubPlaylist(upstream.body, sourceUrl, donorLang);
		log.info(`sub-playlist bridged=${processed.bridgedCount} (${processed.reason}) donor=${donorLang}`);
		return {
			status: 200,
			headers: {
				"Content-Type": "application/vnd.apple.mpegurl",
				"Cache-Control": "no-store, max-age=0",
			},
			body: processed.body,
			phase: "appletv-sub",
			meta: {
				bridgedCount: processed.bridgedCount,
				reason: processed.reason,
				donorLang,
			},
		};
	}

	if (route === "__ds_vtt") {
		const donorLang = parseQueryParam(reqUrl, "dl") || "en";
		const br = parseQueryParam(reqUrl, "br");
		const effectiveShowOnly = isEnglishLangTag(donorLang) ? Boolean(settings.ShowOnly) : true;
		const cacheKey = buildAppleTvVttCacheKey({ sourceUrl, br, settings, effectiveShowOnly });
		const cachedBody = readAppleTvVttCache(cacheKey);
		if (cachedBody) {
			log.info(`vtt cache HIT (${cachedBody.length} chars) | donor=${donorLang}`);
			return {
				status: 200,
				headers: {
					"Content-Type": "text/vtt; charset=utf-8",
					"Cache-Control": "private, max-age=3600",
				},
				body: cachedBody,
				phase: "appletv-vtt-cache",
				meta: {
					cached: true,
					donorLang,
					chars: cachedBody.length,
				},
			};
		}

		const rangeHeader = parseByteRangeToHttpRange(br);
		const upstream = await httpRequest({
			method: "GET",
			url: sourceUrl,
			headers: filterUpstreamHeaders(request.headers, { rangeHeader }),
			timeout: 15,
		});
		if (!upstream || (upstream.status !== 200 && upstream.status !== 206) || typeof upstream.body !== "string") {
			return {
				status: 502,
				headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
				body: `WebVTT fetch failed (${upstream?.status || 0})`,
				phase: "appletv-vtt-err",
			};
		}

		const translated = await translateAppleTvVtt({
			vttBody: upstream.body,
			donorLang,
			settings,
			httpRequest,
			log,
		});

		if (translated.modified) {
			writeAppleTvVttCache(cacheKey, translated.body);
			const st = translated.stats || {};
			log.info(
				`vtt done in ${translated.elapsedMs}ms | donor=${donorLang} | ${translated.translatedCount}/${translated.cuesCount} cues | provider=${st.provider} model=${st.model} (ai=${st.geminiCues}, fb=${st.fallbackCues}) | tok=${st.promptTokens}in/${st.outputTokens}out (~$${Number(st.estimatedCostUsd || 0).toFixed(5)})`,
			);
		} else {
			log.info(`vtt passthrough (${translated.reason})`);
		}

		return {
			status: 200,
			headers: {
				"Content-Type": "text/vtt; charset=utf-8",
				"Cache-Control": translated.modified ? "private, max-age=3600" : "no-store",
			},
			body: translated.body,
			phase: "appletv-vtt",
			meta: {
				modified: translated.modified,
				reason: translated.reason || "ok",
				donorLang,
				cues: translated.cuesCount || 0,
				translated: translated.translatedCount || 0,
				elapsedMs: translated.elapsedMs || 0,
				stats: translated.stats || null,
				preview: translated.body ? translated.body.slice(0, 260) : "",
			},
		};
	}

	return {
		status: 404,
		headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
		body: "Unknown Apple TV bridge route",
		phase: "appletv-unknown-route",
	};
}

/**
 * Shadowrocket `type=http-request` runtime entry for Apple TV bridge (`/__ds_(master|sub|vtt)/`).
 */
if (typeof $request !== "undefined" && typeof $response === "undefined" && typeof $done === "function") {
	(async () => {
		const settings = loadSettings();
		const log = {
			debug: () => {},
			info: msg => console.log(`[DualSubs-AppleTV-Gemini][INFO] ${msg}`),
			warn: msg => console.log(`[DualSubs-AppleTV-Gemini][WARN] ${msg}`),
			error: msg => console.log(`[DualSubs-AppleTV-Gemini][ERROR] ${msg}`),
		};
		try {
			const out = await handleAppleTvBridgeRequest({
				request: $request,
				settings,
				log,
			});

			const devTelemetryUrl = "__DEV_TELEMETRY_URL__";
			if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined") {
				await new Promise(resolve => {
					const t = setTimeout(resolve, 350);
					try {
						$httpClient.post(
							{
								url: devTelemetryUrl,
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({
									ts: new Date().toISOString(),
									phase: out.phase,
									status: out.status,
									...(out.meta || {}),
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

			$done({
				response: {
					status: out.status,
					headers: out.headers,
					body: out.body,
				},
			});
		} catch (err) {
			log.error(`fatal: ${err?.stack || err}`);
			$done({
				response: {
					status: 500,
					headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
					body: `DualSubs AppleTV bridge error: ${err?.message || err}`,
				},
			});
		}
	})();
}
