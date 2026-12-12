/**
 * HTTP client adapter (Shadowrocket `$httpClient` + Node.js `fetch`)
 * and zero-key free fallback translator (Google iOS Mobile POST -> Bing Web Translator).
 */

const FALLBACK_LANG_MAP = {
	Google: {
		AUTO: "auto",
		EN: "en",
		"EN-US": "en",
		"EN-GB": "en",
		JA: "ja",
		KO: "ko",
		ES: "es",
		FR: "fr",
		DE: "de",
		IT: "it",
		PT: "pt",
		RU: "ru",
		ZH: "zh-CN",
		"ZH-HANS": "zh-CN",
		"ZH-HANT": "zh-TW",
		"ZH-HK": "zh-TW",
	},
	Microsoft: {
		AUTO: "",
		EN: "en",
		"EN-US": "en",
		"EN-GB": "en",
		JA: "ja",
		KO: "ko",
		ES: "es",
		FR: "fr",
		DE: "de",
		IT: "it",
		PT: "pt",
		RU: "ru",
		ZH: "zh-Hans",
		"ZH-HANS": "zh-Hans",
		"ZH-HANT": "zh-Hant",
		"ZH-HK": "yue",
	},
};

function fallbackMapLang(group, code) {
	const upper = String(code || "AUTO").toUpperCase();
	const table = FALLBACK_LANG_MAP[group] || FALLBACK_LANG_MAP.Google;
	return table[upper] ?? table[upper.split(/[-_]/)[0]] ?? (upper === "AUTO" ? (group === "Google" ? "auto" : "") : upper.toLowerCase());
}

/**
 * Default HTTP adapter supporting both Shadowrocket `$httpClient` and Node.js `fetch`.
 */
export function defaultHttpRequest(options) {
	const method = (options.method || "GET").toUpperCase();
	if (typeof $httpClient !== "undefined") {
		return new Promise((resolve, reject) => {
			const fn = method === "POST" ? $httpClient.post : $httpClient.get;
			const reqOpts = {
				url: options.url,
				headers: options.headers || {},
				timeout: options.timeout || 15,
			};
			if (method === "POST" && options.body !== undefined) {
				reqOpts.body = options.body;
			}
			fn.call($httpClient, reqOpts, (err, resp, data) => {
				if (err) return reject(new Error(String(err)));
				resolve({
					status: resp?.status || resp?.statusCode || 200,
					headers: resp?.headers || {},
					body: typeof data === "string" ? data : resp?.body || "",
				});
			});
		});
	}

	const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
	const timeoutMs = (options.timeout || 25) * 1000;
	const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

	return fetch(options.url, {
		method,
		headers: options.headers,
		body: method === "POST" ? options.body : undefined,
		signal: controller ? controller.signal : undefined,
	})
		.then(async resp => ({
			status: resp.status,
			headers: Object.fromEntries(resp.headers.entries()),
			body: await resp.text(),
		}))
		.finally(() => {
			if (timer) clearTimeout(timer);
		});
}

const FALLBACK_INLINE_BR = " ⟪BR⟫ ";
const FALLBACK_GOOGLE_COOLDOWN_KEY = "@DualSubs.Netflix.Gemini.GoogleCooldown";
const FALLBACK_BING_TOKEN_KEY = "@DualSubs.Netflix.Gemini.BingToken";

let fallbackGoogleCooldownUntil = 0;
let fallbackBingAuth = { ig: "", key: "", token: "", host: "www.bing.com", expiresAt: 0 };
let fallbackBingPromise = null;

function fallbackEncodeLine(line) {
	const raw = String(line ?? "").trim();
	return raw ? raw.replace(/\r?\n/g, FALLBACK_INLINE_BR) : "\u200b";
}

function fallbackDecodeLine(line) {
	return String(line ?? "")
		.replace(/\u200b/g, "")
		.replace(/\s*⟪\s*BR\s*⟫\s*/gi, "\n")
		.trim();
}

function fallbackIsGoogleInCooldown() {
	const now = Date.now();
	if (fallbackGoogleCooldownUntil > now) return true;
	try {
		if (typeof $persistentStore !== "undefined" && $persistentStore.read) {
			const val = Number($persistentStore.read(FALLBACK_GOOGLE_COOLDOWN_KEY) || 0);
			if (val > now) {
				fallbackGoogleCooldownUntil = val;
				return true;
			}
		}
	} catch (_) {}
	return false;
}

function fallbackTriggerGoogleCooldown(ms = 3 * 60 * 1000) {
	fallbackGoogleCooldownUntil = Date.now() + ms;
	try {
		if (typeof $persistentStore !== "undefined" && $persistentStore.write) {
			$persistentStore.write(String(fallbackGoogleCooldownUntil), FALLBACK_GOOGLE_COOLDOWN_KEY);
		}
	} catch (_) {}
}

export function resetFallbackState() {
	fallbackGoogleCooldownUntil = 0;
	fallbackBingAuth = { ig: "", key: "", token: "", host: "www.bing.com", expiresAt: 0 };
	fallbackBingPromise = null;
}

async function fallbackTranslateGoogleChunk(texts, source, target, httpRequest) {
	const sl = fallbackMapLang("Google", source);
	const tl = fallbackMapLang("Google", target);
	const joined = texts.map(fallbackEncodeLine).join("\n");

	const endpoints = [
		{
			url: `https://translate.google.com/translate_a/single?client=at&dt=t&dj=1&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&ie=UTF-8&oe=UTF-8`,
			ua: "GoogleTranslate/6.29.59279 (iPhone; iOS 15.4; en; iPhone14,2)",
		},
		{
			url: `https://translate.google.com/translate_a/single?client=it&dt=t&dj=1&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&ie=UTF-8&oe=UTF-8`,
			ua: "GoogleTranslate/6.29.59279 (iPhone; iOS 15.4; en; iPhone14,2)",
		},
		{
			url: `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t`,
			ua: "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
		},
	];

	let lastStatus = 0;
	let all429 = true;
	for (const ep of endpoints) {
		try {
			const resp = await httpRequest({
				method: "POST",
				url: ep.url,
				headers: {
					"Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
					"User-Agent": ep.ua,
					Accept: "*/*",
				},
				body: `q=${encodeURIComponent(joined)}`,
				timeout: 8,
			});
			lastStatus = resp.status;
			if (resp.status !== 429) all429 = false;
			if (resp.status >= 200 && resp.status < 300 && resp.body) {
				const parsed = JSON.parse(resp.body);
				let merged = "";
				if (Array.isArray(parsed?.sentences)) {
					merged = parsed.sentences.map(s => s?.trans || "").join("");
				} else if (Array.isArray(parsed) && Array.isArray(parsed[0])) {
					merged = parsed[0].map(seg => (Array.isArray(seg) ? seg[0] || "" : "")).join("");
				}
				if (merged) {
					const lines = merged.split(/\r?\n/);
					if (lines.length >= texts.length) {
						return lines.slice(0, texts.length).map(fallbackDecodeLine);
					}
				}
			}
		} catch (_) {
			all429 = false;
		}
	}

	const err = new Error(`Google fallback failed (status=${lastStatus})`);
	err.status = all429 && lastStatus === 429 ? 429 : lastStatus;
	throw err;
}

async function fallbackGetBingAuth(httpRequest, forceRefresh = false) {
	const now = Date.now();
	if (!forceRefresh && fallbackBingAuth.token && fallbackBingAuth.expiresAt > now + 15000) {
		return fallbackBingAuth;
	}
	if (!forceRefresh) {
		try {
			if (typeof $persistentStore !== "undefined" && $persistentStore.read) {
				const raw = $persistentStore.read(FALLBACK_BING_TOKEN_KEY);
				if (raw) {
					const obj = JSON.parse(raw);
					if (obj.token && obj.ig && obj.key && obj.expiresAt > now + 15000) {
						fallbackBingAuth = obj;
						return obj;
					}
				}
			}
		} catch (_) {}
	}

	if (fallbackBingPromise) return fallbackBingPromise;
	fallbackBingPromise = (async () => {
		const hosts = ["www.bing.com", "cn.bing.com"];
		let lastErr = null;
		for (const host of hosts) {
			try {
				const resp = await httpRequest({
					method: "GET",
					url: `https://${host}/translator`,
					headers: {
						"User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
						Accept: "text/html,application/xhtml+xml",
					},
					timeout: 8,
				});
				if (resp.status >= 200 && resp.status < 300 && resp.body) {
					const ig = resp.body.match(/IG:"([^"]+)"/)?.[1];
					const params = resp.body.match(/params_AbusePreventionHelper\s*=\s*\[(\d+),"([^"]+)"/);
					if (ig && params) {
						fallbackBingAuth = {
							ig,
							key: params[1],
							token: params[2],
							host,
							expiresAt: Date.now() + 25 * 60 * 1000,
						};
						try {
							if (typeof $persistentStore !== "undefined" && $persistentStore.write) {
								$persistentStore.write(JSON.stringify(fallbackBingAuth), FALLBACK_BING_TOKEN_KEY);
							}
						} catch (_) {}
						return fallbackBingAuth;
					}
				}
			} catch (e) {
				lastErr = e;
			}
		}
		throw lastErr || new Error("Bing fallback auth failed");
	})().finally(() => {
		fallbackBingPromise = null;
	});
	return fallbackBingPromise;
}

async function fallbackTranslateBingChunk(texts, source, target, httpRequest) {
	const from = fallbackMapLang("Microsoft", source) || "auto-detect";
	const to = fallbackMapLang("Microsoft", target) || "zh-Hans";
	const encoded = texts.map(fallbackEncodeLine);

	const subBatches = [];
	let cur = [];
	let curLen = 0;
	for (const line of encoded) {
		if (cur.length > 0 && curLen + line.length + 1 > 750) {
			subBatches.push(cur);
			cur = [];
			curLen = 0;
		}
		cur.push(line);
		curLen += line.length + 1;
	}
	if (cur.length > 0) subBatches.push(cur);

	const out = [];
	for (const sub of subBatches) {
		const joined = sub.join("\n");
		let auth = await fallbackGetBingAuth(httpRequest, false);
		let resp = await httpRequest({
			method: "POST",
			url: `https://${auth.host}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(auth.ig)}&IID=translator.5028.1`,
			headers: {
				"Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
				"User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
				Referer: `https://${auth.host}/translator`,
			},
			body: `&fromLang=${encodeURIComponent(from)}&text=${encodeURIComponent(joined)}&to=${encodeURIComponent(to)}&token=${encodeURIComponent(auth.token)}&key=${encodeURIComponent(auth.key)}`,
			timeout: 10,
		});

		let parsed = null;
		try {
			parsed = JSON.parse(resp.body || "null");
		} catch (_) {}

		if (!Array.isArray(parsed) || !parsed[0]?.translations?.[0]?.text) {
			auth = await fallbackGetBingAuth(httpRequest, true);
			resp = await httpRequest({
				method: "POST",
				url: `https://${auth.host}/ttranslatev3?isVertical=1&IG=${encodeURIComponent(auth.ig)}&IID=translator.5028.1`,
				headers: {
					"Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
					"User-Agent": "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
					Referer: `https://${auth.host}/translator`,
				},
				body: `&fromLang=${encodeURIComponent(from)}&text=${encodeURIComponent(joined)}&to=${encodeURIComponent(to)}&token=${encodeURIComponent(auth.token)}&key=${encodeURIComponent(auth.key)}`,
				timeout: 10,
			});
			parsed = JSON.parse(resp.body || "null");
		}

		if (!Array.isArray(parsed) || !parsed[0]?.translations?.[0]?.text) {
			throw new Error(`Bing fallback failed (status=${resp.status})`);
		}

		const translatedLines = parsed[0].translations[0].text.split(/\r?\n/).map(fallbackDecodeLine);
		for (let k = 0; k < sub.length; k++) {
			out.push(translatedLines[k] ?? "");
		}
	}
	return out;
}

/**
 * Translate a slice of lines using free Google mobile POST with automatic Bing fallback.
 */
export async function translateLinesFreeFallback(texts, { source = "AUTO", target = "ZH", httpRequest = defaultHttpRequest, log = () => {} } = {}) {
	if (!Array.isArray(texts) || texts.length === 0) return [];

	// Split into <= 40 lines / <= 1700 chars chunks for Google/Bing
	const chunks = [];
	let cur = [];
	let curChars = 0;
	for (let i = 0; i < texts.length; i++) {
		const raw = String(texts[i] ?? "").trim();
		const cost = raw.length + 1;
		if (cur.length > 0 && (cur.length >= 40 || curChars + cost > 1700)) {
			chunks.push(cur);
			cur = [];
			curChars = 0;
		}
		cur.push({ idx: i, text: raw });
		curChars += cost;
	}
	if (cur.length > 0) chunks.push(cur);

	const results = new Array(texts.length).fill("");
	for (const chunk of chunks) {
		const chunkTexts = chunk.map(c => c.text);
		let out = null;
		if (!fallbackIsGoogleInCooldown()) {
			try {
				out = await fallbackTranslateGoogleChunk(chunkTexts, source, target, httpRequest);
			} catch (err) {
				if (err?.status === 429) fallbackTriggerGoogleCooldown();
				log(`[Fallback] Google failed (${err.message}), trying Bing`);
			}
		}
		if (!out) {
			try {
				out = await fallbackTranslateBingChunk(chunkTexts, source, target, httpRequest);
			} catch (err) {
				log(`[Fallback] Bing failed (${err.message})`);
			}
		}
		if (out) {
			for (let j = 0; j < chunk.length; j++) {
				results[chunk[j].idx] = out[j] || "";
			}
		}
	}
	return results;
}
