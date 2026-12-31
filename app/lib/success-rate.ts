/**
 * The success rate on the decisions page: completed actions as a share of the
 * actions whose outcome is known. An action with no confirmed outcome (status
 * 'unknown') is neither a success nor a failure, so it is left out and counted
 * in the tooltip.
 */
export function successRate(stats: {
  total?: number | string | null;
  completed?: number | string | null;
  unknown?: number | string | null;
}): { label: string; title: string } {
  const unknown = Number(stats.unknown) || 0;
  const known = (Number(stats.total) || 0) - unknown;
  const percent = known > 0 ? Math.round(((Number(stats.completed) || 0) / known) * 100) : 0;
  return {
    label: `${percent}%`,
    title: `Completed, out of ${known} actions with a known outcome or still open. ${unknown} with an unconfirmed outcome are left out.`,
  };
}
