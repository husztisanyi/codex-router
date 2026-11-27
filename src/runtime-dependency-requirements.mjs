import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { COMPATIBILITY_LAYER, MODELS, MODEL_BY_SLUG, RUNTIME_PROVIDERS, providerForModel } from "./model-registry.mjs";
import { MERGED_CATALOG_PATH } from "./paths.mjs";
import { readProviderSelection } from "./provider-selection.mjs";
import { createExecutionPlan } from "./route-execution-plan.mjs";
import { antigravityOAuthStartupState } from "./antigravity-oauth-status.mjs";

// Health describes the routes Codex can currently resolve, while installation
// must retain every route a selected provider family can request. Those are not
// the same set: a protocol variant can be published without its parent's Chat
// routes, and counting the unpublished routes would mark an unused gateway as
// degraded. An absent or malformed catalog keeps the fail-safe full plan.
function publishedModelSlugs() {
  if (!existsSync(MERGED_CATALOG_PATH)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(MERGED_CATALOG_PATH, "utf8"));
    if (!Array.isArray(parsed?.models) || parsed.models.length === 0) return undefined;
    const slugs = new Set();
    let unresolved = 0;
    for (const model of parsed.models) {
      const slug = typeof model?.slug === "string" ? model.slug.trim() : "";
      if (!slug) return undefined;
      const canonical = MODEL_BY_SLUG.get(slug)?.slug;
      // Named native GPT ids (and native routing aliases) are resolved by Codex
      // itself and never become router routes, so a well-formed catalog
      // legitimately mixes resolvable routes with entries this registry cannot
      // map. Dropping only the unmapped entries still describes the routes the
      // router really serves; a catalog where *nothing* resolves is drift and
      // keeps the fail-safe full plan.
      if (!canonical) {
        unresolved += 1;
        continue;
      }
      if (slugs.has(canonical)) return undefined;
      slugs.add(canonical);
    }
    if (slugs.size === 0 && unresolved > 0) return undefined;
    return slugs;
  } catch {
    return undefined;
  }
}

function modelsForPublishedCatalog(slugs) {
  if (!(slugs instanceof Set)) return MODELS;
  const canonical = new Set([...slugs].map((slug) => MODEL_BY_SLUG.get(slug)?.slug || slug));
  return MODELS.filter((model) => canonical.has(model.slug));
}

// Selection and descriptor enablement define what can be requested. Missing
// credentials or picker visibility must not hide a needed dependency here.
export function runtimeDependencyRequirements({
  includePendingActivation = true,
  publishedSlugs,
} = {}) {
  if (typeof includePendingActivation !== "boolean") {
    throw new TypeError("includePendingActivation must be a boolean.");
  }
  if (publishedSlugs !== undefined && !(publishedSlugs instanceof Set)) {
    throw new TypeError("publishedSlugs must be a Set when provided.");
  }
  const selected = new Set(readProviderSelection());
  const activeSlugs = publishedSlugs === undefined && !includePendingActivation
    ? publishedModelSlugs()
    : publishedSlugs;
  // An explicit probe can leave a protected pending proof while the provider
  // is still unselected. Its temporary listener must confirm adoption before
  // enablement. Gateway-only install queries skip this Node-only exception.
  const antigravity = COMPATIBILITY_LAYER.enabled && includePendingActivation ? antigravityOAuthStartupState() : {};
  return createExecutionPlan({
    models: modelsForPublishedCatalog(activeSlugs),
    providerForModel,
    routeEnabled: (model) => selected.has(model.provider) ||
      RUNTIME_PROVIDERS.get(model.provider)?.generic === true,
    pendingAntigravity: Boolean(antigravity.pendingActivationGeneration),
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length > 1 || (args.length === 1 && args[0] !== "--gateway-required")) {
    console.error("Usage: runtime-dependency-requirements.mjs [--gateway-required]");
    process.exitCode = 2;
  } else {
    const plan = runtimeDependencyRequirements({ includePendingActivation: args.length === 0 });
    process.stdout.write(args.length ? `${plan.needsGateway ? "required" : "unused"}\n` :
      `${JSON.stringify({ needsGateway: plan.needsGateway, services: plan.services })}\n`);
  }
}
