/**
 * Statuses that mean a session has ended. A session in any of these is done, so
 * its duration is frozen at updated_at; everything else is treated as live.
 *
 * This file imports nothing, so the DB layer (sessions.ts), the pure retro
 * module and the client pages all read the same list.
 */
export const TERMINAL_STATUSES = ['finished', 'failed', 'closed', 'completed', 'cancelled'];
