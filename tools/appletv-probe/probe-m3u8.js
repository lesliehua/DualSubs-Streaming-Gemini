(function () {
	"use strict";
	const TELEMETRY_URL = "http://{{HOST_PORT}}/telemetry";

	function getHeader(headers, name) {
		if (!headers) return "";
		const target = name.toLowerCase();
		for (const k of Object.keys(headers)) {
			if (k.toLowerCase() === target) return headers[k];
		}
		return "";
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

	try {
		const body = typeof $response !== "undefined" ? $response.body : "";
		const reqUrl = typeof $request !== "undefined" ? $request.url || "" : "";
		if (typeof body !== "string" || !body.startsWith("#EXTM3U")) {
			$done({});
			return;
		}

		const lines = body.replace(/\r\n?/g, "\n").split("\n");
		const ua = getHeader(typeof $request !== "undefined" ? $request.headers : {}, "User-Agent");
		const isMaster = lines.some(l => l.startsWith("#EXT-X-STREAM-INF:") || l.startsWith("#EXT-X-MEDIA:"));

		if (isMaster) {
			const subTracks = [];
			const sessionData = [];
			for (const line of lines) {
				if (line.startsWith("#EXT-X-MEDIA:") && /TYPE=SUBTITLES/.test(line)) {
					const a = parseAttrs(line);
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
						uri: a.URI ? shortUrl(a.URI) : "",
					});
				} else if (line.startsWith("#EXT-X-SESSION-DATA:")) {
					const a = parseAttrs(line);
					if (/adam|title|asset|content/i.test(a["DATA-ID"] || "")) {
						sessionData.push({ id: a["DATA-ID"], value: a.VALUE });
					}
				}
			}

			const hasOfficialZh = subTracks.some(
				t => /^zh(?:-|$)/i.test(t.lang) && String(t.forced).toUpperCase() !== "YES",
			);
			const enTracks = subTracks.filter(
				t => /^en(?:-|$)/i.test(t.lang) && String(t.forced).toUpperCase() !== "YES",
			);

			sendTelemetry(
				{
					ts: new Date().toISOString(),
					phase: "probe-m3u8-master",
					url: shortUrl(reqUrl),
					ua,
					bodyBytes: body.length,
					subtitleTrackCount: subTracks.length,
					hasOfficialZh,
					enTrackCount: enTracks.length,
					sessionData,
					subTracks: subTracks.slice(0, 40),
				},
				() => $done({}),
			);
			return;
		}

		// Media Playlist: only log if it references .webvtt or subtitles
		const segUrls = [];
		const durations = [];
		const byteRanges = [];
		const keys = [];
		let hasEndlist = false;
		let hasMap = false;

		for (const line of lines) {
			if (line.startsWith("#EXTINF:")) {
				const d = parseFloat(line.slice(8));
				if (!Number.isNaN(d)) durations.push(d);
			} else if (line.startsWith("#EXT-X-BYTERANGE:")) {
				byteRanges.push(line.slice(17).trim());
			} else if (line.startsWith("#EXT-X-KEY:")) {
				keys.push(line.slice(11).trim());
			} else if (line === "#EXT-X-ENDLIST") {
				hasEndlist = true;
			} else if (line.startsWith("#EXT-X-MAP:")) {
				hasMap = true;
			} else if (line && !line.startsWith("#")) {
				segUrls.push(line.trim());
			}
		}

		const isSubtitlePlaylist =
			segUrls.some(u => /\.webvtt(?:[?#]|$)/i.test(u)) || /subtitle|webvtt|vtt/i.test(reqUrl);
		if (!isSubtitlePlaylist) {
			$done({});
			return;
		}

		const minDur = durations.length ? Math.min(...durations) : 0;
		const maxDur = durations.length ? Math.max(...durations) : 0;
		const avgDur = durations.length
			? Number((durations.reduce((a, b) => a + b, 0) / durations.length).toFixed(2))
			: 0;

		sendTelemetry(
			{
				ts: new Date().toISOString(),
				phase: "probe-m3u8-sub-playlist",
				url: shortUrl(reqUrl),
				ua,
				hasEndlist,
				hasMap,
				segmentCount: segUrls.length,
				durationSec: { min: minDur, max: maxDur, avg: avgDur, total: Number(durations.reduce((a, b) => a + b, 0).toFixed(1)) },
				byteRangeCount: byteRanges.length,
				sampleByteRanges: byteRanges.slice(0, 4),
				keys: keys.slice(0, 3),
				sampleSegments: [...segUrls.slice(0, 3), ...(segUrls.length > 3 ? [segUrls[segUrls.length - 1]] : [])].map(shortUrl),
			},
			() => $done({}),
		);
	} catch (err) {
		console.log(`[AppleTV-Probe-M3U8] error: ${err}`);
		$done({});
	}
})();
