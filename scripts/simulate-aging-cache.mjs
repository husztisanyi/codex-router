#!/usr/bin/env node
// Estimate what tool-result aging costs in cache terms on a real rollout.
//
//   node scripts/simulate-aging-cache.mjs ROLLOUT.jsonl [--min-bytes N] [--json FILE]
//
// At every turn boundary the history is replayed twice: untouched, and with
// aging applied at the given floor. Per request it compares how much of the
// request can stay on the provider's cached prefix.
//
// The model is deliberately simple and must be reported as an estimate:
//   baseline cached ~= previous untouched history length
//   aging cached    ~= longest common prefix with the previous aged history
//   tokens          = bytes / 3.3
// A cache break is a request whose common prefix with the previous aged
// history is shorter than that previous aged history.
import { createReadStream, writeFileSync } from "node:fs";
import readline from "node:readline";

import { ageToolResults, TOOL_RESULT_AGING_MIN_BYTES } from "../src/tool-result-aging.mjs";

function parseArgs(argv) {
  const args = { path: undefined, minBytes: TOOL_RESULT_AGING_MIN_BYTES, json: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--min-bytes") args.minBytes = Number(argv[++index]);
    else if (value === "--json") args.json = argv[++index];
    else if (!value.startsWith("--") && !args.path) args.path = value;
  }
  if (!Number.isInteger(args.minBytes) || args.minBytes < 8192 || args.minBytes > 32768) {
    console.error("--min-bytes must be an integer between 8192 and 32768.");
    process.exit(2);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
if (!args.path) {
  console.error("Usage: node scripts/simulate-aging-cache.mjs ROLLOUT.jsonl [--min-bytes N] [--json FILE]");
  process.exit(2);
}

const TOKENS_PER_BYTE = 1 / 3.3;
const byteLength = (text) => Buffer.byteLength(text, "utf8");

function commonPrefixBytes(left, right) {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left.charCodeAt(index) === right.charCodeAt(index)) index += 1;
  return byteLength(left.slice(0, index));
}

const lines = readline.createInterface({ input: createReadStream(args.path) });
let history = [];
let previousPlainBytes = null;
let previousAgedText = null;
const samples = [];

function measure() {
  if (!history.length) return;
  const plainText = JSON.stringify(history);
  const agedResult = ageToolResults(history, {
    minBytes: args.minBytes,
    retain: () => "Offline cache simulation: archive readback assumed available.",
  });
  const agedText = JSON.stringify(agedResult.input);
  const plainBytes = byteLength(plainText);
  const agedBytes = byteLength(agedText);
  const priorAgedBytes = previousAgedText === null ? 0 : byteLength(previousAgedText);
  const commonBytes = previousAgedText === null ? 0 : commonPrefixBytes(agedText, previousAgedText);
  samples.push({
    items: history.length,
    plainBytes,
    agedBytes,
    bytesSaved: plainBytes - agedBytes,
    previousPlainBytes: previousPlainBytes ?? 0,
    previousAgedBytes: priorAgedBytes,
    commonBytes,
    agingUncachedBytes: Math.max(0, agedBytes - commonBytes),
    cacheBreak: previousAgedText !== null && commonBytes < priorAgedBytes,
    agedToolResults: agedResult.stats?.toolResultsAged ?? 0,
  });
  previousPlainBytes = plainBytes;
  previousAgedText = agedText;
}

for await (const line of lines) {
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    continue;
  }
  if (row.type === "compacted") {
    history = Array.isArray(row.payload?.replacement_history) ? row.payload.replacement_history : [];
    previousPlainBytes = null;
    previousAgedText = null;
    continue;
  }
  if (row.type !== "response_item" || !row.payload) continue;
  const item = row.payload;
  history.push(item);
  if (item.type === "message" && item.role === "user") measure();
}

const withSamples = samples.filter((sample) => sample.plainBytes > 0);
const total = (key) => withSamples.reduce((sum, sample) => sum + sample[key], 0);
const turns = Math.max(1, withSamples.length);

// Sensitivity: the base case assumes the provider caches the whole previous
// request. The live DeepSeek route measured 0.96, so sweep the assumed
// steady-state ratio to see whether aging still removes input.
const sensitivity = [];
for (let ratio = 0.6; ratio <= 1.0001; ratio += 0.05) {
  let saved = 0;
  let extra = 0;
  for (const sample of withSamples) {
    const baselineUncached = Math.max(0, sample.plainBytes - sample.previousPlainBytes * ratio);
    saved += sample.bytesSaved;
    extra += sample.agingUncachedBytes - baselineUncached;
  }
  sensitivity.push({
    assumedCacheRatio: Number(ratio.toFixed(2)),
    netTokensRemoved: Math.round((saved - extra) * TOKENS_PER_BYTE),
    extraUncachedTokens: Math.round(extra * TOKENS_PER_BYTE),
  });
}

const report = {
  source: "offline cache simulation over one rollout",
  minBytes: args.minBytes,
  turns: withSamples.length,
  cacheBreakTurns: withSamples.filter((sample) => sample.cacheBreak).length,
  totalsBytes: {
    plain: total("plainBytes"),
    aged: total("agedBytes"),
    saved: total("bytesSaved"),
    agingUncached: total("agingUncachedBytes"),
  },
  estimates: {
    tokensSavedPerTurn: Math.round(total("bytesSaved") * TOKENS_PER_BYTE / turns),
    agingUncachedPerTurn: Math.round(total("agingUncachedBytes") * TOKENS_PER_BYTE / turns),
    baselineUncachedPerTurn: Math.round(
      withSamples.reduce((sum, sample) => sum + Math.max(0, sample.plainBytes - sample.previousPlainBytes), 0)
        * TOKENS_PER_BYTE / turns,
    ),
  },
  sensitivity,
};
const text = JSON.stringify(report, null, 2);
if (args.json) writeFileSync(args.json, `${text}\n`, "utf8");
console.log(text);
