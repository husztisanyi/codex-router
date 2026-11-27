- **Readiness follows the published route catalog.** Health now counts only
  selected models that Codex can actually resolve, so an unused protocol
  sibling no longer marks the gateway degraded. Installation dependency
  planning remains fail-safe and still includes the whole selected family when
  no catalog is available.