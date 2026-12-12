(function () {
	"use strict";
	const TELEMETRY_URL = "http://{{HOST_PORT}}/telemetry";
	const BRIDGE_PREFIX = "https://hls-amt.itunes.apple.com/__ds_probe_master/playlist.m3u8?src=";

	function getHeader(headers, name) {
		if (!headers) return "";
		const target = name.toLowerCase();
		for (const k of Object.keys(headers)) {
			if (k.toLowerCase() === target) return headers[k];
		}
		return "";
	}

	function summarizeUrl(u) {
		const m = String(u || "").match(/^(https?:\/\/[^/?#]+)([^?#]*)(?:\?([^#]*))?/i);
		if (!m) return String(u || "").slice(0, 120);
		const q = m[3] || "";
		const keep = [];
		for (const part of q.split("&")) {
			const eq = part.indexOf("=");
			const k = eq < 0 ? part : part.slice(0, eq);
			if (/^(?:a|id|mainAssetAdamId|adamId|playableId|referenceId|sf|l|locale)$/i.test(k)) {
				keep.push(part);
			}
		}
		return `${m[1]}${m[2]}${keep.length ? `?${keep.join("&")}` : ""}`;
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
		const rawBody = typeof $response !== "undefined" ? $response.body : "";
		if (typeof rawBody !== "string" || !rawBody.includes("hlsUrl")) {
			$done({});
			return;
		}
		const obj = JSON.parse(rawBody);
		const foundUrls = [];
		let rewrittenCount = 0;

		function walk(node) {
			if (Array.isArray(node)) {
				for (let i = 0; i < node.length; i++) walk(node[i]);
				return;
			}
			if (!node || typeof node !== "object") return;
			for (const key of Object.keys(node)) {
				const val = node[key];
				if (key === "hlsUrl" && typeof val === "string" && /^https:\/\/play(?:-edge)?\.itunes\.apple\.com\/.*\.m3u8/i.test(val)) {
					foundUrls.push({
						key,
						summary: summarizeUrl(val),
					});
					node[key] = BRIDGE_PREFIX + encodeURIComponent(val);
					rewrittenCount++;
				} else if (val && typeof val === "object") {
					walk(val);
				}
			}
		}

		walk(obj);

		if (rewrittenCount === 0) {
			$done({});
			return;
		}

		const reqUrl = typeof $request !== "undefined" ? $request.url || "" : "";
		const ua = getHeader(typeof $request !== "undefined" ? $request.headers : {}, "User-Agent");

		sendTelemetry(
			{
				ts: new Date().toISOString(),
				phase: "probe-uts",
				reqSummary: summarizeUrl(reqUrl),
				ua,
				rewrittenCount,
				foundCount: foundUrls.length,
				urls: foundUrls.slice(0, 8),
			},
			() => $done({ body: JSON.stringify(obj) }),
		);
	} catch (err) {
		console.log(`[AppleTV-Probe-UTS] error: ${err}`);
		$done({});
	}
})();
