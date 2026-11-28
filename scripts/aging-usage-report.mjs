#!/usr/bin/env node
// Read-only aging monitor for the local Codex router.
//
// Usage:
//   node scripts/aging-usage-report.mjs [--since <ISO>] [--json]
//
// It reports whether the readback-gated aging pass has actually fired on real
// traffic, how much it saved, and how far the largest tool result was from the
// configured floor. `--since` defaults to 24 hours ago.

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const argv = process.argv.slice(2);
const json = argv.includes("--json");
const sinceArg = (() => {
  const i = argv.indexOf("--since");
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
})();

const stateDir = process.env.CODEX_ROUTER_STATE_DIR || path.join(os.homedir(), ".codex", "codex-router-pilot");
process.env.CODEX_ROUTER_STATE_DIR = stateDir;
const eventsPath = process.env.MODEL_ROUTER_USAGE_EVENTS || path.join(stateDir, "usage-events.jsonl");
const agingPath = process.env.MODEL_ROUTER_TOOL_RESULT_AGING_STATE || path.join(stateDir, "tool-result-aging.json");

const sinceMs = sinceArg ? Date.parse(sinceArg) : Date.now() - 24 * 60 * 60 * 1000;
if (!Number.isFinite(sinceMs)) {
  console.error(`Invalid --since value: ${sinceArg}`);
  process.exit(2);
}

let aging = null;
if (existsSync(agingPath)) {
  try { aging = JSON.parse(readFileSync(agingPath, "utf8")); }
  catch { console.error(`Aging state is not valid JSON: ${agingPath}`); process.exit(2); }
}

const floors = Object.entries(aging?.modelMinBytes || {});
const largestFloor = floors.reduce((max, [, bytes]) => Math.max(max, bytes), 32 * 1024);

const window = {
  evaluatedRequests: 0,
  largestResultBytes: 0,
  agingRequests: 0,
  resultsAged: 0,
  bytesSaved: 0,
  firstAt: null,
  lastAt: null,
};
let allTimeAged = 0;
let allTimeBytes = 0;
let allTimeLastAt = null;

if (existsSync(eventsPath)) {
  const lines = readFileSync(eventsPath, "utf8").split(/\r?\n/u);
  for (const line of lines) {
    if (!line || (!line.includes('"toolResultsAged"') && !line.includes('"toolResultsShaped"') && !line.includes('"toolResultsEvaluated"'))) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const at = typeof event.at === "string" ? Date.parse(event.at) : NaN;
    const aged = Number.isSafeInteger(event.toolResultsAged) ? event.toolResultsAged : 0;
    const shaped = Number.isSafeInteger(event.toolResultsShaped) ? event.toolResultsShaped : 0;
    const bytes = Number.isSafeInteger(event.toolResultBytesSaved) ? event.toolResultBytesSaved : 0;
    if (aged + shaped > 0) {
      allTimeAged += aged + shaped;
      allTimeBytes += bytes;
      if (typeof event.at === "string") allTimeLastAt = event.at;
    }
    if (!Number.isFinite(at) || at < sinceMs) continue;
    if (Number.isSafeInteger(event.toolResultsEvaluated)) {
      window.evaluatedRequests += 1;
      const largest = Number.isSafeInteger(event.toolResultBytesLargest) ? event.toolResultBytesLargest : 0;
      if (largest > window.largestResultBytes) window.largestResultBytes = largest;
    }
    if (aged + shaped > 0) {
      window.agingRequests += 1;
      window.resultsAged += aged + shaped;
      window.bytesSaved += bytes;
      if (typeof event.at === "string") {
        window.firstAt = window.firstAt || event.at;
        window.lastAt = event.at;
      }
    }
  }
}

const estimatedTokens = Math.round(window.bytesSaved / 4);
const verdict = !aging?.enabled
  ? "AGING_DISABLED"
  : window.resultsAged > 0
    ? "AGING_OBSERVED"
    : window.evaluatedRequests > 0
      ? "NO_AGING_EVENT_YET"
      : "NO_TRAFFIC_IN_WINDOW";

const result = {
  generatedAt: new Date().toISOString(),
  stateDir,
  agingPath,
  enabled: aging?.enabled === true,
  floors: Object.fromEntries(floors),
  largestFloor,
  since: new Date(sinceMs).toISOString(),
  window,
  estimatedTokensSaved: estimatedTokens,
  allTime: { resultsAged: allTimeAged, bytesSaved: allTimeBytes, lastAt: allTimeLastAt },
  verdict,
};

if (json) {
  console.log(JSON.stringify(result, null, 2));
} else {
  console.log(`Aging report - ${result.generatedAt}`);
  console.log(`State: ${agingPath}`);
  console.log(`Enabled: ${result.enabled}${floors.length ? `; floors: ${floors.map(([m, b]) => `${m}=${b} B`).join(", ")}` : ""}`);
  console.log(`Window: since ${result.since}`);
  console.log(`Pass evaluated: ${window.evaluatedRequests} requests; largest result: ${window.largestResultBytes} B; largest floor: ${largestFloor} B`);
  if (window.resultsAged > 0) {
    console.log(`Aging fired: ${window.resultsAged} results in ${window.agingRequests} requests; saved ${window.bytesSaved} B (~${estimatedTokens} tokens)`);
    console.log(`First/last in window: ${window.firstAt} / ${window.lastAt}`);
  } else {
    console.log("Aging fired: 0 results in this window");
  }
  console.log(`All time: ${allTimeAged} results, ${allTimeBytes} B saved, last event ${allTimeLastAt ?? "never"}`);
  console.log(`Verdict: ${verdict}`);
}