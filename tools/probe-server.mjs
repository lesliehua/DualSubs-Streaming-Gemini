#!/usr/bin/env node
/**
 * Phase 1 Read-Only Probe Server for Apple TV Subtitle Structure Discovery.
 * Serves the temporary probe `.srmodule` & probe scripts on LAN and records structured telemetry.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PROBE_DIR = path.join(__dirname, "appletv-probe");
const LOG_DIR = path.join(ROOT, "logs");
const LOG_FILE = path.join(LOG_DIR, "appletv-probe-session.jsonl");
const PORT = Number(process.env.PORT || 8789);
const BOOT_TS = Date.now();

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
		const probeModuleUrl = `http://${hostPort}/probe/AppleTV.Probe.srmodule`;
		const probeInstall = `shadowrocket://install?module=${encodeURIComponent(probeModuleUrl)}`;
		res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
		res.end(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Apple TV 只读字幕探针服务</title>
<style>body{font-family:-apple-system,sans-serif;max-width:680px;margin:24px auto;padding:0 16px;line-height:1.6}
code{background:#f2f2f7;padding:2px 6px;border-radius:4px;word-break:break-all}
.btn{display:inline-block;background:#007aff;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none;margin:8px 8px 8px 0;font-weight:600}
.card{border:1px solid #e5e5ea;border-radius:12px;padding:14px 16px;margin:14px 0}</style>
</head><body>
<h2>🧪 Apple TV 字幕协议只读探针</h2>
<p>局域网地址：<code>http://${hostPort}</code> | 已收到遥测：<strong>${eventCount}</strong></p>
<div class="card">
  <h3>安装只读探针模块到 Shadowrocket</h3>
  <p><a class="btn" href="${probeInstall}">一键安装探针模块</a></p>
  <p>或手动添加模块 URL：<br><code>${probeModuleUrl}</code></p>
  <p><small>提示：探针不修改字幕，不影响现有 Netflix 模块；若此前装过 <code>rexchen1803</code> 的 Apple TV 模块请先临时关闭，以免重复拦截 <code>uts-api</code>。</small></p>
</div>
<p><a href="/logs">查看原始 JSONL 抓包日志</a></p>
</body></html>`);
		return;
	}

	if (req.method === "GET" && pathname === "/probe/AppleTV.Probe.srmodule") {
		const tpl = fs.readFileSync(path.join(PROBE_DIR, "AppleTV.Probe.srmodule.tpl"), "utf8");
		const dateStr = new Date().toISOString().replace("T", " ").slice(0, 19);
		const content = tpl
			.replaceAll("{{HOST_PORT}}", hostPort)
			.replaceAll("{{DATE}}", dateStr)
			.replaceAll("{{TS}}", String(Date.now()));
		console.log(`[PROBE] Served AppleTV.Probe.srmodule to ${req.socket.remoteAddress}`);
		res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
		res.end(content);
		return;
	}

	if (req.method === "GET" && pathname.startsWith("/probe/") && pathname.endsWith(".js")) {
		const fileName = path.basename(pathname);
		const filePath = path.join(PROBE_DIR, fileName);
		if (!fs.existsSync(filePath)) {
			res.writeHead(404, { "Content-Type": "text/plain" });
			res.end("Not found");
			return;
		}
		const content = fs.readFileSync(filePath, "utf8").replaceAll("{{HOST_PORT}}", hostPort);
		console.log(`[PROBE] Served /probe/${fileName} to ${req.socket.remoteAddress}`);
		res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-store" });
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

			if (record.phase === "probe-uts") {
				console.log(
					`#${eventCount} [UTS] found=${record.foundCount} rewritten=${record.rewrittenCount} | ${record.reqSummary}`,
				);
			} else if (record.phase === "probe-m3u8-master") {
				console.log(
					`#${eventCount} [MASTER] subTracks=${record.subtitleTrackCount} hasZh=${record.hasOfficialZh} enTracks=${record.enTrackCount} | ${record.url}`,
				);
			} else if (record.phase === "probe-m3u8-sub-playlist") {
				console.log(
					`#${eventCount} [SUB-PLAYLIST] segs=${record.segmentCount} dur=${record.durationSec?.min}-${record.durationSec?.max}s (avg=${record.durationSec?.avg}s) byteRanges=${record.byteRangeCount} keys=${record.keys?.length || 0} | ${record.url}`,
				);
			} else if (record.phase === "probe-vtt") {
				console.log(
					`#${eventCount} [VTT] status=${record.status} range=${record.reqRange} cues=${record.cueCount} bytes=${record.bodyChars} tsMap=${record.tsMap || "NONE"} | ${record.url}`,
				);
			} else {
				console.log(`#${eventCount} [${record.phase || "event"}]`);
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
	console.log(`🧪 Apple TV Subtitle Probe Server listening on 0.0.0.0:${PORT}`);
	for (const ip of ips) {
		console.log(`   - http://${ip.address}:${PORT}/  (${ip.name})`);
	}
	console.log(`   Telemetry log -> ${LOG_FILE}`);
});
