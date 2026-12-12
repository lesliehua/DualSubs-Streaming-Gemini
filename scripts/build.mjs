#!/usr/bin/env node
/**
 * Zero-dependency deterministic IIFE bundler for Shadowrocket JavaScriptCore runtime.
 * Produces:
 *   Release bundles:
 *     - dist/DualSubs.AppleTV.Gemini.uts.bundle.js
 *     - dist/DualSubs.AppleTV.Gemini.bridge.bundle.js
 *     - dist/DualSubs.Netflix.Gemini.request.bundle.js
 *     - dist/DualSubs.Netflix.Gemini.response.bundle.js
 *   Release Shadowrocket modules:
 *     - dist/DualSubs.Streaming.Gemini.srmodule   (Combined: Netflix App+Web + Apple TV App)
 *     - dist/DualSubs.AppleTV.Gemini.srmodule     (Standalone: Apple TV App)
 *     - dist/DualSubs.Netflix.Gemini.srmodule     (Standalone: Netflix App+Web)
 *   LAN Dev variants (*.dev.*, gitignored)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

const args = process.argv.slice(2);
const baseUrlIdx = args.indexOf("--base-url");
const releaseBaseUrl =
	baseUrlIdx !== -1 && args[baseUrlIdx + 1]
		? args[baseUrlIdx + 1].replace(/\/+$/, "")
		: "https://raw.githubusercontent.com/lesliehua/DualSubs-Streaming-Gemini/main/dist";

const CORE_TRANSLATION_MODULES = [
	"src/core/utils/utf8.mjs",
	"src/core/utils/sniff.mjs",
	"src/core/utils/lang.mjs",
	"src/core/utils/settings.mjs",
	"src/core/parsers/vtt.mjs",
	"src/core/translators/fallback.mjs",
	"src/core/translators/gemini.mjs",
	"src/core/translators/index.mjs",
];

const NETFLIX_SHARED_MODULES = [
	...CORE_TRANSLATION_MODULES,
	"src/core/utils/segindex.mjs",
	"src/core/parsers/ttml.mjs",
];

const APPLETV_UTS_MODULES = [
	"src/core/utils/lang.mjs",
	"src/platforms/appletv/hls.mjs",
	"src/platforms/appletv/uts.response.js",
];

const APPLETV_BRIDGE_MODULES = [
	...CORE_TRANSLATION_MODULES,
	"src/platforms/appletv/hls.mjs",
	"src/platforms/appletv/vttcache.mjs",
	"src/platforms/appletv/bridge.request.js",
];

function stripModuleSyntax(code) {
	return code
		.replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
		.replace(/^export\s+(?=(?:async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, "")
		.trim();
}

function buildBundle(moduleList, { label, devTelemetryUrl = "" }) {
	const header = [
		`/*!`,
		` * DualSubs: Streaming (Netflix + Apple TV, Gemini AI Edition for Shadowrocket) - ${label}`,
		` * Version: ${pkg.version}`,
		` * Built: ${new Date().toISOString()}`,
		` * License: Apache-2.0`,
		` */`,
		`(function () {`,
		`"use strict";`,
	].join("\n");

	const chunks = moduleList.map(relPath => {
		const raw = fs.readFileSync(path.join(ROOT, relPath), "utf8");
		const cleaned = stripModuleSyntax(raw);
		return `\n// ==== ${relPath} ====\n${cleaned}\n`;
	});

	const footer = `\n})();\n`;
	return (header + chunks.join("") + footer).replaceAll("__DEV_TELEMETRY_URL__", devTelemetryUrl);
}

function renderTemplate(tplName, vars) {
	let out = fs.readFileSync(path.join(ROOT, "templates", tplName), "utf8");
	const dateStr = new Date().toISOString().replace("T", " ").slice(0, 19);
	const allVars = { DATE: dateStr, VERSION: pkg.version, ...vars };
	for (const [k, v] of Object.entries(allVars)) {
		out = out.replaceAll(`{{${k}}}`, v);
	}
	return out;
}

fs.mkdirSync(DIST, { recursive: true });

// 1. Release bundles
const relAppleUts = buildBundle(APPLETV_UTS_MODULES, { label: "appletv-uts" });
const relAppleBridge = buildBundle(APPLETV_BRIDGE_MODULES, { label: "appletv-bridge" });
const relNfResp = buildBundle([...NETFLIX_SHARED_MODULES, "src/platforms/netflix/response.js"], { label: "netflix-response" });
const relNfReq = buildBundle(
	[...NETFLIX_SHARED_MODULES, "src/platforms/netflix/response.js", "src/platforms/netflix/request.js"],
	{ label: "netflix-request" },
);

fs.writeFileSync(path.join(DIST, "DualSubs.AppleTV.Gemini.uts.bundle.js"), relAppleUts, "utf8");
fs.writeFileSync(path.join(DIST, "DualSubs.AppleTV.Gemini.bridge.bundle.js"), relAppleBridge, "utf8");
fs.writeFileSync(path.join(DIST, "DualSubs.Netflix.Gemini.response.bundle.js"), relNfResp, "utf8");
fs.writeFileSync(path.join(DIST, "DualSubs.Netflix.Gemini.request.bundle.js"), relNfReq, "utf8");

// 2. Release modules (Combined + AppleTV standalone + Netflix standalone)
const relUrls = {
	APPLETV_UTS_URL: `${releaseBaseUrl}/DualSubs.AppleTV.Gemini.uts.bundle.js?v=${pkg.version}`,
	APPLETV_BRIDGE_URL: `${releaseBaseUrl}/DualSubs.AppleTV.Gemini.bridge.bundle.js?v=${pkg.version}`,
	NETFLIX_REQUEST_URL: `${releaseBaseUrl}/DualSubs.Netflix.Gemini.request.bundle.js?v=${pkg.version}`,
	NETFLIX_RESPONSE_URL: `${releaseBaseUrl}/DualSubs.Netflix.Gemini.response.bundle.js?v=${pkg.version}`,
};

fs.writeFileSync(
	path.join(DIST, "DualSubs.Streaming.Gemini.srmodule"),
	renderTemplate("DualSubs.Streaming.Gemini.srmodule.tpl", {
		NAME: "✨ DualSubs: 🍿 Streaming (Netflix + Apple TV · Gemini AI)",
		DESC: "合体主力版：Netflix（全端 App + 网页）与 Apple TV（原生 App 无中字自动 AI 上英下中）双语字幕（Shadowrocket 专用）",
		...relUrls,
	}),
	"utf8",
);

fs.writeFileSync(
	path.join(DIST, "DualSubs.AppleTV.Gemini.srmodule"),
	renderTemplate("DualSubs.AppleTV.Gemini.srmodule.tpl", {
		NAME: "✨ DualSubs: 📺 Apple TV (Gemini AI)",
		DESC: "独立版：Apple TV 原生 App 无官方中字影片自动注入 AI 上英下中双语字幕轨（已有官中自动跳过）",
		...relUrls,
	}),
	"utf8",
);

fs.writeFileSync(
	path.join(DIST, "DualSubs.Netflix.Gemini.srmodule"),
	renderTemplate("DualSubs.Netflix.Gemini.srmodule.tpl", {
		NAME: "✨ DualSubs: 🇳 Netflix (Gemini AI)",
		DESC: "独立版：Netflix 原生 App 与 Safari/Chrome 网页版 Gemini AI 双语字幕（Shadowrocket 专用）",
		...relUrls,
	}),
	"utf8",
);

// 3. LAN Dev bundles & modules (gitignored)
const devTs = Date.now();
const devTelemetry = "http://{{HOST_PORT}}/telemetry";
const devAppleUts = buildBundle(APPLETV_UTS_MODULES, { label: "appletv-uts (dev)", devTelemetryUrl: devTelemetry });
const devAppleBridge = buildBundle(APPLETV_BRIDGE_MODULES, { label: "appletv-bridge (dev)", devTelemetryUrl: devTelemetry });
const devNfResp = buildBundle([...NETFLIX_SHARED_MODULES, "src/platforms/netflix/response.js"], {
	label: "netflix-response (dev)",
	devTelemetryUrl: devTelemetry,
});
const devNfReq = buildBundle(
	[...NETFLIX_SHARED_MODULES, "src/platforms/netflix/response.js", "src/platforms/netflix/request.js"],
	{ label: "netflix-request (dev)", devTelemetryUrl: devTelemetry },
);

fs.writeFileSync(path.join(DIST, "DualSubs.AppleTV.Gemini.uts.dev.bundle.js"), devAppleUts, "utf8");
fs.writeFileSync(path.join(DIST, "DualSubs.AppleTV.Gemini.bridge.dev.bundle.js"), devAppleBridge, "utf8");
fs.writeFileSync(path.join(DIST, "DualSubs.Netflix.Gemini.response.dev.bundle.js"), devNfResp, "utf8");
fs.writeFileSync(path.join(DIST, "DualSubs.Netflix.Gemini.request.dev.bundle.js"), devNfReq, "utf8");

const devUrls = {
	APPLETV_UTS_URL: `http://{{HOST_PORT}}/dist/DualSubs.AppleTV.Gemini.uts.dev.bundle.js?v=${devTs}`,
	APPLETV_BRIDGE_URL: `http://{{HOST_PORT}}/dist/DualSubs.AppleTV.Gemini.bridge.dev.bundle.js?v=${devTs}`,
	NETFLIX_REQUEST_URL: `http://{{HOST_PORT}}/dist/DualSubs.Netflix.Gemini.request.dev.bundle.js?v=${devTs}`,
	NETFLIX_RESPONSE_URL: `http://{{HOST_PORT}}/dist/DualSubs.Netflix.Gemini.response.dev.bundle.js?v=${devTs}`,
};

fs.writeFileSync(
	path.join(DIST, "DualSubs.Streaming.Gemini.dev.srmodule"),
	renderTemplate("DualSubs.Streaming.Gemini.srmodule.tpl", {
		NAME: "🧪 DualSubs: 🍿 Streaming Gemini (LAN Dev)",
		DESC: "本地局域网联调版：Netflix (App+Web) + Apple TV (App) Gemini AI 双语字幕",
		...devUrls,
	}),
	"utf8",
);

fs.writeFileSync(
	path.join(DIST, "DualSubs.AppleTV.Gemini.dev.srmodule"),
	renderTemplate("DualSubs.AppleTV.Gemini.srmodule.tpl", {
		NAME: "🧪 DualSubs: 📺 Apple TV Gemini (LAN Dev)",
		DESC: "本地局域网联调版：仅 Apple TV 原生 App Gemini AI 双语字幕",
		...devUrls,
	}),
	"utf8",
);

console.log(`✅ Built DualSubs-Streaming-Gemini v${pkg.version}:`);
console.log(`   - dist/DualSubs.AppleTV.Gemini.uts.bundle.js     (${(Buffer.byteLength(relAppleUts) / 1024).toFixed(1)} KB)`);
console.log(`   - dist/DualSubs.AppleTV.Gemini.bridge.bundle.js  (${(Buffer.byteLength(relAppleBridge) / 1024).toFixed(1)} KB)`);
console.log(`   - dist/DualSubs.Netflix.Gemini.request.bundle.js (${(Buffer.byteLength(relNfReq) / 1024).toFixed(1)} KB)`);
console.log(`   - dist/DualSubs.Netflix.Gemini.response.bundle.js (${(Buffer.byteLength(relNfResp) / 1024).toFixed(1)} KB)`);
console.log(`   - dist/DualSubs.Streaming.Gemini.srmodule        (Combined: Netflix + Apple TV)`);
console.log(`   - dist/DualSubs.AppleTV.Gemini.srmodule          (Standalone: Apple TV)`);
console.log(`   - dist/DualSubs.Netflix.Gemini.srmodule          (Standalone: Netflix)`);
