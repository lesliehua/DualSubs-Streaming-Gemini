#!/usr/bin/env node
/**
 * Local LAN Dev & Telemetry Server for DualSubs-Streaming-Gemini (Netflix + Apple TV).
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const LOG_DIR = path.join(ROOT, "logs");
const LOG_FILE = path.join(LOG_DIR, "streaming-dev-session.jsonl");
const PORT = Number(process.env.PORT || 8789);

fs.mkdirSync(LOG_DIR, { recursive: true });

function getLanIps() {
	const nets = os.networkInterfaces();
	const ips = [];
	for (const [name, list] of Object.entries(nets)) {
		for (const item of list || []) {
			if (item.family === "IPv4" && !item.internal) {
				ips.push({ name, address: item.address });
			}
		}
	}
	ips.sort((a, b) => {
		if (a.name === "en0" && b.name !== "en0") return -1;
		if (b.name === "en0" && a.name !== "en0") return 1;
		return a.address.localeCompare(b.address);
	});
	return ips;
}

function resolveHostPort(req) {
	if (req.headers.host) return req.headers.host;
	const ips = getLanIps();
	return `${ips[0]?.address || "127.0.0.1"}:${PORT}`;
}

let eventCount = 0;

const server = http.createServer((req, res) => {
	const hostPort = resolveHostPort(req);
	const urlObj = new URL(req.url || "/", `http://${hostPort}`);
	const pathname = urlObj.pathname;

	if (req.method === "GET" && pathname === "/") {
		const combinedUrl = `http://${hostPort}/dist/DualSubs.Streaming.Gemini.dev.srmodule`;
		const appleOnlyUrl = `http://${hostPort}/dist/DualSubs.AppleTV.Gemini.dev.srmodule`;
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
		res.end(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DualSubs Streaming (Netflix + Apple TV · Gemini AI) 联调服务</title>
<style>body{font-family:-apple-system,sans-serif;max-width:680px;margin:24px auto;padding:0 16px;line-height:1.6}
code{background:#f2f2f7;padding:2px 6px;border-radius:4px;word-break:break-all}
.btn{display:inline-block;background:#34c759;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;margin:8px 8px 8px 0;font-weight:600}
.btn2{background:#007aff}
.card{border:1px solid #e5e5ea;border-radius:12px;padding:14px 16px;margin:14px 0}</style>
</head><body>
<h2>🍿 DualSubs Streaming (Netflix + Apple TV · Gemini AI) 局域网联调</h2>
<p>局域网地址：<code>http://${hostPort}</code> | 已收到遥测：<strong>${eventCount}</strong></p>
<div class="card">
  <h3>🏆 合体联调模块（Netflix + Apple TV）</h3>
  <p><a class="btn" href="shadowrocket://install?module=${encodeURIComponent(combinedUrl)}">一键安装合体版</a></p>
  <p><code>${combinedUrl}</code></p>
  <p><small>安装前请关闭旧版 Netflix 模块、探针模块及 <code>rexchen1803</code> Apple TV 模块（避免域名重复拦截）；本机若已存过旧 Netflix 的 Gemini Key 会自动继承。</small></p>
</div>
<div class="card">
  <h3>📺 仅 Apple TV 独立联调模块</h3>
  <p><a class="btn btn2" href="shadowrocket://install?module=${encodeURIComponent(appleOnlyUrl)}">一键安装 Apple TV 独立版</a></p>
  <p><code>${appleOnlyUrl}</code></p>
</div>
<p><a href="/logs">查看实时遥测日志</a></p>
</body></html>`);
		return;
	}

	if (req.method === "GET" && pathname.startsWith("/dist/")) {
		const fileName = path.basename(pathname);
		const filePath = path.join(ROOT, "dist", fileName);
		if (!fs.existsSync(filePath)) {
			res.writeHead(404, { "Content-Type": "text/plain" });
			res.end("Not found. Run `npm run build` first.");
			return;
		}
		const content = fs.readFileSync(filePath, "utf8").replaceAll("{{HOST_PORT}}", hostPort);
		const contentType = fileName.endsWith(".js") ? "application/javascript; charset=utf-8" : "text/plain; charset=utf-8";
		console.log(`[SERVER] Served /dist/${fileName} to ${req.socket.remoteAddress}`);
		res.writeHead(200, { "Content-Type": contentType, "Cache-Control": "no-store" });
		res.end(content);
		return;
	}

	if (req.method === "POST" && pathname === "/telemetry") {
		let body = "";
		req.on("data", chunk => {
			body += chunk;
			if (body.length > 2 * 1024 * 1024) req.destroy();
		});
		req.on("end", () => {
			eventCount++;
			let payload = {};
			try {
				payload = JSON.parse(body || "{}");
			} catch (_) {
				payload = { raw: body.slice(0, 300) };
			}
			const record = { seq: eventCount, receivedAt: new Date().toISOString(), ...payload };
			fs.appendFileSync(LOG_FILE, `${JSON.stringify(record)}\n`, "utf8");

			const st = record.stats || {};
			if (record.phase === "appletv-uts") {
				console.log(`#${eventCount} [APPLETV-UTS] status=${record.status} len=${record.bodyLen} rewritten=${record.rewrittenCount} hasPlay=${record.hasPlayDomain} | ${record.reqUrl}`);
			} else if (record.phase === "appletv-master") {
				console.log(
					`#${eventCount} [APPLETV-MASTER] "${record.title || "-"}" injected=${record.injected} (${record.reason}) donor=${record.donorLang || "-"} track="${record.trackName || "-"}"`,
				);
			} else if (record.phase === "appletv-sub") {
				console.log(`#${eventCount} [APPLETV-SUB] bridged=${record.bridgedCount} (${record.reason}) donor=${record.donorLang}`);
			} else if (record.phase === "netflix-segindex") {
				console.log(`#${eventCount} [NETFLIX-SEGINDEX] cached ${record.count} ranges: ${(record.ranges || []).slice(0, 4).join(", ")}`);
			} else if (record.phase === "netflix-req-skip") {
				console.log(`#${eventCount} [NETFLIX-SKIP] reason=${record.reason} range=${record.range} known=${record.knownCount}`);
			} else if (record.phase === "appletv-vtt-cache") {
				console.log(`#${eventCount} [APPLETV-VTT-CACHE] HIT ${record.chars} chars (0ms, $0) | donor=${record.donorLang}`);
			} else if (record.phase === "appletv-vtt" || record.phase === "netflix-app-206" || record.phase === "netflix-web-resp") {
				console.log(
					`#${eventCount} [${record.phase.toUpperCase()}] ${record.translated}/${record.cues} cues in ${record.elapsedMs}ms | provider=${st.provider || "-"} model=${st.model || "-"} (ai=${st.geminiCues ?? "-"}, fb=${st.fallbackCues ?? "-"}) | tok=${st.promptTokens || 0}in/${st.outputTokens || 0}out`,
				);
			} else {
				console.log(`#${eventCount} [${record.phase || "event"}] status=${record.status || "-"} ${record.reason || ""}`);
			}

			res.writeHead(200, { "Content-Type": "application/json" });
			res.end('{"ok":true}');
		});
		return;
	}

	if (req.method === "GET" && pathname === "/logs") {
		const content = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, "utf8") : "";
		res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
		res.end(content || "(no events yet)");
		return;
	}

	res.writeHead(404, { "Content-Type": "text/plain" });
	res.end("Not found");
});

server.listen(PORT, "0.0.0.0", () => {
	const ips = getLanIps();
	console.log(`🍿 DualSubs-Streaming-Gemini LAN Dev Server listening on 0.0.0.0:${PORT}`);
	for (const ip of ips) {
		console.log(`   - http://${ip.address}:${PORT}/  (${ip.name})`);
	}
	console.log(`   Telemetry log -> ${LOG_FILE}`);
});
