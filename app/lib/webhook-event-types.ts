/**
 * Events a webhook can subscribe to, with the label the /webhooks page shows.
 * POST /api/webhooks accepts exactly these values. This file imports nothing,
 * so the client page can read it.
 */
export const WEBHOOK_EVENT_TYPES = [
  { value: 'all', label: 'All events' },
  { value: 'autonomy_spike', label: 'High agent activity, or actions without clearance' },
  { value: 'high_impact_low_oversight', label: 'High impact, low oversight' },
  { value: 'repeated_failures', label: 'Repeated failures' },
  { value: 'stale_loop', label: 'Stale loop' },
  { value: 'assumption_drift', label: 'Assumption drift' },
  { value: 'stale_assumption', label: 'Stale assumption' },
  { value: 'stale_running_action', label: 'Stale running action' },
  { value: 'approval_pending', label: 'Approval pending' },
  { value: 'approval_granted', label: 'Approval granted' },
  { value: 'approval_denied', label: 'Approval denied' },
];
