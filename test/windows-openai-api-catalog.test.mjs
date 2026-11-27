import assert from "node:assert/strict";
import test from "node:test";

import {
  assertWindowsOpenAIAPIRuntimeSizing,
  hardenWindowsOpenAIAPICatalogEntry,
} from "../scripts/windows-openai-api-catalog.mjs";

const native = {
  context_window: 500_000,
  max_context_window: 872_000,
  use_responses_lite: true,
  supports_search_tool: true,
};

test("OpenAI API Windows routes inherit safe native context and compact tools", () => {
  const routed = hardenWindowsOpenAIAPICatalogEntry({
    context_window: 1_050_000,
    max_context_window: 1_050_000,
    auto_compact_token_limit: 900_000,
    use_responses_lite: false,
    supports_search_tool: false,
  }, native);

  assert.equal(routed.context_window, 500_000);
  assert.equal(routed.max_context_window, 872_000);
  assert.equal(routed.auto_compact_token_limit, 425_000);
  assert.equal(routed.use_responses_lite, true);
  assert.equal(routed.supports_search_tool, true);
});

test("a lower explicit API context remains authoritative", () => {
  const routed = hardenWindowsOpenAIAPICatalogEntry({
    context_window: 256_000,
    max_context_window: 872_000,
    auto_compact_token_limit: 300_000,
  }, native);

  assert.equal(routed.context_window, 256_000);
  assert.equal(routed.auto_compact_token_limit, 217_600);
  assert.equal(routed.max_context_window, 872_000);
});

test("OpenAI API hardening does not invent capabilities absent from the native route", () => {
  const routed = hardenWindowsOpenAIAPICatalogEntry({
    context_window: 1_050_000,
    use_responses_lite: false,
    supports_search_tool: false,
  }, {
    context_window: 500_000,
    use_responses_lite: false,
    supports_search_tool: false,
  });

  assert.equal(routed.context_window, 500_000);
  assert.equal(routed.use_responses_lite, false);
  assert.equal(routed.supports_search_tool, false);
});

test("a native capability withdrawal clears stale routed flags", () => {
  const routed = hardenWindowsOpenAIAPICatalogEntry({
    use_responses_lite: true,
    supports_search_tool: true,
  }, {
    context_window: 500_000,
    use_responses_lite: false,
    supports_search_tool: false,
  });

  assert.equal(routed.use_responses_lite, false);
  assert.equal(routed.supports_search_tool, false);
});

test("OpenAI API hardening refuses a missing native authority", () => {
  assert.throws(
    () => hardenWindowsOpenAIAPICatalogEntry({ context_window: 500_000 }),
    /requires the native model authority/,
  );
});

test("OpenAI API runtime sizing must match the published hardened entry", () => {
  const published = hardenWindowsOpenAIAPICatalogEntry({
    context_window: 1_050_000,
    auto_compact_token_limit: 900_000,
  }, native);
  const runtime = {
    slug: "openai-api/fixture-terra",
    contextWindow: 1_050_000,
    autoCompact: 900_000,
    searchTool: { mode: "standalone" },
  };

  assert.throws(
    () => assertWindowsOpenAIAPIRuntimeSizing(runtime, published),
    /runtime 1050000\/900000, published 500000\/425000/,
  );
  assert.doesNotThrow(() => assertWindowsOpenAIAPIRuntimeSizing({
    ...runtime,
    contextWindow: 500_000,
    autoCompact: 425_000,
  }, published));

  const noNativeSearch = hardenWindowsOpenAIAPICatalogEntry({}, {
    context_window: 500_000,
    use_responses_lite: true,
    supports_search_tool: false,
  });
  assert.throws(
    () => assertWindowsOpenAIAPIRuntimeSizing({
      ...runtime,
      contextWindow: 500_000,
      autoCompact: 425_000,
    }, noNativeSearch),
    /search, but its published entry has no standalone search/,
  );
});
