import {
  anthropicResetGrantBlocker,
  type AnthropicResetGrant,
  type AnthropicResetGrantKind,
  type AnthropicResetGrantStatus,
} from '@/services/api/claudeResetGrants';

/** Narrows a pick to one reset type and, for a model reset, to one model. */
export interface ResetGrantScope {
  kind?: AnthropicResetGrantKind;
  /** Omitted: any model. null: only grants upstream did not name a model for. */
  model?: string | null;
}

const modelKey = (model: string | null | undefined) => model?.toLowerCase() ?? null;

export const grantInScope = (grant: AnthropicResetGrant, scope: ResetGrantScope = {}): boolean =>
  (!scope.kind || grant.kind === scope.kind) &&
  (scope.model === undefined || modelKey(grant.model) === modelKey(scope.model));

/** Prefer the upstream recommendation; otherwise use stable ID ordering. */
export function selectResetGrant(
  status: AnthropicResetGrantStatus,
  now: number,
  scope?: ResetGrantScope
) {
  if (status.cooldownUntil && Date.parse(status.cooldownUntil) > now) return undefined;
  const usable = status.grants.filter(
    (grant) =>
      grantInScope(grant, scope) &&
      !anthropicResetGrantBlocker(status, grant.id) &&
      (!grant.startsAt || Date.parse(grant.startsAt) <= now) &&
      (!grant.endsAt || Date.parse(grant.endsAt) > now)
  );
  return (
    usable.find((grant) => grant.id === status.nextGrantId) ??
    usable.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
  );
}
