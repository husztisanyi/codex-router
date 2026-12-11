function modelGroup(slug) {
  if (slug.startsWith("commandcode/")) return -1;
  if (slug.startsWith("opencode-go-responses/")) return 0;
  if (slug.startsWith("andor/")) return 1;
  if (slug === "pilot/auto") return 3;
  return 2;
}

export function orderWindowsGoPicker(models) {
  return [...models]
    .sort((left, right) => modelGroup(left.slug) - modelGroup(right.slug))
    .map((model, index) => ({ ...model, priority: index + 1 }));
}

export function andorPickerName(slug, modelId) {
  if (slug === "andor/auto") return "auto local (Andor)";
  if (slug === "andor/hermes-qwen-iq4") return "Qwen-iq4 (Andor)";
  return `${modelId} (Andor)`;
}
