import { linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";

export const AUTO_MODEL = "pilot/auto";
export const TERRA_MODEL = "gpt-6.1-terra";
export const SOL_MODEL = "gpt-6.2-sol";
export const FLASH_MODEL = "opencode-go-responses/deepseek-v4.1-flash";
export const codingPilotEnabled = () => process.env.CODEX_CODING_ROUTER_PILOT === "1";

const ROUTES = {
  flash: { model: FLASH_MODEL, effort: "low", reason: "bounded-change" },
  terra: { model: TERRA_MODEL, effort: "medium", reason: "complex-or-uncertain" },
};

function firstTask(payload) {
  if (payload.previous_response_id) return undefined;
  if (typeof payload.input === "string") return payload.input || undefined;
  if (!Array.isArray(payload.input)) return undefined;
  const initialItem = (item) => item && (
    ((!item.type || item.type === "message") && ["system", "developer", "user"].includes(item.role)) ||
    (item.type === "additional_tools" && item.role === "developer") ||
    (item.type === "configuration_update" && item.role === undefined)
  );
  if (!payload.input.every(initialItem)) return undefined;
  const users = payload.input.filter((item) => item.role === "user");
  // The Windows client sends a separate user-role context message before the
  // actual prompt. Never use its project instructions for model selection.
  const context = users[0];
  if (users.length === 2 && Array.isArray(context.content) &&
      context.content.at(-1)?.type === "input_text" &&
      /^<environment_context>\s[\s\S]*<\/environment_context>\s*$/u.test(context.content.at(-1).text)) {
    users.shift();
  }
  if (users.length !== 1) return undefined;
  const content = users[0].content;
  if (typeof content === "string") return content || undefined;
  if (!Array.isArray(content) || !content.length ||
      !content.every((part) => part?.type === "input_text" && typeof part.text === "string")) {
    return undefined;
  }
  return content.map((part) => part.text).join("\n") || undefined;
}

export function classifyCodingTask(task) {
  const simple = /\b(?:single[ -]file|one file|targeted test|small bug fix|small feature)\b|egyetlen fájl|egy fájl|célzott teszt|kisebb hibajavítás|kisebb funkció/iu;
  const complex = /\b(?:migration|deploy(?:ment)?|production|credentials?|security|permissions?|architecture|multi[ -](?:file|component)|refactor|unknown root cause)\b|éles|jogosultság|több fájl|több komponens|migráció/iu;
  return task.length <= 1600 && simple.test(task) && !complex.test(task) ? "flash" : "terra";
}

function readBinding(file) {
  try {
    const value = readFileSync(file, "utf8").trim();
    if (Object.hasOwn(ROUTES, value)) return value;
    throw new Error("Invalid Auto binding");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
}

export function resolveCodingAuto({ stateDir, threadId, payload }) {
  if (!threadId || !/^[a-f0-9-]{36}$/i.test(threadId)) {
    return { error: "Auto needs a stable Codex chat ID. Start a new chat." };
  }
  const directory = path.join(stateDir, "coding-auto");
  const binding = path.join(directory, threadId.toLowerCase());
  const existing = readBinding(binding);
  if (existing) return ROUTES[existing];
  const task = firstTask(payload);
  if (!task) return { error: "Auto must be selected before the first message of a new chat." };
  const selected = classifyCodingTask(task);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const pending = path.join(directory, randomUUID() + ".pending");
  writeFileSync(pending, selected + "\n", { flag: "wx", mode: 0o600, flush: true });
  try {
    linkSync(pending, binding);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  } finally {
    unlinkSync(pending);
  }
  const stored = readBinding(binding);
  if (!stored) throw new Error("Auto binding was not committed");
  return ROUTES[stored];
}

export function codingPilotCatalog(models, { showCommandCodeFlash = false } = {}) {
  const terra = models.find((model) => model.slug === TERRA_MODEL);
  const sol = models.find((model) => model.slug === SOL_MODEL);
  const flash = models.find((model) => model.slug === FLASH_MODEL);
  if (![terra, sol, flash].every((model) => model?.visibility === "list")) {
    throw new Error("The coding pilot needs visible Terra, Sol and OpenCode Go Flash routes");
  }
  const available = new Set([TERRA_MODEL, SOL_MODEL, FLASH_MODEL]);
  if (showCommandCodeFlash) available.add("commandcode/deepseek-v4.1-flash");
  const effort = terra.supported_reasoning_levels.find((level) => level.effort === "medium");
  if (!effort) throw new Error("Terra Medium is unavailable");
  const auto = {
    ...flash, slug: AUTO_MODEL, display_name: "Auto", priority: 0, upgrade: null,
    description: "Choose Terra Medium or DeepSeek Flash when a new chat starts.",
    default_reasoning_level: "medium", supported_reasoning_levels: [effort],
    input_modalities: ["text"], prefer_websockets: false, use_responses_lite: true, availability_nux: null,
  };
  const entries = models.map((model) => {
    if (model.slug === TERRA_MODEL) return { ...model, default_reasoning_level: "medium" };
    return available.has(model.slug) ? model : { ...model, visibility: "hide" };
  });
  return [...entries, auto];
}
