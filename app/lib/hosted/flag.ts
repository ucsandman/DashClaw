export function isHostedMode(): boolean {
  return process.env.DASHCLAW_HOSTED === 'true';
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// Zero is a real answer here ("none"), so only a missing or unreadable value
// falls back.
function parseCount(value: string | undefined, fallback: number): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** HOSTED_MAX_ACTIVE_TRIALS=0 pauses new trials. Existing ones keep working. */
export function trialSignupsPaused(): boolean {
  return hostedConfig().maxActiveTrials === 0;
}

export function hostedConfig(): {
  trialDays: number;
  trialActionCap: number;
  maxProvisionsPerIpPerDay: number;
  maxActiveTrials: number;
  /** New trials allowed in any 60 minutes, all visitors together. 0 = no limit. */
  maxTrialsPerHour: number;
} {
  return {
    trialDays: parsePositiveInt(process.env.HOSTED_TRIAL_DAYS, 30),
    trialActionCap: parsePositiveInt(process.env.HOSTED_TRIAL_ACTION_CAP, 10000),
    maxProvisionsPerIpPerDay: parsePositiveInt(process.env.HOSTED_PROVISION_MAX_PER_IP_PER_DAY, 5),
    maxActiveTrials: parseCount(process.env.HOSTED_MAX_ACTIVE_TRIALS, 500),
    maxTrialsPerHour: parseCount(process.env.HOSTED_MAX_TRIALS_PER_HOUR, 0),
  };
}
