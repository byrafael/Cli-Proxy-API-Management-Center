import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNow } from '@/hooks/useNow';
import { useAuthStore } from '@/stores/useAuthStore';
import { useNotificationStore } from '@/stores';
import { apiClient } from '@/services/api/client';
import {
  AnthropicResetGrantError,
  anthropicResetGrantBlocker,
  type AnthropicResetGrantStatus,
} from '@/services/api/claudeResetGrants';
import type { AuthFileItem } from '@/types';
import { normalizeAuthIndex } from '@/utils/quota';
import {
  resetGrantOperations,
  RETRY_WINDOW_MS,
  ResetGrantPreflightError,
  resetGrantFailureMessageKey,
} from './resetGrantOperations';
import { canChooseResetGrant } from './resetGrantChoice';
import { grantInScope, selectResetGrant, type ResetGrantScope } from './selectResetGrant';
import { readResetGrantsForCard, scheduleResetGrantRead } from './resetGrantReads';

/**
 * Card-owned reads; the session-scoped journal owns spending and ambiguous retries.
 *
 * Two ways to spend a grant share one redeem path:
 * - the card's dialog, where the user picks an explicit grant (`openDialog` / `confirm`);
 * - the ledger's reset rows, where the row already names the reset type and model, so the
 *   grant is picked inside that scope and confirmed with the shared dialog (`confirmScope`).
 */
export function useClaudeResetGrants(
  file: AuthFileItem,
  enabled: boolean,
  disabled: boolean,
  refreshToken: unknown,
  onRefresh: () => void
) {
  const { t } = useTranslation();
  const connectionStatus = useAuthStore((state) => state.connectionStatus);
  const [session] = useState(() => apiClient.getConnectionRevision());
  const sessionActive =
    connectionStatus === 'connected' && session === apiClient.getConnectionRevision();
  const showConfirmation = useNotificationStore((state) => state.showConfirmation);
  const showNotification = useNotificationStore((state) => state.showNotification);
  const now = useNow();
  const authIndex = normalizeAuthIndex(file.auth_index ?? file.authIndex);
  const key = JSON.stringify([file.name, authIndex]);
  const [status, setStatus] = useState<AnthropicResetGrantStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [reload, setReload] = useState(0);
  const [dialog, setDialog] = useState<{ key: string; selected: string | null } | null>(null);
  const lock = useRef(false);
  const generation = useRef(0);
  useEffect(() => {
    const version = ++generation.current;
    setStatus(null);
    if (!enabled || disabled || !sessionActive || !authIndex) return;
    let cancelled = false;
    const current = () =>
      !cancelled && version === generation.current && session === apiClient.getConnectionRevision();
    const cancelRead = scheduleResetGrantRead(() => {
      void readResetGrantsForCard(authIndex).then(
        (result) => {
          if (current()) {
            setStatus(result);
            setMessage('');
          }
        },
        (error: unknown) => {
          if (current()) {
            setMessage(
              error instanceof AnthropicResetGrantError && error.code === 'rate_limited'
                ? 'rate_limited'
                : 'read_error'
            );
          }
        }
      );
    }, current);
    return () => {
      cancelled = true;
      cancelRead();
      generation.current += 1;
    };
  }, [authIndex, key, enabled, disabled, sessionActive, session, refreshToken, reload]);

  const operation = resetGrantOperations.inspect(key);
  const pending = operation && !operation.code ? operation : undefined;
  const grants = [...(status?.grants ?? [])];
  if (pending && !grants.some((grant) => grant.id === pending.grantId)) grants.push(pending.grant);
  const expired = Boolean(pending && now - pending.createdAt >= RETRY_WINDOW_MS);
  const blocked = !enabled || disabled || !sessionActive || !authIndex || busy || expired;
  const canRedeemGrant = (grantId: unknown) =>
    !blocked && canChooseResetGrant(status, pending?.grantId, grantId, now);
  const open = Boolean(dialog && dialog.key === key && sessionActive && enabled);
  const selected = open ? (dialog?.selected ?? null) : null;

  /** A pending claim keeps its grant; otherwise `scope` narrows the pick to that reset type. */
  const pickFor = (scope?: ResetGrantScope) =>
    pending?.grantId ?? (status ? selectResetGrant(status, now, scope)?.id : undefined);
  const canUse = (scope?: ResetGrantScope) => canRedeemGrant(pickFor(scope));
  /**
   * Translation key for why a grant in `scope` cannot be spent now, or null when it can
   * (or when the cause is transient page state with nothing useful to say).
   */
  const blockReason = (scope?: ResetGrantScope): string | null => {
    if (busy || disabled || pending) return null;
    if (!sessionActive || !authIndex || !status) return 'claude_reset.blocked';
    if (status.cooldownUntil && Date.parse(status.cooldownUntil) > now)
      return 'claude_reset.cooldown';
    const own = status.grants.filter((grant) => grantInScope(grant, scope) && grant.resetsLeft > 0);
    const reasons = own.map((grant) => {
      const blocker = anthropicResetGrantBlocker(status, grant.id);
      if (blocker) return blocker;
      const dated =
        (!grant.startsAt || Date.parse(grant.startsAt) <= now) &&
        (!grant.endsAt || Date.parse(grant.endsAt) > now);
      return dated ? null : 'not_usable';
    });
    if (reasons.includes(null)) return null;
    if (reasons.includes('not_limited')) return 'quota_management.home.resets_when_limited';
    if (reasons.includes('ineligible')) return 'claude_reset.ineligible';
    return 'claude_reset.unavailable';
  };

  /** Spends one grant. Resolves true when the claim settled and the dialog can close. */
  const redeem = async (grantId: string): Promise<boolean> => {
    if (!canRedeemGrant(grantId) || lock.current || !authIndex) return false;
    const version = generation.current;
    const current = () =>
      session === apiClient.getConnectionRevision() && version === generation.current;
    if (!current() || useAuthStore.getState().connectionStatus !== 'connected') return false;
    lock.current = true;
    setBusy(true);
    try {
      const answer = await resetGrantOperations.run(key, authIndex, grantId);
      if (!current()) return false;
      showNotification(
        answer.code === 'cooldown_clear_failed'
          ? t('auth_files.cooldown_reset_failed', {
              name: file.name,
              message: t('common.unknown_error'),
            })
          : t(`claude_reset.${answer.unresolved ? 'unknown' : answer.code}`),
        !answer.unresolved && (answer.code === 'reset' || answer.code === 'already_used')
          ? 'success'
          : 'error'
      );
      return (
        !answer.unresolved &&
        (answer.code === 'reset' ||
          answer.code === 'already_used' ||
          answer.code === 'cooldown_clear_failed')
      );
    } catch (error: unknown) {
      if (!current()) return false;
      const unresolved = resetGrantOperations.inspect(key);
      showNotification(
        t(
          unresolved && !unresolved.code
            ? 'claude_reset.unknown'
            : resetGrantFailureMessageKey(error),
          {
            code: error instanceof ResetGrantPreflightError ? error.reason : '',
          }
        ),
        'error'
      );
      return false;
    } finally {
      lock.current = false;
      // A concurrent page-wide refresh can invalidate this read generation.
      // Release the local lock regardless, but never refresh a replacement account.
      setBusy(false);
      setReload((value) => value + 1);
      if (current()) onRefresh();
    }
  };

  /** Card dialog: spend the grant the user selected. */
  const confirm = async () => {
    if (!open || !selected) return;
    if (await redeem(selected)) setDialog(null);
  };

  /** Ledger row: spend the grant picked inside `scope`, after the shared confirmation. */
  const confirmScope = (scope?: ResetGrantScope) => {
    const grantId = pickFor(scope);
    if (!grantId || !canRedeemGrant(grantId) || lock.current) return;
    showConfirmation({
      title: t('claude_reset.title'),
      message: t(pending ? 'claude_reset.retry_confirm' : 'claude_reset.confirm_text', {
        name: file.name,
      }),
      confirmText: t(pending ? 'claude_reset.retry' : 'claude_reset.confirm'),
      variant: 'primary',
      onConfirm: async () => {
        await redeem(grantId);
      },
    });
  };

  return {
    count: status?.grants.reduce((sum, grant) => sum + grant.resetsLeft, 0) ?? null,
    grants,
    loading: !status && !message && !pending,
    open,
    selected,
    openDialog: () => {
      if (!blocked && !lock.current) setDialog({ key, selected: null });
    },
    closeDialog: () => {
      if (!lock.current) setDialog(null);
    },
    selectGrant: (grantId: string) => {
      if (open && canRedeemGrant(grantId) && !lock.current) setDialog({ key, selected: grantId });
    },
    blocked,
    buttonLabel: pending ? 'retry' : 'use',
    pendingGrantId: pending?.grantId,
    canRedeemGrant,
    canUse,
    blockReason,
    busy,
    confirm,
    confirmScope,
    message: pending ? (expired ? 'expired' : 'unknown') : message,
  };
}
