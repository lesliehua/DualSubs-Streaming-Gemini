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
		if (typeof body !== "string" || !body.length) {
			$done({});
			return;
		}

		const status = Number($response.status || 200);
		const reqHeaders = (typeof $request !== "undefined" && $request.headers) || {};
		const resHeaders = $response.headers || {};
		const clean = body.replace(/^\uFEFF/, "");
		const lines = clean.replace(/\r\n?/g, "\n").split("\n");
		const tsMap = lines.find(l => l.startsWith("X-TIMESTAMP-MAP=")) || "";
		const cueCount = lines.filter(l => l.includes("-->")).length;
		const hasStyle = lines.some(l => l.trim() === "STYLE");
		const hasRegion = lines.some(l => l.trim() === "REGION");

		sendTelemetry(
			{
				ts: new Date().toISOString(),
				phase: "probe-vtt",
				url: shortUrl(reqUrl),
				status,
				ua: getHeader(reqHeaders, "User-Agent"),
				reqRange: getHeader(reqHeaders, "Range") || "-",
				contentLength: getHeader(resHeaders, "Content-Length") || "-",
				contentRange: getHeader(resHeaders, "Content-Range") || "-",
				contentType: getHeader(resHeaders, "Content-Type") || "-",
				bodyChars: body.length,
				cueCount,
				tsMap,
				hasStyle,
				hasRegion,
				head: clean.slice(0, 520),
				tail: clean.length > 520 ? clean.slice(-220) : "",
			},
			() => $done({}),
		);
	} catch (err) {
		console.log(`[AppleTV-Probe-VTT] error: ${err}`);
		$done({});
	}
})();
