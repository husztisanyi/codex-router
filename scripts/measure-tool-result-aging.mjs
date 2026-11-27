#!/usr/bin/env node
// Replay one rollout's history through tool-result aging at its compaction
// boundaries so several floors can be compared on identical input.
//
//   node scripts/measure-tool-result-aging.mjs ROLLOUT.jsonl [--min-bytes N] [--json FILE]
//
// --min-bytes selects the aging floor; it must be an integer between 8192 and
// 32768, matching the range the router accepts for per-model floors. The
// default is unchanged, so existing callers keep the 32768-byte floor.
//
// Token figures are byte-derived estimates (bytes / 3.3), not provider usage.
//

import { createReadStream, writeFileSync } from "node:fs";
import readline from "node:readline";

import { ageToolResults, TOOL_RESULT_AGING_MIN_BYTES } from "../src/tool-result-aging.mjs";

const MIN_BYTES_FLOOR = 8192;
const MIN_BYTES_CEILING = 32768;

function parseFloor(argv) {
  const index = argv.indexOf("--min-bytes");
  if (index < 0) return TOOL_RESULT_AGING_MIN_BYTES;
  const raw = argv[index + 1];
  const value = Number(raw);
  if (!Number.isInteger(value) || value < MIN_BYTES_FLOOR || value > MIN_BYTES_CEILING) {
    console.error(
      `--min-bytes must be an integer between ${MIN_BYTES_FLOOR} and ${MIN_BYTES_CEILING}; received ${JSON.stringify(raw)}`,
    );
    process.exit(2);
  }
  return value;
}

const args = process.argv.slice(2);
const path = args.find((value) => !value.startsWith("--") && !args[args.indexOf(value) - 1]?.startsWith("--"));
const minBytes = parseFloor(args);
const jsonIndex = args.indexOf("--json");
const jsonPath = jsonIndex >= 0 ? args[jsonIndex + 1] : undefined;

if (!path) {
  console.error("Usage: node scripts/measure-tool-result-aging.mjs ROLLOUT.jsonl [--min-bytes N] [--json FILE]");
  process.exitCode = 2;
} else {
  const lines = readline.createInterface({ input: createReadStream(path) });
  let input = [];
  let compactions = 0;
  const samples = [];

  function measure(label) {
    const beforeBytes = Buffer.byteLength(JSON.stringify(input), "utf8");
    const result = ageToolResults(input, {
      minBytes,
      retain: () => "Offline estimate only: assumes an available archive readback path.",
    });
    const afterBytes = Buffer.byteLength(JSON.stringify(result.input), "utf8");
    const bytesSaved = beforeBytes - afterBytes;
    return {
      label,
      items: input.length,
      beforeBytes,
      afterBytes,
      bytesSaved,
      reductionPercent: Number(((bytesSaved / Math.max(1, beforeBytes)) * 100).toFixed(2)),
      estimatedInputTokensBefore: Math.ceil(beforeBytes / 3.3),
      estimatedInputTokensAfter: Math.ceil(afterBytes / 3.3),
      estimatedInputTokensSaved: Math.floor(bytesSaved / 3.3),
      ...result.stats,
    };
  }

  for await (const line of lines) {
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (row.type === "compacted") {
      if (input.length) samples.push(measure(`before compaction ${compactions + 1}`));
      input = Array.isArray(row.payload?.replacement_history)
        ? row.payload.replacement_history
        : [];
      compactions += 1;
    } else if (row.type === "response_item" && row.payload) {
      input.push(row.payload);
    }
  }
  const latest = measure("latest history");
  samples.push(latest);
  const savingSamples = samples.filter((sample) => sample.bytesSaved > 0);
  const peakBytes = savingSamples.reduce(
    (peak, sample) => !peak || sample.bytesSaved > peak.bytesSaved ? sample : peak,
    null,
  );
  const peakPercent = savingSamples.reduce(
    (peak, sample) => !peak || sample.reductionPercent > peak.reductionPercent ? sample : peak,
    null,
  );
  const report = JSON.stringify({
    source: "compaction boundaries and latest history from one rollout",
    minBytes,
    compactions,
    sampledHistories: samples.length,
    historiesWithSavings: savingSamples.length,
    sampledBytesSaved: savingSamples.reduce((total, sample) => total + sample.bytesSaved, 0),
    sampledEstimatedInputTokensSaved: savingSamples.reduce(
      (total, sample) => total + sample.estimatedInputTokensSaved,
      0,
    ),
    peakBytes,
    peakPercent,
    latest,
  }, null, 2);
  if (jsonPath) {
    writeFileSync(jsonPath, `${report}\n`, "utf8");
  }
  console.log(report);
}
