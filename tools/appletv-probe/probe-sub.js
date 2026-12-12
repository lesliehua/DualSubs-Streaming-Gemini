(function () {
	"use strict";
	const TELEMETRY_URL = "http://{{HOST_PORT}}/telemetry";

	function queryValue(url, key) {
		const q = String(url || "").split("?")[1]?.split("#")[0] || "";
		for (const part of q.split("&")) {
			const eq = part.indexOf("=");
			const k = eq < 0 ? part : part.slice(0, eq);
			if (k === key) return decodeURIComponent(eq < 0 ? "" : part.slice(eq + 1));
		}
		return "";
	}

	function absoluteUrl(value, baseUrl) {
		if (!value) return value;
		if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
		const originMatch = String(baseUrl || "").match(/^(https?:\/\/[^/]+)/i);
		if (!originMatch) return value;
		if (value.startsWith("//")) return "https:" + value;
		if (value.startsWith("/")) return originMatch[1] + value;
		const basePath = String(baseUrl || "").replace(/^https?:\/\/[^/]+/i, "").split("?")[0];
		const dir = basePath.slice(0, basePath.lastIndexOf("/") + 1);
		const parts = (dir + value).split("/");
		const out = [];
		for (const p of parts) {
			if (!p || p === ".") continue;
			if (p === "..") out.pop();
			else out.push(p);
		}
		return originMatch[1] + "/" + out.join("/");
	}

	function shortUrl(u) {
		const m = String(u || "").match(/^(https?:\/\/[^/?#]+)([^?#]*)(?:\?([^#]*))?/i);
		if (!m) return String(u || "").slice(0, 140);
		return `${m[1]}${m[2]}${m[3] ? "?..." : ""}`;
	}

	function upstreamHeaders(reqHeaders) {
		const out = {};
		for (const k of Object.keys(reqHeaders || {})) {
			if (/^(?:host|content-length|accept-encoding|range)$/i.test(k)) continue;
			out[k] = reqHeaders[k];
		}
		return out;
	}

	function sendTelemetry(payload, cb) {
		if (typeof $httpClient === "undefined") return cb();
		let finished = false;
		const finish = () => {
			if (!finished) {
				finished = true;
				cb();
			}
		};
		const timer = setTimeout(finish, 400);
		try {
			$httpClient.post(
				{
					url: TELEMETRY_URL,
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(payload),
					timeout: 1,
				},
				() => {
					clearTimeout(timer);
					finish();
				},
			);
		} catch (_) {
			clearTimeout(timer);
			finish();
		}
	}

	function fail(status, msg) {
		$done({
			response: {
				status,
				headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
				body: String(msg),
			},
		});
	}

	try {
		const reqUrl = typeof $request !== "undefined" ? $request.url || "" : "";
		const reqHeaders = (typeof $request !== "undefined" && $request.headers) || {};
		const sourceUrl = queryValue(reqUrl, "src");
		if (!/^https:\/\/play(?:-edge)?\.itunes\.apple\.com\//i.test(sourceUrl)) {
			fail(400, "Invalid probe sub src");
			return;
		}

		$httpClient.get({ url: sourceUrl, headers: upstreamHeaders(reqHeaders), timeout: 12 }, (err, resp, data) => {
			if (err || !resp || Number(resp.status) !== 200 || typeof data !== "string" || !data.startsWith("#EXTM3U")) {
				sendTelemetry(
					{
						ts: new Date().toISOString(),
						phase: "probe-sub-err",
						sourceUrl: shortUrl(sourceUrl),
						status: resp ? resp.status : 0,
						err: String(err || "non-m3u8"),
					},
					() => fail(502, `Sub fetch failed: ${err || (resp && resp.status) || "empty"}`),
				);
				return;
			}

			const lineEnding = data.includes("\r\n") ? "\r\n" : "\n";
			const lines = data.replace(/\r\n?/g, "\n").split("\n");
			const segUrls = [];
			const durations = [];
			const byteRanges = [];
			const keys = [];
			let hasEndlist = false;
			let hasMap = false;

			const outLines = lines.map(line => {
				if (line.startsWith("#EXTINF:")) {
					const d = parseFloat(line.slice(8));
					if (!Number.isNaN(d)) durations.push(d);
					return line;
				}
				if (line.startsWith("#EXT-X-BYTERANGE:")) {
					byteRanges.push(line.slice(17).trim());
					return line;
				}
				if (line.startsWith("#EXT-X-KEY:")) {
					keys.push(line.slice(11).trim());
					return line;
				}
				if (line === "#EXT-X-ENDLIST") {
					hasEndlist = true;
					return line;
				}
				if (line.startsWith("#EXT-X-MAP:")) {
					hasMap = true;
					return line.replace(/URI="([^"]+)"/, (_, u) => `URI="${absoluteUrl(u, sourceUrl)}"`);
				}
				if (line && !line.startsWith("#")) {
					const abs = absoluteUrl(line.trim(), sourceUrl);
					segUrls.push(abs);
					return abs;
				}
				return line;
			});

			const minDur = durations.length ? Math.min(...durations) : 0;
			const maxDur = durations.length ? Math.max(...durations) : 0;
			const avgDur = durations.length
				? Number((durations.reduce((a, b) => a + b, 0) / durations.length).toFixed(2))
				: 0;
			const body = outLines.join(lineEnding);

			sendTelemetry(
				{
					ts: new Date().toISOString(),
					phase: "probe-m3u8-sub-playlist",
					url: shortUrl(sourceUrl),
					hasEndlist,
					hasMap,
					segmentCount: segUrls.length,
					durationSec: {
						min: minDur,
						max: maxDur,
						avg: avgDur,
						total: Number(durations.reduce((a, b) => a + b, 0).toFixed(1)),
					},
					byteRangeCount: byteRanges.length,
					sampleByteRanges: byteRanges.slice(0, 4),
					keys: keys.slice(0, 3),
					sampleSegments: [...segUrls.slice(0, 3), ...(segUrls.length > 3 ? [segUrls[segUrls.length - 1]] : [])].map(
						shortUrl,
					),
				},
				() =>
					$done({
						response: {
							status: 200,
							headers: {
								"Content-Type": "application/vnd.apple.mpegurl",
								"Cache-Control": "no-store",
							},
							body,
						},
					}),
			);
		});
	} catch (err) {
		console.log(`[AppleTV-Probe-Sub] error: ${err}`);
		fail(500, String(err));
	}
})();
