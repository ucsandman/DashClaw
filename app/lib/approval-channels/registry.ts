/** Every adapter-backed approval channel, in the order they are shown and fired. */
import { emailAdapter } from './email';
import { pagerdutyAdapter } from './pagerduty';
import { pushAdapter } from './push';
import { slackAdapter } from './slack';
import { smsAdapter } from './sms';
import { teamsAdapter } from './teams';
import type { AdapterChannel, ChannelAdapter } from './types';

export const CHANNEL_ADAPTERS: readonly ChannelAdapter[] = [
  slackAdapter,
  teamsAdapter,
  emailAdapter,
  smsAdapter,
  pagerdutyAdapter,
  pushAdapter,
];

export function getChannelAdapter(id: string): ChannelAdapter | null {
  return CHANNEL_ADAPTERS.find((a) => a.id === (id as AdapterChannel)) ?? null;
}
