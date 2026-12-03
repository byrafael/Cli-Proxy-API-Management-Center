import type { AnthropicResetGrantKind } from '@/services/api/claudeResetGrants';

/** One banked reset source (a Claude grant or a Codex credit) shown in the resets cell. */
export interface ResetItem {
  kind: AnthropicResetGrantKind;
  label: string;
  model: string | null;
  left: number;
  expiresAt: number | null;
}

/**
 * Codex's summary count is authoritative; credit details can be partial or stale.
 * Keep the soonest-expiring details up to the summary, then list any missing
 * credits as undated account resets, so the count and breakdown always agree.
 */
/** Counts from upstream can arrive fractional or negative; a reset count is a whole number. */
export const wholeCount = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;

export const reconcileToSummaryCount = (items: ResetItem[], summary: number): ResetItem[] => {
  const sorted = [...items].sort((a, b) => (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity));
  const kept: ResetItem[] = [];
  let remaining = wholeCount(summary);
  for (const item of sorted) {
    if (remaining === 0) break;
    const left = Math.min(item.left, remaining);
    kept.push(left === item.left ? item : { ...item, left });
    remaining -= left;
  }
  if (remaining > 0)
    kept.push({ kind: 'account', label: '', model: null, left: remaining, expiresAt: null });
  return kept;
};

/** Resets of one type, split per model so the row can name it ("2 Fable"). */
export interface ResetGroup {
  /** Stable row key: the type, plus the model for a named model reset. */
  key: string;
  kind: AnthropicResetGrantKind;
  /** Model the resets apply to; null for account resets or an unnamed model. */
  model: string | null;
  count: number;
  nextExpiry: number | null;
  items: ResetItem[];
}

/**
 * Account resets come first, then one group per named model in name order,
 * then model resets whose model upstream did not name.
 */
export const groupResets = (items: ResetItem[], now: number): ResetGroup[] => {
  const groups = new Map<string, ResetGroup>();
  for (const item of items) {
    const model = item.kind === 'model' ? item.model : null;
    const key = model === null ? item.kind : `${item.kind}:${model.toLowerCase()}`;
    const group = groups.get(key) ?? {
      key,
      kind: item.kind,
      model,
      count: 0,
      nextExpiry: null,
      items: [],
    };
    group.items.push(item);
    group.count += item.left;
    if (item.expiresAt !== null && item.expiresAt > now) {
      group.nextExpiry =
        group.nextExpiry === null ? item.expiresAt : Math.min(group.nextExpiry, item.expiresAt);
    }
    groups.set(key, group);
  }
  const rank = (group: ResetGroup) => (group.kind === 'account' ? 0 : group.model === null ? 2 : 1);
  return [...groups.values()]
    .filter((group) => group.count > 0)
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        (a.model ?? '').localeCompare(b.model ?? '', undefined, {
          sensitivity: 'base',
        })
    );
};
