import { describe, expect, test } from 'bun:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '../src/i18n';
import { ledgerWindowLabel } from '../src/features/quota/home/windowLabels';
import { QuotaLedger } from '../src/features/quota/home/QuotaLedger';
import { buildQuotaAccount, classifyLimits } from '../src/features/quota/home/fromQuota';
import { buildClaudeQuotaWindows } from '../src/features/quota/providers/claude/data';
import { buildAntigravityQuotaGroups, buildXaiBillingSummary } from '../src/utils/quota';

const now = Date.UTC(2026, 9, 29, 12);
const reset = new Date(now + 86400000).toISOString();
const t = i18n.getFixedT('en');
const windows = buildClaudeQuotaWindows(
  {
    five_hour: { utilization: 20, resets_at: reset },
    seven_day: { utilization: 30, resets_at: reset },
    limits: [
      {
        kind: 'weekly_scoped',
        percent: 40,
        resets_at: reset,
        is_active: true,
        scope: { model: { display_name: 'Fable 5' } },
      },
    ],
  },
  t
);
const limits = classifyLimits('claude', { windows });

describe('ledger window labels', () => {
  test('formats Claude weekly, session and provider-scoped model names consistently', () => {
    expect(ledgerWindowLabel('claude', limits.weekly, 'weekly', t)).toBe('7-day • Weekly');
    expect(ledgerWindowLabel('claude', limits.fiveHour, 'session', t)).toBe('5-hour • Session');
    expect(ledgerWindowLabel('claude', limits.fable, 'fable', t)).toBe('7-day • Fable 5');
  });

  test('formats Codex from the actual window duration, including a monthly plan', () => {
    const limit = { label: 'Monthly limit', periodHours: 168, remainingPct: 50, resetsAt: now };
    expect(ledgerWindowLabel('codex', limit, 'weekly', t)).toBe('7-day • Weekly');
    expect(ledgerWindowLabel('codex', { ...limit, periodHours: 720 }, 'weekly', t)).toBe(
      'Monthly limit'
    );
    expect(ledgerWindowLabel('codex', { ...limit, periodHours: 5 }, 'session', t)).toBe(
      '5-hour • Session'
    );
  });

  test('formats xAI weekly from the actual 168-hour reset window', () => {
    const limit = { remainingPct: 0, periodHours: 168, resetsAt: now };
    expect(ledgerWindowLabel('xai', limit, 'weekly', t)).toBe('7-day • Weekly');
    expect(ledgerWindowLabel('xai', { ...limit, periodHours: 720 }, 'weekly', t)).toBeUndefined();
  });

  test('formats Antigravity windows from the bucket period, not the upstream display name', () => {
    const weekly = {
      label: 'Weekly Limit Remaining',
      periodHours: 168,
      remainingPct: 98,
      resetsAt: now,
    };
    const fiveHour = {
      label: 'Five Hour Limit Remaining',
      periodHours: 5,
      remainingPct: 99,
      resetsAt: now,
    };
    expect(ledgerWindowLabel('antigravity', weekly, 'weekly', t)).toBe('7-day • Weekly');
    expect(ledgerWindowLabel('antigravity', fiveHour, 'session', t)).toBe('5-hour • Session');
    expect(
      ledgerWindowLabel('antigravity', { ...fiveHour, scopeLabel: 'Gemini Models' }, 'session', t)
    ).toBe('5-hour • Gemini Models');
  });

  test('shows one 5-hour and weekly bar per Antigravity model group', async () => {
    await i18n.changeLanguage('en');
    const bucket = (id: string, window: string, remainingFraction: number) => ({
      id,
      label: window === 'weekly' ? 'Weekly Limit Remaining' : 'Five Hour Limit Remaining',
      window,
      remainingFraction,
      resetAtMs: now + 3600000,
      periodHours: window === 'weekly' ? 168 : 5,
    });
    const groups = [
      {
        id: 'gemini',
        label: 'Gemini Models',
        buckets: [bucket('g5', '5h', 0.4), bucket('gw', 'weekly', 0.9)],
      },
      {
        id: 'claude',
        label: 'Claude and GPT Models',
        buckets: [bucket('c5', '5h', 0.95), bucket('cw', 'weekly', 0.8)],
      },
    ];
    const render = (quotaGroups: typeof groups) =>
      renderToStaticMarkup(
        createElement(QuotaLedger, {
          accounts: [
            buildQuotaAccount(
              { file: { name: 'agy.json', type: 'antigravity' }, type: 'antigravity' },
              'agy',
              { status: 'success', groups: quotaGroups },
              { describeError: (_, message) => message }
            ),
          ],
          now,
          redact: true,
          theme: 'light',
          groupBy: 'none',
          actions: { canAct: false, noteFor: () => '', onRename: async () => {} },
          renderResets: () => null,
        })
      );

    const both = render(groups);
    expect(both).toContain('5-hour • Gemini Models');
    expect(both).toContain('5-hour • Claude and GPT Models');
    expect(both).toContain('7-day • Gemini Models');
    expect(both).toContain('7-day • Claude and GPT Models');
    expect(both).toContain('>40%</span>');
    expect(both).toContain('>95%</span>');

    const single = render(groups.slice(0, 1));
    expect(single).toContain('5-hour • Session');
    expect(single).toContain('7-day • Weekly');
    expect(single).not.toContain('Gemini Models');
  });

  test('keeps an untouched Antigravity group that reports no reset time', async () => {
    await i18n.changeLanguage('en');
    // Shape of the live retrieveUserQuotaSummary response: only the group that has been used
    // carries a resetTime on its buckets.
    const groups = buildAntigravityQuotaGroups({
      groups: [
        {
          displayName: 'Gemini Models',
          buckets: [
            {
              bucketId: 'gemini-weekly',
              displayName: 'Weekly Limit Remaining',
              window: 'weekly',
              resetTime: new Date(now + 5 * 86400000).toISOString(),
              remainingFraction: 0.9794865,
            },
            {
              bucketId: 'gemini-5h',
              displayName: 'Five Hour Limit Remaining',
              window: '5h',
              resetTime: new Date(now + 3600000).toISOString(),
              remainingFraction: 0.9914489,
            },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          buckets: [
            {
              bucketId: '3p-weekly',
              displayName: 'Weekly Limit Remaining',
              window: 'weekly',
              remainingFraction: 1,
            },
            {
              bucketId: '3p-5h',
              displayName: 'Five Hour Limit Remaining',
              window: '5h',
              remainingFraction: 1,
            },
          ],
        },
      ],
    } as never);
    const account = buildQuotaAccount(
      { file: { name: 'agy.json', type: 'antigravity' }, type: 'antigravity' },
      'agy',
      { status: 'success', groups },
      { describeError: (_, message) => message }
    );
    // The headline limits (status, runway, forecast) only ever use buckets that have a reset.
    expect(Math.round(account.fiveHour?.remainingPct ?? -1)).toBe(99);
    expect(Math.round(account.weekly?.remainingPct ?? -1)).toBe(98);
    const markup = renderToStaticMarkup(
      createElement(QuotaLedger, {
        accounts: [account],
        now,
        redact: true,
        theme: 'light',
        groupBy: 'none',
        actions: { canAct: false, noteFor: () => '', onRename: async () => {} },
        renderResets: () => null,
      })
    );
    expect(markup).toContain('5-hour • Gemini Models');
    expect(markup).toContain('5-hour • Claude and GPT models');
    expect(markup).toContain('>100%</span>');
    expect(markup.match(/Quota available/g)).toHaveLength(2);
  });

  test('preserves custom labels and leaves absent windows absent', () => {
    const limit = { label: 'Provider pool', remainingPct: 50, resetsAt: now };
    expect(ledgerWindowLabel('claude', null, 'fable', t)).toBeUndefined();
    expect(ledgerWindowLabel('claude', limit, 'weekly', t)).toBe('Provider pool');
    expect(ledgerWindowLabel('plugin', { ...limit, periodHours: 168 }, 'weekly', t)).toBe(
      'Provider pool'
    );
  });

  test.each(['en', 'zh-CN', 'zh-TW', 'ru', 'vi', 'ko'])(
    'localizes every window scope and duration in %s',
    (language) => {
      const translate = i18n.getFixedT(language);
      for (const [kind, limit] of [
        ['weekly', limits.weekly],
        ['session', limits.fiveHour],
        ['fable', limits.fable],
      ] as const) {
        const label = ledgerWindowLabel('claude', limit, kind, translate);
        expect(label).toContain(' • ');
        expect(label).not.toContain('quota_management');
      }
    }
  );

  test('renders normalized labels in the ledger itself', async () => {
    await i18n.changeLanguage('en');
    const account = buildQuotaAccount(
      { file: { name: 'fixture.json', type: 'claude' }, type: 'claude' },
      'fixture',
      { status: 'success', windows },
      { describeError: (_, message) => message }
    );
    const markup = renderToStaticMarkup(
      createElement(QuotaLedger, {
        accounts: [account],
        now,
        redact: true,
        theme: 'light',
        groupBy: 'none',
        actions: { canAct: false, noteFor: () => '', onRename: async () => {} },
        renderResets: () => null,
      })
    );
    expect(markup).toContain('7-day • Weekly');
    expect(markup).toContain('5-hour • Session');
    expect(markup).toContain('7-day • Fable 5');
    expect(markup).not.toContain('<span>7-day limit</span>');
  });

  test('renders the xAI 7-day label in Quota Management', async () => {
    await i18n.changeLanguage('en');
    const billing = buildXaiBillingSummary({
      currentPeriod: {
        type: 'USAGE_PERIOD_TYPE_WEEKLY',
        start: new Date(now).toISOString(),
        end: new Date(now + 168 * 60 * 60 * 1000).toISOString(),
      },
      creditUsagePercent: 100,
    });
    expect(billing).not.toBeNull();
    const account = buildQuotaAccount(
      { file: { name: 'xai-ultra.json', type: 'xai' }, type: 'xai' },
      'xai-ultra',
      { status: 'success', billing },
      { describeError: (_, message) => message }
    );
    const markup = renderToStaticMarkup(
      createElement(QuotaLedger, {
        accounts: [account],
        now,
        redact: true,
        theme: 'light',
        groupBy: 'none',
        actions: { canAct: false, noteFor: () => '', onRename: async () => {} },
        renderResets: () => null,
      })
    );

    expect(markup).toContain('7-day • Weekly');
    expect(markup).toContain('>0%</span>');
  });
});
