// effective-window.ts — pure operating-window calculation for simple-statusline.
// Resolves the effective display context window when Pi's compaction.modelOverrides
// raises a model's reserveTokens above the base compaction reserve to enforce a
// smaller operating envelope on a larger physical window.
// No I/O and no Pi runtime types here — everything is pure and unit-testable.

/** Pi's built-in default for `compaction.reserveTokens` (`SETTINGS_DEFAULTS.compaction.reserveTokens`). */
export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;

export interface ModelIdentityLike {
  provider?: unknown;
  id?: unknown;
}

export interface SettingsLike {
  compaction?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Compute the model's effective operating context window from Pi's merged compaction
 * settings.
 *
 * Pi triggers auto-compaction when `contextTokens > physicalWindow - reserveTokens`.
 * When `compaction.modelOverrides["<provider>/<id>"].reserveTokens` raises a model's
 * reserve above the base `compaction.reserveTokens` (default 16,384), the extra reserve
 * (`overrideReserve - baseReserve`) carves out an operating envelope of:
 *
 *   effectiveWindow = physicalWindow - (overrideReserve - baseReserve)
 *
 * so `effectiveWindow - baseReserve === physicalWindow - overrideReserve`.
 *
 * Falls back safely to `physicalWindow` when compaction is disabled, no larger per-model
 * override applies, or any setting value is missing, malformed, or degenerate
 * (`overrideReserve >= physicalWindow` or `effectiveWindow <= 0`).
 */
export function resolveEffectiveContextWindow(
  physicalWindow: number,
  model: ModelIdentityLike | undefined,
  settings: SettingsLike | undefined,
): number {
  if (!Number.isFinite(physicalWindow) || physicalWindow <= 0) return physicalWindow;
  if (!model || typeof model.provider !== "string" || model.provider.length === 0 || typeof model.id !== "string" || model.id.length === 0) {
    return physicalWindow;
  }
  if (!isPlainObject(settings)) return physicalWindow;

  const compaction = settings.compaction;
  if (!isPlainObject(compaction)) return physicalWindow;
  if (compaction.enabled === false) return physicalWindow;

  // Match Pi's SettingsManager: omitted ordinary reserveTokens falls back to 16,384,
  // while an invalid explicit value is rejected (here, safely degrading to physicalWindow).
  let baseReserve = DEFAULT_COMPACTION_RESERVE_TOKENS;
  if (compaction.reserveTokens !== undefined) {
    if (!isNonNegativeSafeInteger(compaction.reserveTokens)) return physicalWindow;
    baseReserve = compaction.reserveTokens;
  }

  const overrides = compaction.modelOverrides;
  if (!isPlainObject(overrides)) return physicalWindow;

  const modelKey = `${model.provider}/${model.id}`;
  if (!Object.hasOwn(overrides, modelKey)) return physicalWindow;

  const entry = overrides[modelKey];
  if (!isPlainObject(entry)) return physicalWindow;

  const overrideReserve = entry.reserveTokens;
  if (!isNonNegativeSafeInteger(overrideReserve)) return physicalWindow;
  if (overrideReserve <= baseReserve) return physicalWindow;
  if (overrideReserve >= physicalWindow) return physicalWindow;

  const effectiveWindow = physicalWindow - (overrideReserve - baseReserve);
  return effectiveWindow > 0 ? effectiveWindow : physicalWindow;
}
