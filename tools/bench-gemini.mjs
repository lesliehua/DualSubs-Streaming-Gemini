#!/usr/bin/env node
/**
 * Local benchmark & side-by-side quality/latency/cost evaluator for Google AI Studio models.
 *
 * Usage:
 *   GEMINI_API_KEY="AIza..." npm run bench
 *   GEMINI_API_KEY="AIza..." node tools/bench-gemini.mjs --models gemini-3.5-flash-lite,gemini-3.8-flash
 */
import { translateLinesWithGemini } from "../src/core/translators/index.mjs";

const SAMPLE_CUES = [
	"[sighs heavily]",
	"You gotta be kidding me.",
	"After everything we went through in Chicago, you're just gonna walk away?",
	"- I'm not walking away, Marcus.\n- Sure looks like it from where I'm standing.",
	"Don't pull that card on me. You knew the risks when you signed on.",
	"Look, the feds are breathing down our necks.",
	"If we don't flip the ledger by midnight, we're both toast.",
	"No offense, Elena, but you've been saying that since Tuesday.",
	"Yeah, well, Tuesday they didn't have a wiretap on my brother's phone.",
	"[door slams]",
	"Cut the crap! Who tipped them off?",
	"Take a wild guess. The only guy in this room who suddenly bought a boat.",
	"Whoa, easy! That was my grandmother's inheritance, man.",
	"Your grandmother lived in a trailer park in Ohio, Danny.",
	"Hey, she was very frugal! Don't judge her!",
	"[chuckles softly]",
	"God, I'm surrounded by idiots.",
	"Alright, listen up. Plan B is officially a go.",
	"Wait—what the hell is Plan B?",
	"We burn the whole thing down and start over in Lisbon.",
];

const args = process.argv.slice(2);
const modelsIdx = args.indexOf("--models");
const modelList =
	modelsIdx !== -1 && args[modelsIdx + 1]
		? args[modelsIdx + 1]
				.split(",")
				.map(s => s.trim())
				.filter(Boolean)
		: ["gemini-3.5-flash-lite"];

const thinkingIdx = args.indexOf("--thinking");
const thinkingLevel = thinkingIdx !== -1 && args[thinkingIdx + 1] ? args[thinkingIdx + 1].trim() : "minimal";

const apiKey = (process.env.GEMINI_API_KEY || "").trim();
if (!apiKey) {
	console.error("❌ Please set GEMINI_API_KEY in your environment (never commit it to git):");
	console.error('   GEMINI_API_KEY="AIza..." npm run bench');
	process.exit(1);
}

console.log(`🎬 Netflix Subtitle Gemini Benchmark (${SAMPLE_CUES.length} cues, thinkingLevel=${thinkingLevel})`);
console.log(`   Models: ${modelList.join(", ")}\n`);

const resultsByModel = [];

for (const model of modelList) {
	const t0 = Date.now();
	const { translations, stats } = await translateLinesWithGemini(SAMPLE_CUES, {
		apiKey,
		model,
		target: "ZH",
		style: "natural",
		thinkingLevel,
		fallbackToFree: false,
		log: msg => console.warn(`  [warn] ${msg}`),
	});
	const elapsedMs = Date.now() - t0;
	// Extrapolate cost for a 1000-cue (50-min) Netflix episode (~50x this 20-cue sample)
	const estEpisodeCost = stats.estimatedCostUsd * (1000 / SAMPLE_CUES.length);
	resultsByModel.push({ model, elapsedMs, translations, stats, estEpisodeCost });

	console.log(`=== ${model} ===`);
	console.log(
		`Time: ${elapsedMs}ms | AI cues: ${stats.geminiCues}/${SAMPLE_CUES.length} | Tokens: ${stats.promptTokens} in / ${stats.outputTokens} out / ${stats.thoughtTokens} thought`,
	);
	console.log(`Est. cost: $${stats.estimatedCostUsd.toFixed(6)} (sample) | ~$${estEpisodeCost.toFixed(4)} / 1000-cue episode\n`);
}

console.log("------------------------------------------------------------");
console.log("Side-by-Side Subtitle Comparison:");
console.log("------------------------------------------------------------");
for (let i = 0; i < SAMPLE_CUES.length; i++) {
	console.log(`\n#${String(i + 1).padStart(2, "0")} [EN] ${SAMPLE_CUES[i].replace(/\n/g, " / ")}`);
	for (const r of resultsByModel) {
		console.log(`    [${r.model}] ${(r.translations[i] || "(empty)").replace(/\n/g, " / ")}`);
	}
}
