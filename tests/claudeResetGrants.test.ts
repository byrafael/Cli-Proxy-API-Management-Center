import { selectResetGrant } from '../src/features/quota/providers/claude/selectResetGrant';
import {
  groupResets,
  reconcileToSummaryCount,
  wholeCount,
} from '../src/features/quota/home/resetItems';
import { placeTip } from '../src/features/quota/home/tipPlacement';

import { afterEach, describe, expect, test } from 'bun:test';
import {
  anthropicResetGrantBlocker,
  claimClaudeResetGrant,
  parseAnthropicResetGrantStatus,
  readClaudeOrganization,
  readClaudeResetGrants,
  scopedModelNames,
  AnthropicResetGrantUnknownOutcome,
  AnthropicResetGrantError,
  ANTHROPIC_RESET_RESULTS,
  type AnthropicResetSettledCode,
} from '../src/services/api/claudeResetGrants';
import { apiCallApi, type ApiCallRequest } from '../src/services/api/apiCall';
import {
  createResetGrantOperations,
  ResetGrantPreflightError,
  resetGrantFailureMessageKey,
  RETRY_WINDOW_MS,
} from '../src/features/quota/providers/claude/resetGrantOperations';

const organization = '11111111-2222-3333-4444-555555555555';
const grant = { id: 'test-grant', resets_total: 2, resets_left: 2, usable_now: true };
const block = { eligible: true, at_limit: true, grants: [grant] };
const status = () => parseAnthropicResetGrantStatus(block)!;
const originalRequest = apiCallApi.request;
afterEach(() => {
  apiCallApi.request = originalRequest;
});

describe('Claude reset grant fail-closed parsing', () => {
  test('valid block and refusing defaults', () => {
    expect(status().grants[0].useRequiresLimit).toBe(true);
    expect(anthropicResetGrantBlocker(status(), grant.id)).toBeNull();
    expect(anthropicResetGrantBlocker({ ...status(), atLimit: false }, grant.id)).toBe(
      'not_limited'
    );
    expect(anthropicResetGrantBlocker({ ...status(), eligible: false }, grant.id)).toBe(
      'ineligible'
    );
    const missing = parseAnthropicResetGrantStatus({
      ...block,
      grants: [{ ...grant, usable_now: undefined }],
    })!;
    expect(anthropicResetGrantBlocker(missing, grant.id)).toBe('not_usable');
  });
  test('rejects malformed blocks and grants', () => {
    for (const value of [
      undefined,
      {},
      { ...block, eligible: 1 },
      { ...block, grants: {} },
      { ...block, grants: [grant, grant] },
      { ...block, cooldown_until: 'bad' },
    ]) {
      expect(parseAnthropicResetGrantStatus(value)).toBeNull();
    }
    for (const fields of [
      { id: '../bad' },
      { resets_left: -1 },
      { resets_left: 3 },
      { resets_total: 1.5 },
      { paused: 'false' },
      { starts_at: 'bad' },
      { clears: {} },
    ]) {
      expect(
        parseAnthropicResetGrantStatus({ ...block, grants: [{ ...grant, ...fields }] })
      ).toBeNull();
    }
  });
});

test('exact proxied GET/profile/claim contract, no provider token in frontend', async () => {
  const calls: ApiCallRequest[] = [];
  apiCallApi.request = async (request) => {
    calls.push(request);
    const body =
      request.method === 'POST'
        ? { result: 'reset' }
        : request.url.endsWith('profile')
          ? { organization: { uuid: organization } }
          : { cedar_ember: block };
    return { statusCode: 200, body, bodyText: '', header: {} };
  };
  await readClaudeResetGrants('index');
  expect(await readClaudeOrganization('index')).toBe(organization);
  expect(await claimClaudeResetGrant('index', organization, grant.id, 'request-1')).toBe('reset');
  expect(calls[0].url).toBe('https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1');
  expect(calls[1].url).toBe('https://api.anthropic.com/api/oauth/profile');
  expect(calls[2].url).toBe(
    `https://api.anthropic.com/api/organizations/${organization}/reset_rate_limits`
  );
  expect(JSON.parse(calls[2].data!)).toEqual({
    program: 'cedar_ember',
    grant_id: grant.id,
    request_id: 'request-1',
  });
  for (const call of calls) {
    expect(call.authIndex).toBe('index');
    expect(call.header?.Authorization).toBe('Bearer $TOKEN$');
    expect(call.header?.['anthropic-beta']).toBe('oauth-2025-04-20');
    expect(call.header?.['User-Agent']).toBe('claude-cli/2.1.280 (external, cli)');
  }
});

test('claim terminal mappings and ambiguous outcomes', async () => {
  for (const result of ANTHROPIC_RESET_RESULTS) {
    apiCallApi.request = async () => ({
      statusCode: 200,
      body: { result },
      bodyText: '',
      header: {},
    });
    expect(await claimClaudeResetGrant('a', organization, grant.id, 'r')).toBe(result);
  }
  for (const [statusCode, code] of [
    [401, 'auth_error'],
    [403, 'auth_error'],
    [429, 'rate_limited'],
  ] as const) {
    apiCallApi.request = async () => ({ statusCode, body: null, bodyText: '', header: {} });
    expect(await claimClaudeResetGrant('a', organization, grant.id, 'r')).toBe(code);
  }
  for (const statusCode of [200, 400, 500]) {
    apiCallApi.request = async () => ({
      statusCode,
      body: { result: 'unexpected' },
      bodyText: '',
      header: {},
    });
    await expect(claimClaudeResetGrant('a', organization, grant.id, 'r')).rejects.toBeInstanceOf(
      AnthropicResetGrantUnknownOutcome
    );
  }
  apiCallApi.request = async () => {
    throw new Error('private upstream detail');
  };
  await expect(claimClaudeResetGrant('a', organization, grant.id, 'r')).rejects.toThrow(
    'outcome is unknown'
  );
});

function setup() {
  let revision = 1;
  let now = 100;
  let count = 0;
  const ids: string[] = [];
  const deps = {
    revision: () => revision,
    now: () => now,
    requestId: () => `request-${++count}`,
    readStatus: async () => status(),
    readOrganization: async () => organization,
    claim: async (
      _auth: string,
      _org: string,
      _grant: string,
      id: string
    ): Promise<AnthropicResetSettledCode> => {
      ids.push(id);
      throw new AnthropicResetGrantUnknownOutcome();
    },
  };
  return {
    deps,
    ids,
    nextSession: () => {
      revision++;
    },
    advance: () => {
      now += RETRY_WINDOW_MS;
    },
  };
}

test('unknown outcome retains request ID across retries; expiry blocks', async () => {
  const h = setup();
  const operations = createResetGrantOperations(h.deps);
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow();
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow();
  expect(h.ids).toEqual(['request-1', 'request-1']);
  await expect(operations.run('account', 'a', 'other-grant')).rejects.toThrow('expired');
  h.advance();
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow('expired');
  expect(h.ids).toHaveLength(2);
});

test('fresh spend rechecks eligibility and blocks concurrent clicks', async () => {
  const h = setup();
  h.deps.readStatus = async () => ({ ...status(), eligible: false });
  const operations = createResetGrantOperations(h.deps);
  const first = operations.run('account', 'a', grant.id);
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow('busy');
  await expect(first).rejects.toThrow('blocked');
  expect(h.ids).toHaveLength(0);
});

test('session change during profile read prevents POST and isolates journal', async () => {
  const h = setup();
  const operations = createResetGrantOperations(h.deps);
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow();
  h.nextSession();
  expect(operations.inspect('account')).toBeUndefined();
  h.deps.readOrganization = async () => {
    h.nextSession();
    return organization;
  };
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow('session');
  expect(h.ids).toHaveLength(1);
});

test('retry binds original organization', async () => {
  const h = setup();
  const operations = createResetGrantOperations(h.deps);
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow();
  h.deps.readOrganization = async () => 'aaaaaaaa-2222-3333-4444-555555555555';
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow('identity');
  expect(h.ids).toHaveLength(1);
});

test('a retry refusal keeps the ambiguous original operation open', async () => {
  const h = setup();
  const operations = createResetGrantOperations(h.deps);
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow();
  h.deps.claim = async (_auth, _org, _grant, id) => {
    h.ids.push(id);
    return 'rate_limited';
  };
  expect(await operations.run('account', 'a', grant.id)).toEqual({
    code: 'rate_limited',
    unresolved: true,
  });
  expect(operations.inspect('account')?.code).toBeUndefined();
  h.deps.claim = async (_auth, _org, _grant, id) => {
    h.ids.push(id);
    return 'already_used';
  };
  expect(await operations.run('account', 'a', grant.id)).toEqual({
    code: 'already_used',
    unresolved: false,
  });
  expect(h.ids).toEqual(['request-1', 'request-1', 'request-1']);
});

test('no retry after the deadline expires during profile lookup', async () => {
  const h = setup();
  const operations = createResetGrantOperations(h.deps);
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow();
  h.deps.readOrganization = async () => {
    h.advance();
    return organization;
  };
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow('expired');
  expect(h.ids).toHaveLength(1);
});

test('date, pause, limit, balance, usability and cooldown gates refuse new spending', async () => {
  for (const fields of [
    { paused: true },
    { resetsLeft: 0 },
    { usableNow: false },
    { startsAt: '2099-01-01T00:00:00Z' },
    { endsAt: '1970-01-01T00:00:00Z' },
  ]) {
    const h = setup();
    h.deps.readStatus = async () => ({
      ...status(),
      grants: [{ ...status().grants[0], ...fields }],
    });
    await expect(createResetGrantOperations(h.deps).run('account', 'a', grant.id)).rejects.toThrow(
      'blocked'
    );
    expect(h.ids).toHaveLength(0);
  }
  for (const fields of [{ atLimit: false }, { cooldownUntil: '2099-01-01T00:00:00Z' }]) {
    const h = setup();
    h.deps.readStatus = async () => ({ ...status(), ...fields });
    await expect(createResetGrantOperations(h.deps).run('account', 'a', grant.id)).rejects.toThrow(
      'blocked'
    );
    expect(h.ids).toHaveLength(0);
  }
});

test('a stale claim answer cannot settle the replacement session operation', async () => {
  const h = setup();
  const operations = createResetGrantOperations(h.deps);
  h.deps.claim = async () => {
    h.nextSession();
    expect(operations.inspect('account')).toBeUndefined();
    return 'reset';
  };
  await expect(operations.run('account', 'a', grant.id)).rejects.toThrow('session');
  expect(operations.inspect('account')).toBeUndefined();
});

test('preflight read failures identify the stage without exposing upstream details', async () => {
  for (const stage of ['organization', 'status'] as const) {
    for (const failure of [new Error('SECRET'), new AnthropicResetGrantError('auth')]) {
      const h = setup();
      const fail = async (): Promise<never> => {
        throw failure;
      };
      if (stage === 'organization') h.deps.readOrganization = fail;
      else h.deps.readStatus = fail;
      const operations = createResetGrantOperations(h.deps);
      try {
        await operations.run('account', 'a', grant.id);
        throw new Error('Expected preflight failure');
      } catch (error) {
        expect(error).toBeInstanceOf(ResetGrantPreflightError);
        expect((error as ResetGrantPreflightError).stage).toBe(stage);
        expect((error as Error).message).not.toContain('SECRET');
        expect(resetGrantFailureMessageKey(error)).toBe(`claude_reset.failure_${stage}`);
      }
      expect(h.ids).toHaveLength(0);
      expect(operations.inspect('account')).toBeUndefined();
    }
  }
  expect(resetGrantFailureMessageKey(new Error('SECRET'))).toBe('claude_reset.blocked');
});

test('request ID generation failure is diagnosed before journaling or dispatch', async () => {
  const h = setup();
  h.deps.requestId = () => {
    throw new Error('crypto unavailable');
  };
  const operations = createResetGrantOperations(h.deps);
  await expect(operations.run('account', 'a', grant.id)).rejects.toMatchObject({
    stage: 'request_id',
    reason: 'generation_failed',
  });
  expect(operations.inspect('account')).toBeUndefined();
  expect(h.ids).toHaveLength(0);
});

test('expiry and cooldown failures have distinct safe diagnostic codes', async () => {
  for (const [fields, reason] of [
    [{ startsAt: '2099-01-01T00:00:00Z' }, 'blocked_not_started'],
    [{ endsAt: '1970-01-01T00:00:00Z' }, 'blocked_grant_expired'],
    [{ paused: true }, 'blocked_paused'],
  ] as const) {
    const h = setup();
    h.deps.readStatus = async () => ({
      ...status(),
      grants: [{ ...status().grants[0], ...fields }],
    });
    await expect(
      createResetGrantOperations(h.deps).run('account', 'a', grant.id)
    ).rejects.toMatchObject({
      stage: 'eligibility',
      reason,
    });
    expect(h.ids).toHaveLength(0);
  }
  const h = setup();
  h.deps.readStatus = async () => ({ ...status(), cooldownUntil: '2099-01-01T00:00:00Z' });
  await expect(
    createResetGrantOperations(h.deps).run('account', 'a', grant.id)
  ).rejects.toMatchObject({
    stage: 'eligibility',
    reason: 'blocked_cooldown',
  });
  expect(h.ids).toHaveLength(0);
});

test('read authentication refusals retain a safe diagnostic code', async () => {
  for (const statusCode of [401, 403]) {
    apiCallApi.request = async () => ({ statusCode, header: {}, body: {}, bodyText: '' });
    await expect(readClaudeOrganization('a')).rejects.toMatchObject({ code: 'auth' });
    await expect(readClaudeResetGrants('a')).rejects.toMatchObject({ code: 'auth' });
  }
});

test('all grant messages and confirmation are translated in six locales', async () => {
  const locales = await Promise.all(
    ['en', 'zh-CN', 'zh-TW', 'ru', 'vi', 'ko'].map(
      async (locale) => (await Bun.file(`src/i18n/locales/${locale}.json`).json()).claude_reset
    )
  );
  for (const locale of locales) {
    expect(Object.keys(locale).sort()).toEqual(Object.keys(locales[0]).sort());
    for (const stage of ['organization', 'status', 'eligibility', 'request_id', 'operation']) {
      expect(locale[`failure_${stage}`]).toContain('{{code}}');
    }
    expect(locale.confirm_text).toContain('{{name}}');
    expect(locale.retry_confirm).toContain('{{name}}');
    expect(typeof locale.remaining).toBe('string');
    expect(locale.count).toContain('{{left}}');
    for (const key of [
      ...ANTHROPIC_RESET_RESULTS,
      'auth_error',
      'rate_limited',
      'unknown',
      'expired',
    ]) {
      expect(typeof locale[key]).toBe('string');
    }
  }
});

test('card selection prefers usable recommendation and has deterministic fallback', () => {
  const base = status();
  const a = { ...base.grants[0], id: 'a' };
  const b = { ...a, id: 'b' };
  const multiple = { ...base, grants: [b, a], nextGrantId: 'b' };
  expect(selectResetGrant(multiple, 0)?.id).toBe('b');
  expect(selectResetGrant({ ...multiple, nextGrantId: null }, 0)?.id).toBe('a');
  expect(selectResetGrant({ ...multiple, grants: [a, { ...b, paused: true }] }, 0)?.id).toBe('a');
  expect(selectResetGrant({ ...multiple, eligible: false }, 0)).toBeUndefined();
  expect(selectResetGrant({ ...multiple, atLimit: false }, 0)).toBeUndefined();
  expect(
    selectResetGrant({ ...multiple, cooldownUntil: new Date(1000).toISOString() }, 0)
  ).toBeUndefined();
  for (const changed of [
    { resetsLeft: 0 },
    { usableNow: false },
    { paused: true },
    { startsAt: new Date(1000).toISOString() },
    { endsAt: new Date(0).toISOString() },
  ]) {
    expect(selectResetGrant({ ...base, grants: [{ ...a, ...changed }] }, 0)).toBeUndefined();
  }
});

test('grant kind follows scope.model and never rejects the block', () => {
  const parsed = parseAnthropicResetGrantStatus({
    ...block,
    grants: [
      { ...grant, id: 'acct' },
      { ...grant, id: 'fable', scope: { model: { display_name: 'Fable 5' } } },
      { ...grant, id: 'odd', scope: 'weird' },
    ],
  })!;
  expect(parsed.grants.map((g) => [g.id, g.kind, g.model])).toEqual([
    ['acct', 'account', null],
    ['fable', 'model', 'Fable 5'],
    ['odd', 'account', null],
  ]);
});

test('selection narrows to a reset kind', () => {
  const base = status();
  const account = { ...base.grants[0], id: 'a', kind: 'account' as const };
  const model = { ...account, id: 'm', kind: 'model' as const, model: 'Fable 5' };
  const both = { ...base, grants: [account, model], nextGrantId: 'a' };
  expect(selectResetGrant(both, 0)?.id).toBe('a');
  expect(selectResetGrant(both, 0, { kind: 'model' })?.id).toBe('m');
  expect(selectResetGrant(both, 0, { kind: 'account' })?.id).toBe('a');
  expect(selectResetGrant({ ...both, grants: [account] }, 0, { kind: 'model' })).toBeUndefined();
});

test('selection narrows to the named model of a model reset', () => {
  const base = status();
  const fable = { ...base.grants[0], id: 'f', kind: 'model' as const, model: 'Fable' };
  const opus = { ...fable, id: 'o', model: 'Opus' };
  const both = { ...base, grants: [fable, opus], nextGrantId: 'f' };
  expect(selectResetGrant(both, 0, { kind: 'model', model: 'Opus' })?.id).toBe('o');
  expect(selectResetGrant(both, 0, { kind: 'model', model: 'fable' })?.id).toBe('f');
  expect(selectResetGrant(both, 0, { kind: 'model', model: 'Sonnet' })).toBeUndefined();
  // An unnamed model row never spends a named model's reset.
  expect(selectResetGrant(both, 0, { kind: 'model', model: null })).toBeUndefined();
  const unnamed = { ...fable, id: 'u', model: null };
  const mixed = { ...both, grants: [fable, unnamed] };
  expect(selectResetGrant(mixed, 0, { kind: 'model', model: null })?.id).toBe('u');
  // Without a model in the scope, any model reset still qualifies.
  expect(selectResetGrant(both, 0, { kind: 'model' })?.id).toBe('f');
});

test('reset rows name the model of a model reset', () => {
  const item = (kind: 'account' | 'model', model: string | null, left: number) => ({
    kind,
    label: '',
    model,
    left,
    expiresAt: null,
  });
  const groups = groupResets(
    [
      item('model', 'Fable', 1),
      item('model', null, 1),
      item('account', null, 3),
      item('model', 'fable', 1),
      item('model', 'Opus', 1),
      item('model', 'Haiku', 0),
    ],
    0
  );
  expect(groups.map((g) => [g.kind, g.model, g.count])).toEqual([
    ['account', null, 3],
    ['model', 'Fable', 2],
    ['model', 'Opus', 1],
    ['model', null, 1],
  ]);
  expect(new Set(groups.map((g) => g.key)).size).toBe(groups.length);
});

test('Claude card uses Codex count and action styles and shared confirmation, not a grant dialog', async () => {
  const card = await Bun.file('src/features/quota/components/QuotaCard.tsx').text();
  const hook = await Bun.file('src/features/quota/providers/claude/ClaudeResetGrants.tsx').text();
  expect(card).toContain('quotaClasses.codexPlanValue}>{claudeReset.count');
  expect(card).toContain('disabled={claudeReset.blocked}');
  expect(card).toContain('onClick={() => claudeReset.confirm()}');
  expect(hook).toContain('showConfirmation({');
  expect(hook).toContain("pending ? 'claude_reset.retry_confirm'");
  expect(hook).not.toContain('<Modal');
  expect(hook).not.toContain('status.grants.map');
});

test('account reads map upstream 429 to a sanitized typed rate-limit failure', async () => {
  let calls = 0;
  apiCallApi.request = async () => {
    calls += 1;
    return { statusCode: 429, body: 'private upstream detail', bodyText: '', header: {} };
  };
  for (const read of [readClaudeResetGrants, readClaudeOrganization]) {
    await expect(read('index')).rejects.toMatchObject({
      name: 'AnthropicResetGrantError',
      code: 'rate_limited',
      message: 'Anthropic reset-grant read failed (rate_limited)',
    });
  }
  expect(calls).toBe(2); // Neither read retries.
});

test('reset-type hover strings exist in six locales with every plural form they need', async () => {
  const plurals: Record<string, string[]> = {
    en: ['one', 'other'],
    ko: ['other'],
    vi: ['other'],
    'zh-CN': ['other'],
    'zh-TW': ['other'],
    ru: ['one', 'few', 'many', 'other'],
  };
  const pluralKeys = [
    'resets_tip_title',
    'resets_tip_all_same',
    'resets_tip_line',
    'resets_tip_no_expiry',
  ];
  const plainKeys = [
    'resets_kind_account',
    'resets_kind_model',
    'resets_use_kind',
    'resets_tip_earliest',
  ];
  for (const [locale, forms] of Object.entries(plurals)) {
    const home = (await Bun.file(`src/i18n/locales/${locale}.json`).json()).quota_management.home;
    const filled = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
    for (const key of [...plainKeys, 'resets_file_disabled']) expect(filled(home[key])).toBe(true);
    for (const key of pluralKeys)
      for (const form of forms) expect(filled(home[`${key}_${form}`])).toBe(true);
  }
});

test('a kind field or non-record scope never marks a model grant', () => {
  const parsed = parseAnthropicResetGrantStatus({
    ...block,
    grants: [
      { ...grant, id: 'k', kind: 'model' },
      { ...grant, id: 's', scope: 'model' },
      { ...grant, id: 'n', scope: { model: null } },
    ],
  })!;
  expect(parsed.grants.map((g) => g.kind)).toEqual(['account', 'account', 'account']);
});

// Live upstream shape (2026-11): grants carry no scope; only the label names the model.
const liveLimits = [
  { kind: 'session', group: 'session', percent: 2, scope: null },
  { kind: 'weekly_all', group: 'weekly', percent: 4, scope: null },
  {
    kind: 'weekly_scoped',
    group: 'weekly',
    percent: 0,
    scope: { model: { id: null, display_name: 'Fable' }, surface: null },
  },
];
const liveGrants = [
  {
    ...grant,
    id: 'full',
    label: 'One full limit reset (November 2026)',
    clears: ['five_hour', 'seven_day', 'seven_day_overage_included'],
    type: 'full',
    gives_back_weekly: false,
  },
  {
    ...grant,
    id: 'fable-launch',
    label: 'New model launch: one Fable reset for Max, Team Premium and Enterprise Premium',
    clears: ['five_hour', 'seven_day_overage_included'],
    type: 'full',
    gives_back_weekly: true,
  },
  {
    ...grant,
    id: 'fable-tenure',
    label: "New model launch: one more Fable reset at 6 months' tenure",
    clears: ['five_hour', 'seven_day_overage_included'],
    type: 'full',
    gives_back_weekly: true,
  },
];

test('a label naming a scoped model marks a model grant', () => {
  expect(scopedModelNames(liveLimits)).toEqual(['Fable']);
  const parsed = parseAnthropicResetGrantStatus(
    { ...block, grants: liveGrants },
    scopedModelNames(liveLimits)
  )!;
  expect(parsed.grants.map((g) => [g.kind, g.model])).toEqual([
    ['account', null],
    ['model', 'Fable'],
    ['model', 'Fable'],
  ]);
  // Without scoped models from the same response, nothing is guessed.
  expect(
    parseAnthropicResetGrantStatus({ ...block, grants: liveGrants })!.grants.map((g) => g.kind)
  ).toEqual(['account', 'account', 'account']);
});

test('model names match whole words, and an ambiguous label stays an account grant', () => {
  const kinds = (label: string, models: string[]) =>
    parseAnthropicResetGrantStatus({ ...block, grants: [{ ...grant, label }] }, models)!.grants[0]
      .kind;
  expect(kinds('one fable reset', ['Fable'])).toBe('model');
  expect(kinds('Fableish reset', ['Fable'])).toBe('account');
  expect(kinds('Opus 5.5 reset', ['Opus 5.5'])).toBe('model');
  expect(kinds('Opus 545 reset', ['Opus 5.5'])).toBe('account');
  expect(kinds('Fable and Opus reset', ['Fable', 'Opus'])).toBe('account');
  expect(scopedModelNames(null)).toEqual([]);
  expect(scopedModelNames([{ scope: { model: { display_name: '' } } }, 'x'])).toEqual([]);
});

test("reading grants passes the response's scoped models to the parser", async () => {
  apiCallApi.request = async () => ({
    statusCode: 200,
    body: { cedar_ember: { ...block, grants: liveGrants }, limits: liveLimits },
    bodyText: '',
    header: {},
  });
  const read = await readClaudeResetGrants('index');
  expect(read.grants.filter((g) => g.kind === 'model').length).toBe(2);
});

test('Codex summary count wins over partial or extra credit details', () => {
  const dated = { kind: 'account' as const, label: 'Credit 1', model: null, left: 1, expiresAt: 5 };
  expect(reconcileToSummaryCount([dated], 3)).toEqual([
    dated,
    { kind: 'account', label: '', model: null, left: 2, expiresAt: null },
  ]);
  expect(reconcileToSummaryCount([dated], 1)).toEqual([dated]);
  // A lower summary wins: keep the soonest expiries, drop the rest, zero shows nothing.
  const later = { ...dated, label: 'Credit 2', expiresAt: 9 };
  expect(reconcileToSummaryCount([later, dated], 1)).toEqual([dated]);
  expect(reconcileToSummaryCount([dated, later], 0)).toEqual([]);
  expect(reconcileToSummaryCount([{ ...dated, left: 3 }], 2)).toEqual([{ ...dated, left: 2 }]);
  expect(reconcileToSummaryCount([], 2)).toEqual([
    { kind: 'account', label: '', model: null, left: 2, expiresAt: null },
  ]);
});

test('reset counts are whole and never negative', () => {
  const dated = { kind: 'account' as const, label: 'Credit 1', model: null, left: 1, expiresAt: 5 };
  expect(wholeCount(2.7)).toBe(2);
  expect(wholeCount(-1)).toBe(0);
  expect(wholeCount(Number.NaN)).toBe(0);
  expect(reconcileToSummaryCount([dated], 2.5)).toEqual([
    dated,
    { kind: 'account', label: '', model: null, left: 1, expiresAt: null },
  ]);
});

test('hover card stays inside the viewport', () => {
  const viewport = { width: 1000, height: 800 };
  const card = { width: 300, height: 200 };
  // Room below: right-aligned under the row.
  expect(placeTip({ top: 100, bottom: 130, right: 900 }, card, viewport)).toEqual({
    top: 136,
    left: 600,
  });
  // Near the bottom: flips above the row.
  expect(placeTip({ top: 700, bottom: 730, right: 900 }, card, viewport)).toEqual({
    top: 494,
    left: 600,
  });
  // Near the left edge and too tall for either side: clamped to the margins.
  expect(
    placeTip({ top: 300, bottom: 330, right: 100 }, { width: 300, height: 900 }, viewport)
  ).toEqual({ top: 8, left: 8 });
});
