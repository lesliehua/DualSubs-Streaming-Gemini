(function () {
	"use strict";
	const TELEMETRY_URL = "http://{{HOST_PORT}}/telemetry";
	const SUB_BRIDGE_PREFIX = "https://hls-amt.itunes.apple.com/__ds_probe_sub/playlist.m3u8?src=";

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

	function parseAttrs(line) {
		const idx = line.indexOf(":");
		if (idx < 0) return {};
		const text = line.slice(idx + 1);
		const out = {};
		let quoted = false;
		let start = 0;
		for (let i = 0; i <= text.length; i++) {
			const ch = text.charAt(i);
			if (ch === '"') quoted = !quoted;
			if ((ch === "," && !quoted) || i === text.length) {
				const part = text.slice(start, i);
				start = i + 1;
				const eq = part.indexOf("=");
				if (eq > 0) {
					const k = part.slice(0, eq).trim();
					let v = part.slice(eq + 1).trim();
					if (v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1);
					out[k] = v;
				}
			}
		}
		return out;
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
			fail(400, "Invalid probe master src");
			return;
		}

		$httpClient.get({ url: sourceUrl, headers: upstreamHeaders(reqHeaders), timeout: 12 }, (err, resp, data) => {
			if (err || !resp || Number(resp.status) !== 200 || typeof data !== "string" || !data.startsWith("#EXTM3U")) {
				sendTelemetry(
					{
						ts: new Date().toISOString(),
						phase: "probe-master-err",
						sourceUrl: shortUrl(sourceUrl),
						status: resp ? resp.status : 0,
						err: String(err || "non-m3u8"),
					},
					() => fail(502, `Master fetch failed: ${err || (resp && resp.status) || "empty"}`),
				);
				return;
			}

			const lineEnding = data.includes("\r\n") ? "\r\n" : "\n";
			const lines = data.replace(/\r\n?/g, "\n").split("\n");
			const subTracks = [];
			const sessionData = [];

			const outLines = lines.map(line => {
				if (!line) return line;
				if (!line.startsWith("#")) {
					return absoluteUrl(line, sourceUrl);
				}
				if (line.startsWith("#EXT-X-SESSION-DATA:")) {
					const a = parseAttrs(line);
					if (/adam|title|asset|content/i.test(a["DATA-ID"] || "")) {
						sessionData.push({ id: a["DATA-ID"], value: a.VALUE });
					}
				}
				if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=SUBTITLES/.test(line)) {
					const a = parseAttrs(line);
					const absUri = a.URI ? absoluteUrl(a.URI, sourceUrl) : "";
					subTracks.push({
						lang: a.LANGUAGE || "",
						name: a.NAME || "",
						group: a["GROUP-ID"] || "",
						pathway: a["PATHWAY-ID"] || "",
						forced: a.FORCED || "",
						default: a.DEFAULT || "",
						autoselect: a.AUTOSELECT || "",
						chars: a.CHARACTERISTICS || "",
						stableId: a["STABLE-RENDITION-ID"] || "",
						uri: absUri ? shortUrl(absUri) : "",
					});
					if (absUri && /^https:\/\/play(?:-edge)?\.itunes\.apple\.com\//i.test(absUri)) {
						const bridged = SUB_BRIDGE_PREFIX + encodeURIComponent(absUri);
						return line.replace(/URI="([^"]+)"/, `URI="${bridged}"`);
					}
					return line.replace(/URI="([^"]+)"/, (_, u) => `URI="${absoluteUrl(u, sourceUrl)}"`);
				}
				return line.replace(/([A-Z0-9-]*URI)="([^"]+)"/g, (_, name, value) => `${name}="${absoluteUrl(value, sourceUrl)}"`);
			});

			const hasOfficialZh = subTracks.some(
				t => /^zh(?:-|$)/i.test(t.lang) && String(t.forced).toUpperCase() !== "YES",
			);
			const enTracks = subTracks.filter(
				t => /^en(?:-|$)/i.test(t.lang) && String(t.forced).toUpperCase() !== "YES",
			);
			const body = outLines.join(lineEnding);

			sendTelemetry(
				{
					ts: new Date().toISOString(),
					phase: "probe-m3u8-master",
					url: shortUrl(sourceUrl),
					bodyBytes: data.length,
					subtitleTrackCount: subTracks.length,
					hasOfficialZh,
					enTrackCount: enTracks.length,
					sessionData,
					subTracks: subTracks.slice(0, 40),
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
		console.log(`[AppleTV-Probe-Master] error: ${err}`);
		fail(500, String(err));
	}
})();
