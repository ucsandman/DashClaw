import { slackAdapter } from './slack';
import { discordAdapter } from './discord';
import { linearAdapter } from './linear';
import { githubAdapter } from './github';
import { emailAdapter } from './email';
import { readSettingValue, unreadableSettingMessage } from '../setting-value';

/**
 * A governance signal as surfaced to native notification adapters. Field
 * shapes mirror what the adapters read; optional fields are absent on some
 * signal kinds.
 */
export interface GovernanceSignal {
  severity: string;
  label: string;
  detail: string;
  agent_id?: string;
  help?: string;
}

/** Decrypted credential bag keyed by settings key. */
export type AdapterCreds = Record<string, string | undefined>;

/** Per-adapter delivery outcome (sans the injected `provider`). */
export interface AdapterResult {
  success: boolean;
  message: string;
}

/** Aggregate delivery outcome returned to callers. */
export interface NotificationResult extends AdapterResult {
  provider: string;
}

/** Shape of a native notification adapter. */
export interface NotificationAdapter {
  name: string;
  requiredKeys: string[];
  send(
    signals: GovernanceSignal[],
    creds: AdapterCreds,
    orgId?: string,
  ): Promise<AdapterResult>;
}

/** Raw settings row as stored (encrypted values are ciphertext). */
export interface SettingRow {
  key: string;
  value: string | null;
  encrypted?: boolean | null;
}

export const ADAPTERS: NotificationAdapter[] = [
  slackAdapter,
  discordAdapter,
  linearAdapter,
  githubAdapter,
  emailAdapter,
];

/**
 * Deliver signals through all configured and enabled native adapters.
 */
export async function deliverNativeNotifications(
  orgId: string,
  signals: GovernanceSignal[],
  settings: SettingRow[],
  sql?: unknown,
): Promise<NotificationResult[]> {
  // Settings rows are stored raw (encrypted values are ciphertext); decrypt
  // sensitive values before handing them to adapters. A value that cannot be
  // decrypted is left out, so its ciphertext is never sent as a credential.
  const creds: AdapterCreds = {};
  const unreadable = new Set<string>();
  for (const s of settings) {
    const read = readSettingValue(orgId, s);
    creds[s.key] = read.value ?? undefined;
    if (read.unreadable) unreadable.add(s.key);
  }

  const results: NotificationResult[] = [];
  for (const adapter of ADAPTERS) {
    const enabledKey = `DASHCLAW_ALERTS_${adapter.name.toUpperCase()}`;
    if (creds[enabledKey] === 'false') continue;

    const hasKey = adapter.requiredKeys.some((k) => creds[k]);
    if (!hasKey) {
      const lost = adapter.requiredKeys.find((k) => unreadable.has(k));
      if (lost) results.push({ provider: adapter.name, success: false, message: unreadableSettingMessage(lost) });
      continue;
    }

    try {
      const result = await adapter.send(signals, creds, orgId);
      results.push({ provider: adapter.name, ...result });
    } catch (err) {
      results.push({
        provider: adapter.name,
        success: false,
        message: (err as Error)?.message,
      });
    }
  }
  return results;
}
