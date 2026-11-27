function positiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

// The Windows pilot publishes OpenAI API models through the same Codex client
// surface as their native counterparts. Keep their effective window no larger
// than the native route and reserve the same 15% compaction headroom. In
// particular, a stale or optimistic user-model context must not prevent Codex
// from compacting before the public API rejects an oversized request.
//
// Responses Lite is also intentional here. Codex serializes its large app and
// MCP registry through the compact tool surface instead of attaching several
// megabytes of eager tool schemas to every turn. The standalone search flag
// keeps that deferred surface available through the client tool_search path.
export function hardenWindowsOpenAIAPICatalogEntry(entry, native) {
  if (!native || typeof native !== "object") {
    throw new Error("OpenAI API catalog hardening requires the native model authority.");
  }
  const routedContext = positiveInteger(entry?.context_window);
  const nativeContext = positiveInteger(native?.context_window);
  const contextWindow = nativeContext === undefined
    ? routedContext
    : routedContext === undefined
      ? nativeContext
      : Math.min(routedContext, nativeContext);

  const routedAutoCompact = positiveInteger(entry?.auto_compact_token_limit);
  const nativeAutoCompact = positiveInteger(native?.auto_compact_token_limit);
  const derivedAutoCompact = contextWindow === undefined
    ? undefined
    : Math.floor(contextWindow * 0.85);
  const autoCompactCandidates = [
    routedAutoCompact,
    nativeAutoCompact,
    derivedAutoCompact,
  ].filter((value) => value !== undefined);
  const autoCompact = autoCompactCandidates.length
    ? Math.min(...autoCompactCandidates)
    : undefined;

  const nativeMaxContext = positiveInteger(native?.max_context_window);
  const maxContextWindow = contextWindow === undefined
    ? nativeMaxContext ?? positiveInteger(entry?.max_context_window)
    : Math.max(
        contextWindow,
        nativeMaxContext ?? positiveInteger(entry?.max_context_window) ?? contextWindow,
      );

  return {
    ...entry,
    ...(contextWindow === undefined ? {} : { context_window: contextWindow }),
    ...(maxContextWindow === undefined ? {} : { max_context_window: maxContextWindow }),
    ...(autoCompact === undefined ? {} : { auto_compact_token_limit: autoCompact }),
    use_responses_lite: native.use_responses_lite === true,
    supports_search_tool: native.supports_search_tool === true,
  };
}

// The published catalog and the runtime user-model file are separate stores.
// A partial migration can make Desktop use the hardened 500k/425k limits while
// the API forwarder still derives its output budget from stale 1.05m/900k
// metadata. Refuse to publish that split state.
export function assertWindowsOpenAIAPIRuntimeSizing(model, publishedEntry) {
  const contextWindow = positiveInteger(publishedEntry?.context_window);
  const autoCompact = positiveInteger(publishedEntry?.auto_compact_token_limit);
  if (contextWindow === undefined || autoCompact === undefined) {
    throw new Error("The hardened OpenAI API catalog entry has no usable context sizing.");
  }
  if (model?.contextWindow !== contextWindow || model?.autoCompact !== autoCompact) {
    throw new Error(
      `OpenAI API runtime model ${model?.slug || "<unknown>"} is not aligned with its ` +
      `published context: runtime ${model?.contextWindow ?? "missing"}/${model?.autoCompact ?? "missing"}, ` +
      `published ${contextWindow}/${autoCompact}. Update user-models.json before rebuilding the catalog.`,
    );
  }
  const runtimeSearch = model?.searchTool?.mode === "standalone";
  const publishedSearch = publishedEntry?.supports_search_tool === true;
  if (runtimeSearch !== publishedSearch) {
    throw new Error(
      `OpenAI API runtime model ${model?.slug || "<unknown>"} has ${runtimeSearch ? "standalone" : "no standalone"} ` +
      `search, but its published entry has ${publishedSearch ? "standalone" : "no standalone"} search.`,
    );
  }
  return model;
}
