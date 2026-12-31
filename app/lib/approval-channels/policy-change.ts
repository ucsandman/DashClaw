/**
 * Whether changing one setting needs a person who is signed in, rather than an
 * API key that an agent may hold.
 */
import type { SqlTag } from '../types/db';
import { loadChannelConfig } from './config';
import { answerAnyKey, channelsReachedBy, widensChannelPolicy } from './policy-settings';

/** `value` is undefined when the setting is being deleted. Throws when the switches cannot be read. */
export async function settingNeedsPerson(sql: SqlTag, orgId: string, key: unknown, value: unknown): Promise<boolean> {
  if (widensChannelPolicy(key, value)) return true;
  const channels = channelsReachedBy(key, value);
  if (channels.length === 0) return false;
  const config = await loadChannelConfig(sql, orgId, { failClosed: true });
  return channels.some((channel) => config[answerAnyKey(channel)] === 'true');
}
