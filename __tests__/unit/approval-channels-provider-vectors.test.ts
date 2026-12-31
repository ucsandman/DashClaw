/**
 * Published vectors and official payload shapes, checked against our own
 * signing, parsing and message building. Nothing here comes from our emulators:
 * every constant names the provider document or official repository it was
 * copied from. The "secrets" below are the providers' own published examples.
 */
import crypto from 'node:crypto';
import { SignJWT } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApprovalContent } from '@/lib/approval-channels/message';
import { buildTriggerEvent, pagerdutyAdapter, verifyPagerDutySignature } from '@/lib/approval-channels/pagerduty';
import { buildSlackBlocks, slackAdapter, verifySlackSignature } from '@/lib/approval-channels/slack';
import { computeTwilioSignature } from '@/lib/approval-channels/sms';
import { __resetTeamsCachesForTests, teamsAdapter } from '@/lib/approval-channels/teams';
import { buttonTokensFor, mintLinkToken } from '@/lib/approval-channels/tokens';
import type { ApprovalActionView, CallbackContext, ChannelConfig } from '@/lib/approval-channels/types';
import { buildEmbedPayload } from '@/lib/discordApprovals';
import { buildTelegramMessage } from '@/lib/telegramApprovals';

const ACTION_ID = 'act_0f3c1b7e-1111-4222-8333-abcdefabcdef';

/** The largest action the API accepts (app/lib/validate.js), with characters Slack has to escape. */
const largest = (actionId = ACTION_ID): ApprovalActionView => ({
  action_id: actionId,
  agent_id: 'a'.repeat(128),
  action_type: 't'.repeat(128),
  declared_goal: '<&>'.repeat(666),
  risk_score: 95,
  reversible: 0,
});

const context = (config: ChannelConfig) => ({ config, orgId: 'org_default', sql: () => {} }) as unknown as CallbackContext;
const hmacHex = (secret: string, text: string) => crypto.createHmac('sha256', secret).update(text).digest('hex');

const savedEnv = { ...process.env };
beforeEach(() => {
  delete process.env.DASHCLAW_CHANNEL_EMULATOR_URL;
  process.env.NEXTAUTH_SECRET = 'provider-vectors-test-secret-0123456789';
});
afterEach(() => {
  process.env = { ...savedEnv };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Twilio X-Twilio-Signature', () => {
  // Source: github.com/twilio/twilio-python (24035f7), tests/unit/test_request_validator.py,
  // ValidationTest.setUp, test_compute_signature and test_compute_signature_duplicate_multi_dict.
  const TOKEN = '12345';
  const URL_SIGNED = 'https://mycompany.com/myapp.php?foo=1&bar=2';

  it('matches the published signature', () => {
    const params = new URLSearchParams([
      ['CallSid', 'CA1234567890ABCDE'],
      ['Digits', '1234'],
      ['From', '+14158675309'],
      ['To', '+18005551212'],
      ['Caller', '+14158675309'],
    ]);
    expect(computeTwilioSignature(TOKEN, URL_SIGNED, params)).toBe('RSOYDt4T1cUTdK1PDd93/VVr8B8=');
  });

  // Twilio sorts the values of a repeated field and drops exact duplicates.
  // twilio 6.4.1, lib/webhooks/webhooks.js: `Array.from(new Set(paramValue)).sort()`.
  it('matches the published signature when a field is repeated', () => {
    const params = new URLSearchParams([
      ['Sid', 'CA123'],
      ['SidAccount', 'AC123'],
      ['Digits', '5678'],
      ['Digits', '1234'],
      ['Digits', '1234'],
    ]);
    expect(computeTwilioSignature(TOKEN, URL_SIGNED, params)).toBe('IK+Dwps556ElfBT0I3Rgjkr1wJU=');
  });
});

describe('Slack', () => {
  // Source: docs.slack.dev/authentication/verifying-requests-from-slack, as copied into
  // github.com/slackapi/python-slack-sdk (e459b54), tests/slack_sdk/signature/test_signature_verifier.py.
  const SECRET = '8f742231b10e8888abcd99yyyzzz85a5';
  const BODY = 'token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V'
    + '&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text='
    + '&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN'
    + '&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c';
  const signed = {
    timestamp: '1531420618',
    signature: 'v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503',
    rawBody: BODY,
  };
  const SIGNED_AT_MS = 1531420618000;

  it('accepts the documented signature example', () => {
    expect(verifySlackSignature(SECRET, signed, SIGNED_AT_MS)).toBe(true);
  });

  it('refuses the documented example once changed, or after five minutes', () => {
    expect(verifySlackSignature(SECRET, { ...signed, rawBody: `${BODY}x` }, SIGNED_AT_MS)).toBe(false);
    expect(verifySlackSignature(SECRET, signed, SIGNED_AT_MS + 301_000)).toBe(false);
  });

  // Limits: @slack/types 3.6.0, dist/block-kit/blocks.d.ts, block-elements.d.ts and composition-objects.d.ts.
  it('keeps the largest request card inside the Block Kit limits', () => {
    const blocks = buildSlackBlocks(buildApprovalContent(largest())) as any[];
    expect(blocks.length).toBeLessThanOrEqual(50);
    for (const block of blocks) {
      if (block.block_id) expect(block.block_id.length).toBeLessThanOrEqual(255);
      if (block.type === 'header') expect(block.text.text.length).toBeLessThanOrEqual(150);
      if (block.type === 'section') {
        if (block.text) expect(block.text.text.length).toBeLessThanOrEqual(3000);
        expect((block.fields ?? []).length).toBeLessThanOrEqual(10);
        for (const field of block.fields ?? []) expect(field.text.length).toBeLessThanOrEqual(2000);
      }
      for (const button of block.type === 'actions' ? block.elements : []) {
        expect(button.text.text.length).toBeLessThanOrEqual(75);
        expect(button.value.length).toBeLessThanOrEqual(2000);
        expect(button.action_id.length).toBeLessThanOrEqual(255);
        if (button.confirm) {
          expect(button.confirm.title.text.length).toBeLessThanOrEqual(100);
          expect(button.confirm.text.text.length).toBeLessThanOrEqual(300);
          expect(button.confirm.confirm.text.length).toBeLessThanOrEqual(30);
        }
      }
    }
  });

  // Payload: github.com/slackapi/bolt-python (739d05e), tests/scenario_tests/test_block_actions.py, `body`.
  // Only action_id and value are ours. The fixture has no `message`, `state` or `enterprise`.
  it('reads the decision from the official block_actions fixture', async () => {
    const buttons = (buildSlackBlocks(buildApprovalContent(largest())) as any[])
      .find((block) => block.type === 'actions').elements;
    const payload = {
      type: 'block_actions',
      user: { id: 'W111', username: 'primary-owner', name: 'primary-owner', team_id: 'T111' },
      api_app_id: 'A111',
      token: 'verification_token',
      container: { type: 'message', message_ts: '111.222', channel_id: 'C111', is_ephemeral: true },
      trigger_id: '111.222.valid',
      team: { id: 'T111', domain: 'workspace-domain', enterprise_id: 'E111', enterprise_name: 'Sandbox Org' },
      channel: { id: 'C111', name: 'test-channel' },
      response_url: 'https://hooks.slack.com/actions/T111/111/random-value',
      actions: [{
        action_id: buttons[0].action_id,
        block_id: 'b',
        text: { type: 'plain_text', text: 'Button', emoji: true },
        value: buttons[0].value,
        type: 'button',
        action_ts: '1596530385.194939',
      }],
    };
    const rawBody = `payload=${encodeURIComponent(JSON.stringify(payload))}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const result = await slackAdapter.verifyCallback!({
      url: 'https://dash.example/api/approval-channels/slack',
      rawBody,
      headers: new Headers({
        'X-Slack-Request-Timestamp': timestamp,
        'X-Slack-Signature': `v0=${hmacHex(SECRET, `v0:${timestamp}:${rawBody}`)}`,
      }),
    } as any, context({ SLACK_SIGNING_SECRET: SECRET, SLACK_APPROVER_USER_IDS: 'W111', SLACK_TEAM_ID: 'T111' }));
    expect(result).toMatchObject({ kind: 'decision', decision: 'allow', actor: 'slack:W111' });
  });
});

describe('PagerDuty', () => {
  // Source: github.com/PagerDuty/go-pagerduty (e4de2e3), webhookv3/webhookv3_test.go:
  // `secret`, `defaultBody` and the "valid" and "mismatch" signatures.
  const SECRET = 'lDQHScfUeXUKaQRNF+8XIiDKZ7XX3itBAYzwU0TARw8lJqRnkKl2iB1anSb0Z+IK';
  const VALID = 'v1=0c0b9495b893a39e70d1fea2fe11fbe0a825f88b9f67846f6cc07dd2bc5476cd';
  const MISMATCH = 'v1=7020c8a7ec668a9b7012bc3dd82e483394b038f4230acc6785efbf2a7d8bcaf5';
  const BODY = [
    '{"event":{"id":"01BWDWL3NYY7LUFPZCC28QUCMK","event_type":"incident.priority_updated","resource_type":"incident',
    '","occurred_at":"2021-04-26T17:36:27.458Z","agent":{"html_url":"https://acme.pagerduty.com/users/PLH1HKV","id"',
    ':"PLH1HKV","self":"https://api.pagerduty.com/users/PLH1HKV","summary":"Tenex Engineer","type":"user_reference"',
    '},"client":null,"data":{"id":"PGR0VU2","type":"incident","self":"https://api.pagerduty.com/incidents/PGR0VU2",',
    '"html_url":"https://acme.pagerduty.com/incidents/PGR0VU2","number":2,"status":"triggered","title":"A little bu',
    'mp in the road","service":{"html_url":"https://acme.pagerduty.com/services/PF9KMXH","id":"PF9KMXH","self":"htt',
    'ps://api.pagerduty.com/services/PF9KMXH","summary":"API Service","type":"service_reference"},"assignees":[{"ht',
    'ml_url":"https://acme.pagerduty.com/users/PTUXL6G","id":"PTUXL6G","self":"https://api.pagerduty.com/users/PTUX',
    'L6G","summary":"User 123","type":"user_reference"}],"escalation_policy":{"html_url":"https://acme.pagerduty.co',
    'm/escalation_policies/PUS0KTE","id":"PUS0KTE","self":"https://api.pagerduty.com/escalation_policies/PUS0KTE","',
    'summary":"Default","type":"escalation_policy_reference"},"teams":[{"html_url":"https://acme.pagerduty.com/team',
    's/PFCVPS0","id":"PFCVPS0","self":"https://api.pagerduty.com/teams/PFCVPS0","summary":"Engineering","type":"tea',
    'm_reference"}],"priority":{"html_url":"https://acme.pagerduty.com/account/incident_priorities","id":"PSO75BM",',
    '"self":"https://api.pagerduty.com/priorities/PSO75BM","summary":"P1","type":"priority_reference"},"urgency":"h',
    'igh","conference_bridge":{"conference_number":1000,"conference_url":"https://example.com"},"resolve_reason":nu',
    'll}}}',
  ].join('');

  it('accepts the published signature and refuses the published mismatch', () => {
    expect(verifyPagerDutySignature(BODY, VALID, SECRET)).toBe(true);
    expect(verifyPagerDutySignature(BODY, MISMATCH, SECRET)).toBe(false);
  });

  // webhookv3.go splits the header on "," and accepts any match, so a secret can be rotated.
  it('accepts a header that carries two signatures', () => {
    expect(verifyPagerDutySignature(BODY, `${MISMATCH},${VALID}`, SECRET)).toBe(true);
  });

  // Envelope: the go-pagerduty body above. Event name: `incident.annotated` in the webhook
  // subscription schema of github.com/PagerDuty/api-schema (3606b19). Note fields (incident, id,
  // content, trimmed, type "incident_note"): the example in
  // docs.pagerduty.com/developer/webhooks-overview, read through a search result and the
  // third party copy in github.com/hookdeck/webhook-skills (fcd2543b), not from the page itself.
  const note = (occurredAt: string, over: Record<string, unknown> = {}) => ({
    event: {
      id: '01BWDWL3NYY7LUFPZCC28QUCMK',
      event_type: 'incident.annotated',
      resource_type: 'incident',
      occurred_at: occurredAt,
      agent: {
        html_url: 'https://acme.pagerduty.com/users/PLH1HKV',
        id: 'PLH1HKV',
        self: 'https://api.pagerduty.com/users/PLH1HKV',
        summary: 'Tenex Engineer',
        type: 'user_reference',
      },
      client: null,
      data: {
        incident: {
          html_url: 'https://acme.pagerduty.com/incidents/PGR0VU2',
          id: 'PGR0VU2',
          self: 'https://api.pagerduty.com/incidents/PGR0VU2',
          summary: 'A little bump in the road',
          type: 'incident_reference',
        },
        id: 'P2LA89X',
        content: 'approve K7FMQ3',
        trimmed: false,
        type: 'incident_note',
      },
      ...over,
    },
  });
  const receive = (body: unknown) => {
    const rawBody = JSON.stringify(body);
    return pagerdutyAdapter.verifyCallback!({
      url: 'https://dash.example/api/approval-channels/pagerduty',
      rawBody,
      headers: new Headers({ 'X-PagerDuty-Signature': `v1=${hmacHex(SECRET, rawBody)}` }),
    } as any, context({ PAGERDUTY_WEBHOOK_SECRET: SECRET, PAGERDUTY_APPROVER_USER_IDS: 'PLH1HKV' }));
  };

  it('takes the note text from event.data.content and the author from event.agent.id', async () => {
    expect(await receive(note(new Date().toISOString()))).toMatchObject({
      kind: 'decision', decision: 'allow', target: { replyCode: 'K7FMQ3' }, actor: 'pagerduty:PLH1HKV',
    });
  });

  it('gives no one the decision when event.agent is null', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await receive(note(new Date().toISOString(), { agent: null }))).kind).toBe('ack');
  });

  // docs.pagerduty.com/developer/webhook-behavior (read through a search result, not live): failed deliveries are retried for up to 48 hours,
  // any 4xx other than 429 is a permanent failure, and "After 3 consecutive webhooks are dropped due
  // to delivery failure" the subscription is disabled for 24 hours. A genuine event that arrives late
  // must therefore be acknowledged (2xx) without effect. `reject` is answered 401 by the route.
  it('acknowledges a genuine event that PagerDuty delivers late, without acting on it', async () => {
    const late = new Date(Date.now() - 60 * 60_000).toISOString();
    expect((await receive(note(late))).kind).toBe('ack');
  });

  // Source: github.com/PagerDuty/api-schema (3606b19), Events API v2, POST /enqueue:
  // required routing_key and event_action; Payload requires summary, severity and source.
  it('sends the fields the Events API v2 schema requires', () => {
    const event = buildTriggerEvent({
      routingKey: 'e93facc04764012d7bfb002500d5d1a6',
      content: buildApprovalContent(largest()),
      actionId: largest().action_id,
      replyCode: 'K7FMQ3',
      publicBaseUrl: 'https://dash.example',
    });
    expect(event).toMatchObject({ routing_key: expect.any(String), event_action: 'trigger' });
    expect(event.payload.summary).toEqual(expect.any(String));
    expect(event.payload.source).toEqual(expect.any(String));
    expect(['critical', 'warning', 'error', 'info']).toContain(event.payload.severity);
  });
});

describe('Microsoft Teams', () => {
  // Source: botframework-connector 4.23.3, lib/auth/authenticationConstants.js: ServiceUrlClaim,
  // ToBotFromChannelTokenIssuer, ToBotFromChannelOpenIdMetadataUrl. The token audience is the bot's app id
  // (lib/auth/channelValidation.js). Only the key pair is ours.
  const SERVICE_URL_CLAIM = 'serviceurl';
  const ISSUER = 'https://api.botframework.com';
  const METADATA_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
  const KEYS_URL = 'https://login.botframework.com/v1/.well-known/keys';
  const SERVICE_URL = 'https://smba.trafficmanager.net/amer/';
  const APP_ID = '11111111-1111-1111-1111-111111111111';
  const TENANT = '22222222-2222-2222-2222-222222222222';
  const APPROVER = '33333333-3333-3333-3333-333333333333';
  const CONVERSATION = 'a:17I0kl9EkpE1O9PH5TWrzrLNwnWWcfrU7QZjKR0WSfOpzbfcAg2IaydGElSo10tVr4C7Fc6G';
  const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });

  const config: ChannelConfig = {
    TEAMS_APP_ID: APP_ID,
    TEAMS_APP_PASSWORD: 'not-used',
    TEAMS_TENANT_ID: TENANT,
    TEAMS_APPROVER_AAD_IDS: APPROVER,
    TEAMS_CONVERSATION_REF: JSON.stringify({
      [APPROVER]: { serviceUrl: SERVICE_URL, conversationId: CONVERSATION, tenantId: TENANT },
    }),
  };

  async function press(claim: string, issuer = ISSUER) {
    __resetTeamsCachesForTests();
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      if (String(url) === METADATA_URL) return Response.json({ issuer: ISSUER, jwks_uri: KEYS_URL });
      if (String(url) === KEYS_URL) {
        const jwk = pair.publicKey.export({ format: 'jwk' });
        return Response.json({ keys: [{ ...jwk, kid: 'k1', use: 'sig', endorsements: ['msteams'] }] });
      }
      throw new Error('unexpected request');
    }));
    const token = await new SignJWT({ [claim]: SERVICE_URL })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1', typ: 'JWT' })
      .setIssuer(issuer).setAudience(APP_ID).setIssuedAt().setExpirationTime('1h')
      .sign(pair.privateKey);
    // Shape: learn.microsoft.com/microsoftteams/platform/concepts/cards/cards-actions. Action.Submit arrives as
    // a `message` activity with the button's data object in `value`, no `text`, and the card's id in `replyToId`.
    const activity = {
      type: 'message',
      id: 'f:5b6c',
      channelId: 'msteams',
      serviceUrl: SERVICE_URL,
      from: { id: '29:1abc', name: 'Ann', aadObjectId: APPROVER },
      conversation: { conversationType: 'personal', tenantId: TENANT, id: CONVERSATION },
      recipient: { id: `28:${APP_ID}`, name: 'DashClaw' },
      replyToId: '1622749593560',
      channelData: { tenant: { id: TENANT } },
      value: { dashclaw: { v: 2, d: 'deny', b: 'QUFBQUFBQUFBQUFBQUFBQQ.QkJCQkJCQkJCQkJCQkJCQg' } },
    };
    return teamsAdapter.verifyCallback!({
      url: 'https://dash.example/api/approval-channels/teams',
      rawBody: JSON.stringify(activity),
      headers: new Headers({ Authorization: `Bearer ${token}` }),
    } as any, context(config));
  }

  it('accepts a button press signed with the official claims', async () => {
    expect(await press(SERVICE_URL_CLAIM)).toMatchObject({
      kind: 'decision', decision: 'deny', actor: `teams:${APPROVER}`,
    });
  });

  it('refuses a token without the lower case service URL claim, or from another issuer', async () => {
    expect((await press('serviceUrl')).kind).toBe('reject');
    expect((await press(SERVICE_URL_CLAIM, 'https://sts.windows.net/x/')).kind).toBe('reject');
  });
});

describe('Telegram', () => {
  // Source: @grammyjs/types 5.2.0, markup.d.ts, CallbackButton.callback_data: "1-64 bytes".
  // Message text limit, methods.d.ts, sendMessage: 1-4096 characters.
  it('keeps button data within 64 bytes and the text within 4096 characters', () => {
    const buttons = buttonTokensFor(mintLinkToken()!.rowId);
    expect(buttons).not.toBeNull();
    const action = { ...largest(), declared_goal: '<&>'.repeat(3000) };
    const full = buildApprovalContent(action);
    for (const options of [{ buttons, full }, { full }, { buttons }, {}]) {
      expect(buildTelegramMessage({ ...action }, undefined, options).text.length).toBeLessThanOrEqual(4096);
    }
    const data = buildTelegramMessage({ ...action }, undefined, { buttons, full }).reply_markup.inline_keyboard.flat()
      .flatMap((button) => button.callback_data ?? []);
    expect(data).toHaveLength(2);
    for (const value of data) {
      const bytes = Buffer.byteLength(value, 'utf8');
      expect(bytes).toBeGreaterThanOrEqual(1);
      expect(bytes).toBeLessThanOrEqual(64);
    }
  });
});

describe('Discord', () => {
  // Source: github.com/discord/discord-api-docs (391bea7), developers/components/reference.mdx: custom_id is a
  // "string of 1 to 100 characters"; developers/resources/message.mdx, embed limits: field value 1024, footer 2048.
  // A strict message and the full one an admin can switch on.
  const payloads = (actionId = ACTION_ID) => {
    const action = largest(actionId);
    return [undefined, { content: buildApprovalContent(action), answerable: true }]
      .map((full) => buildEmbedPayload({ ...action }, undefined, { full }));
  };
  const customIds = (actionId: string) => payloads(actionId)
    .flatMap((payload) => payload.components.flatMap((row) => row.components))
    .flatMap((button) => button.custom_id ?? []);

  it('stays within the limits for an action id DashClaw generates', () => {
    expect(customIds(ACTION_ID)).toHaveLength(2);
    for (const id of customIds(ACTION_ID)) expect(id.length).toBeLessThanOrEqual(100);
    for (const embed of payloads().flatMap((payload) => payload.embeds)) {
      for (const field of embed.fields) expect(field.value.length).toBeLessThanOrEqual(1024);
      expect(embed.footer!.text.length).toBeLessThanOrEqual(2048);
    }
  });

  // POST /api/actions accepts a caller supplied action_id of up to 128 characters (app/lib/validate.js).
  it('stays within 100 characters for every caller chosen action id that gets a button', () => {
    const longest = `act_${'b'.repeat(80)}`;
    expect(customIds(longest)).toEqual([`ap:${longest}`, `dn:${longest}`]);
    expect(customIds(longest).every((id) => id.length <= 100)).toBe(true);
    expect(customIds(`act_${'b'.repeat(124)}`)).toEqual([]);
  });
});
