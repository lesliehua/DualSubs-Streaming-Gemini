import { loadSettings } from "../../core/utils/settings.mjs";
import { getHeader } from "../../core/utils/utf8.mjs";
import { loadKnownSegmentRanges, matchSubtitleRangeRequest } from "../../core/utils/segindex.mjs";
import { defaultHttpRequest } from "../../core/translators/fallback.mjs";
import { processNetflixResponse } from "./response.js";

/**
 * Pure async `http-request` handler for iOS/iPadOS/tvOS Native Netflix App (`AppleCoreMedia` HTTP 206).
 */
export async function processNetflixRequest({ request, settings, knownRanges, httpRequest = defaultHttpRequest, log }) {
	if (!settings.Switch) {
		return { handled: false, reason: "switch-off" };
	}

	const check = matchSubtitleRangeRequest({
		method: request?.method,
		headers: request?.headers,
		knownRanges,
	});

	if (!check.match) {
		return { handled: false, reason: check.source };
	}

	const upstreamHeaders = {
		Range: `bytes=${check.start}-${check.end}`,
		"User-Agent": getHeader(request.headers, "User-Agent") || "AppleCoreMedia/1.0.0",
		Accept: "*/*",
		"Accept-Encoding": "identity",
		"X-DualSubs-Internal": "1",
	};

	const upstream = await httpRequest({
		method: "GET",
		url: request.url,
		headers: upstreamHeaders,
		timeout: 12,
	});

	if (!upstream || (upstream.status !== 206 && upstream.status !== 200) || !upstream.body) {
		return { handled: false, reason: `upstream-empty-${upstream?.status || 0}` };
	}

	const translated = await processNetflixResponse({
		request,
		response: {
			status: upstream.status,
			headers: upstream.headers,
			body: upstream.body,
		},
		settings,
		httpRequest,
		log,
	});

	if (!translated.modified) {
		return { handled: false, reason: translated.reason, stats: translated.stats };
	}

	const contentRange = getHeader(translated.headers, "Content-Range") || getHeader(upstream.headers, "Content-Range");
	const contentType = getHeader(upstream.headers, "Content-Type") || "application/octet-stream";
	const outHeaders = {
		"Content-Type": contentType,
		"Content-Length": getHeader(translated.headers, "Content-Length"),
		"Accept-Ranges": "bytes",
	};
	if (upstream.status === 206 && contentRange) {
		outHeaders["Content-Range"] = contentRange;
	}

	return {
		handled: true,
		matchSource: check.source,
		status: upstream.status,
		headers: outHeaders,
		body: translated.body,
		cuesCount: translated.cuesCount,
		translatedCount: translated.translatedCount,
		elapsedMs: translated.elapsedMs,
		fitTier: translated.fitTier,
		fitted: translated.fitted,
		stats: translated.stats,
	};
}

if (typeof $request !== "undefined" && typeof $response === "undefined" && typeof $done === "function") {
	const reqMethod = String($request.method || "GET").toUpperCase();
	const reqUa = String(getHeader($request.headers, "User-Agent") || "");
	const reqRange = String(getHeader($request.headers, "Range") || "");
	const isInternal = Boolean(getHeader($request.headers, "X-DualSubs-Internal"));
	const rangeMatch = !isInternal && reqMethod === "GET" && reqUa.includes("AppleCoreMedia") ? reqRange.match(/^bytes=(\d+)-(\d+)$/i) : null;

	if (!rangeMatch || Number(rangeMatch[1]) < 150 || Number(rangeMatch[2]) > 1500000 || Number(rangeMatch[2]) - Number(rangeMatch[1]) + 1 > 160000) {
		$done({});
	} else {
		const knownRanges = loadKnownSegmentRanges();
		const precheck = matchSubtitleRangeRequest({
			method: $request.method,
			headers: $request.headers,
			knownRanges,
		});

		if (!precheck.match) {
			const devTelemetryUrl = "__DEV_TELEMETRY_URL__";
			if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined") {
				$httpClient.post(
					{
						url: devTelemetryUrl,
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							ts: new Date().toISOString(),
							phase: "netflix-req-skip",
							reason: precheck.source,
							range: reqRange,
							knownCount: knownRanges.size,
						}),
						timeout: 1,
					},
					() => $done({}),
				);
			} else {
				$done({});
			}
		} else {
			(async () => {
				const settings = loadSettings();
				const log = {
					debug: () => {},
					info: msg => console.log(`[DualSubs-NF-Gemini-Req][INFO] ${msg}`),
					warn: msg => console.log(`[DualSubs-NF-Gemini-Req][WARN] ${msg}`),
					error: msg => console.log(`[DualSubs-NF-Gemini-Req][ERROR] ${msg}`),
				};
				try {
					const result = await processNetflixRequest({
						request: $request,
						settings,
						knownRanges,
						log,
					});

					const devTelemetryUrl = "__DEV_TELEMETRY_URL__";
					if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined" && result.handled) {
						await new Promise(resolve => {
							const t = setTimeout(resolve, 350);
							try {
								$httpClient.post(
									{
										url: devTelemetryUrl,
										headers: { "Content-Type": "application/json" },
										body: JSON.stringify({
											ts: new Date().toISOString(),
											phase: "netflix-app-206",
											cues: result.cuesCount,
											translated: result.translatedCount,
											elapsedMs: result.elapsedMs,
											fitTier: result.fitTier,
											stats: result.stats || null,
											preview: result.body ? result.body.slice(0, 260) : "",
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

					if (result.handled) {
						$done({
							response: {
								status: result.status,
								headers: result.headers,
								body: result.body,
							},
						});
					} else {
						$done({});
					}
				} catch (err) {
					log.error(`fatal: ${err?.stack || err}`);
					$done({});
				}
			})();
		}
	}
}
