const ACT_FINGERPRINT = /^hmac-sha256:[0-9a-f]{64}$/;

export function isActFingerprint(value: unknown): value is string {
  return typeof value === 'string' && ACT_FINGERPRINT.test(value);
}

/**
 * True when the client masked a value and did not say which exact act it
 * stands for. Clients mask secrets as "[REDACTED]" before an act leaves the
 * machine, so `deploy --token=[REDACTED]` may be any number of commands.
 * Current clients add `act.fingerprint`, a digest of the original act keyed
 * with the API key. It is part of the act, so act_content_hash covers it.
 * Without one, no approval may cover the act.
 */
export function isUnboundMaskedAct(act: unknown): boolean {
  if (!act || typeof act !== 'object' || isActFingerprint((act as { fingerprint?: unknown }).fingerprint)) return false;
  return (JSON.stringify(act) ?? '').includes('[REDACTED]') || saysItLeftSomethingOut(act);
}

/**
 * The act itself says that it does not show everything: it counts secret values
 * the client took out, or a tool's arguments were longer than the excerpt.
 */
function saysItLeftSomethingOut(act: object): boolean {
  const { secrets_found: found, tool } = act as { secrets_found?: unknown; tool?: { secrets_found?: unknown; input_bytes?: unknown; input_excerpt?: unknown } | null };
  if (Number(found) > 0) return true;
  if (!tool || typeof tool !== 'object') return false;
  if (Number(tool.secrets_found) > 0) return true;
  const shown = typeof tool.input_excerpt === 'string' ? new TextEncoder().encode(tool.input_excerpt).length : 0;
  return Number(tool.input_bytes) > shown;
}

export const UNBOUND_MASKED_ACT_REASON = 'A value in this action was masked, and the client did not say which exact action it stands for, so no approval can release it. Update the DashClaw hook, SDK or plugin on the agent and ask again.';

/** For the person who reviews it: an older client may have hidden a second command. */
export const UNBOUND_MASKED_ACT_WARNING = 'The agent\'s client hid part of this action and did not say what. A second command may be hidden there. Update the client before you approve.';
