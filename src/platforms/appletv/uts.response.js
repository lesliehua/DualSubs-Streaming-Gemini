import { rewriteUtsPayload } from "./hls.mjs";

/**
 * Shadowrocket `type=http-response` runtime entry for Apple TV `uts-api.itunes.apple.com`.
 * Rewrites `play(-edge).itunes.apple.com` / `hls.itunes.apple.com` `hlsUrl` fields to our
 * real-DNS `hls-amt` bridge so AVPlayer bypasses SSL Pinning seamlessly.
 */
if (typeof $response !== "undefined" && typeof $done === "function") {
	try {
		const rawBody = $response.body;
		const res = rewriteUtsPayload(rawBody);
		const out = {};

		if (res.modified) {
			const outHeaders = {};
			for (const k of Object.keys($response.headers || {})) {
				if (/^(?:etag|cache-control|content-length)$/i.test(k)) continue;
				outHeaders[k] = $response.headers[k];
			}
			outHeaders["Cache-Control"] = "no-store";
			out.headers = outHeaders;
			out.body = res.body;
		}

		const devTelemetryUrl = "__DEV_TELEMETRY_URL__";
		if (devTelemetryUrl.startsWith("http") && typeof $httpClient !== "undefined") {
			const reqUrl = typeof $request !== "undefined" ? String($request.url || "").split("?")[0] : "";
			let doneCalled = false;
			const finish = () => {
				if (!doneCalled) {
					doneCalled = true;
					$done(out);
				}
			};
			const t = setTimeout(finish, 250);
			try {
				$httpClient.post(
					{
						url: devTelemetryUrl,
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							ts: new Date().toISOString(),
							phase: "appletv-uts",
							status: $response.status || 200,
							bodyLen: typeof rawBody === "string" ? rawBody.length : 0,
							reqUrl,
							modified: res.modified,
							rewrittenCount: res.rewrittenCount,
							hasPlayDomain: typeof rawBody === "string" && /(?:play(?:-edge)?|hls)\.itunes\.apple\.com/i.test(rawBody),
						}),
						timeout: 1,
					},
					() => {
						clearTimeout(t);
						finish();
					},
				);
			} catch (_) {
				clearTimeout(t);
				finish();
			}
		} else {
			$done(out);
		}
	} catch (err) {
		console.log(`[DualSubs-AppleTV-UTS][ERROR] ${err?.stack || err}`);
		$done({});
	}
}
