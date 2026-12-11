import fs from "node:fs";
import {
  assertWindowsOpenAIAPIRuntimeSizing,
  hardenWindowsOpenAIAPICatalogEntry,
} from "./windows-openai-api-catalog.mjs";

import { orderWindowsGoPicker } from "./windows-go-picker.mjs";

const stateDir = process.env.MODEL_ROUTER_STATE_DIR || process.env.CODEX_ROUTER_STATE_DIR;
if (!stateDir) throw new Error("MODEL_ROUTER_STATE_DIR is required to load curated pilot models");
const [{ MODELS }, { routedModel }] = await Promise.all([
  import("../src/model-registry.mjs"),
  import("../src/catalog.mjs"),
]);

const [nativePath, secondPath, thirdPath] = process.argv.slice(2);
const [directPath, outputPath] = thirdPath ? [secondPath, thirdPath] : [undefined, secondPath];
if (!nativePath || !outputPath) {
  throw new Error("Usage: node build-windows-go-pilot-catalog.mjs NATIVE_JSON [DIRECT_TEMPLATE_JSON] OUTPUT_JSON");
}

const { models: natives } = JSON.parse(fs.readFileSync(nativePath, "utf8"));
const direct = directPath ? JSON.parse(fs.readFileSync(directPath, "utf8")).models[0] : {
  description: "DeepSeek V4.1 Flash via OpenCode Go",
  base_instructions: "Help the user with their coding tasks.",
  shell_type: "shell_command",
  supported_in_api: true,
  support_verbosity: false,
  truncation_policy: { mode: "tokens", limit: 10000 },
  experimental_supported_tools: [],
  prefer_websockets: false,
};
const terra = natives.find((model) => model.slug === "gpt-6.1-terra");
const medium = terra?.supported_reasoning_levels.find((level) => level.effort === "medium");
if (!medium) throw new Error("The native catalog does not contain Terra Medium");

function routedEntry(id) {
  const path = new URL(`../config/opencode/go-responses/${id}.json`, import.meta.url);
  const { models: [model] } = JSON.parse(fs.readFileSync(path, "utf8"));
  return {
    ...direct,
    slug: model.slug,
    display_name: model.displayName,
    description: model.description,
    priority: model.priority,
    visibility: "list",
    default_reasoning_level: model.defaultEffort,
    supported_reasoning_levels: model.reasoningLevels,
    context_window: model.contextWindow,
    max_context_window: model.contextWindow,
    auto_compact_token_limit: model.autoCompact,
    input_modalities: model.inputModalities,
    supports_search_tool: model.searchTool?.mode === "standalone",
    comp_hash: model.compHash,
  };
}

const deepSeekRoute = routedEntry("deepseek-v4.1-flash");
const deepSeek = {
  ...direct,
  slug: deepSeekRoute.slug,
  display_name: "DeepSeek V4.1 Flash (OpenCode Go)",
  visibility: "list",
  priority: 0,
  default_reasoning_level: deepSeekRoute.default_reasoning_level,
  supported_reasoning_levels: deepSeekRoute.supported_reasoning_levels,
  context_window: deepSeekRoute.context_window,
  max_context_window: deepSeekRoute.max_context_window,
  auto_compact_token_limit: deepSeekRoute.auto_compact_token_limit,
  supports_search_tool: deepSeekRoute.supports_search_tool,
};
const auto = {
  ...direct,
  slug: "pilot/auto",
  display_name: "Auto",
  description: "Choose Terra Medium or DeepSeek Flash when a new chat starts.",
  visibility: "list",
  priority: 0,
  upgrade: null,
  default_reasoning_level: "medium",
  supported_reasoning_levels: [medium],
  input_modalities: ["text"],
  prefer_websockets: false,
  use_responses_lite: true,
  availability_nux: null,
};
const apiModels = MODELS
  .filter((model) => model.provider === "openai-api")
  .map((model) => {
    const native = natives.find((candidate) => candidate.slug === model.upstreamModel);
    if (!native) {
      throw new Error(
        `The native catalog does not contain ${model.upstreamModel} for ${model.slug}; refusing unverified OpenAI API metadata.`,
      );
    }
    const published = hardenWindowsOpenAIAPICatalogEntry(
      routedModel(direct, model, native),
      native,
    );
    assertWindowsOpenAIAPIRuntimeSizing(model, published);
    return published;
  });
// An in-place rebuild must keep the local models published by the machine refreshers.
const localModels = fs.existsSync(outputPath)
  ? JSON.parse(fs.readFileSync(outputPath, "utf8").replace(/^\uFEFF/, "")).models
    .filter((model) => model.slug.startsWith("andor/") || model.slug.startsWith("macstudio/"))
  : [];
const commandCodeEnabled = JSON.parse(fs.readFileSync(`${stateDir}/enabled-providers.json`, "utf8")).providers.includes("commandcode");
const commandCodeFlash = MODELS.find((model) => model.slug === "commandcode/deepseek-v4.1-flash");
if (commandCodeEnabled && !commandCodeFlash) throw new Error("Command Code DeepSeek registry entry is missing");
const models = orderWindowsGoPicker([
  ...(commandCodeEnabled ? [routedModel(direct, commandCodeFlash)] : []),
  deepSeek, routedEntry("glm-5.3"), routedEntry("glm-5.3-flash"), routedEntry("minimax-m3.1-flash"),
  ...localModels, ...natives, ...apiModels, auto,
]);
if (new Set(models.map((model) => model.slug)).size !== models.length) {
  throw new Error("Duplicate model slug in the pilot catalog");
}
fs.writeFileSync(outputPath, JSON.stringify({ models }, null, 1));
