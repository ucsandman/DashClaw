/**
 * POST /api/marketing/guard-playground
 *
 * The public "type a command, see the verdict" playground on the landing
 * page. Takes one piece of text and returns what the real guard engine
 * decides for it against the default pack a new install is seeded with.
 * No signup, no API key.
 *
 * Body:     { "command": string }   (1 to 500 characters after trimming)
 * Returns:  { decision, reason, policies[], warnings[], risk_score,
 *             classified_as, evaluated_as, rules_checked,
 *             rejected_before_evaluation, simulated: true }
 *
 * Reachability: under /api/marketing, which middleware.js already lists in
 * PUBLIC_ROUTES and which the demo-mode dispatch forwards to the real handler
 * (the public site is the demo deployment).
 *
 * What this route must never do, and how that holds:
 * - Write anything. It never opens a database connection: there is no getSql
 *   and no repository import here or in app/lib/guard-playground. The engine
 *   runs in its dry-run mode against an in-memory "new install" (see
 *   app/lib/guard-playground/evaluate.ts), so no decision, action, approval
 *   or funnel row can exist for a playground call. It records no marketing
 *   event either.
 * - Run the command. The text is only ever matched against patterns.
 * - Reflect input. The response never echoes the command; errors are fixed
 *   strings. Engine reason text can quote a fragment of the input (a branch
 *   name, say), which is why the response is JSON and the page renders it as
 *   text.
 *
 * Abuse limits: a per-visitor budget (20 per minute) on top of the
 * middleware's per-IP limiter, a 500 character cap on the command, and an
 * 8 KB cap on the body.
 */

import { NextResponse } from 'next/server';
import { evaluatePlaygroundCommand, PlaygroundUnavailable } from '../../../lib/guard-playground/evaluate';
import { playgroundClientKey, takePlaygroundSlot } from '../../../lib/guard-playground/rate-limit';
import { PLAYGROUND_MAX_COMMAND_LENGTH } from '../../../lib/guard-playground/shared';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const MAX_BODY_BYTES = 8 * 1024;

function json(payload: unknown, status: number, headers: Record<string, string> = {}) {
  return NextResponse.json(payload, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

/**
 * Read the body, giving up as soon as it passes `maxBytes`. A declared
 * content-length is checked before this runs, but a chunked body declares
 * none, and the demo-mode dispatch applies no body cap of its own. Returns
 * null when the body is too large.
 */
async function readBodyCapped(request: Request, maxBytes: number): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function POST(request: Request) {
  // Limit first, so a throttled caller costs no parsing and no evaluation.
  const slot = takePlaygroundSlot(playgroundClientKey(request));
  if (!slot.ok) {
    const retryAfterSeconds = Math.max(1, Math.ceil(slot.retryAfterMs / 1000));
    return json(
      { error: 'rate_limited', retry_after_seconds: retryAfterSeconds },
      429,
      { 'Retry-After': String(retryAfterSeconds) },
    );
  }

  const declaredLength = Number(request.headers.get('content-length') || 0);
  if (declaredLength > MAX_BODY_BYTES) {
    return json({ error: 'body_too_large', max_bytes: MAX_BODY_BYTES }, 413);
  }

  let raw: string | null;
  try {
    raw = await readBodyCapped(request, MAX_BODY_BYTES);
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }
  if (raw === null) {
    return json({ error: 'body_too_large', max_bytes: MAX_BODY_BYTES }, 413);
  }

  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: 'invalid_json' }, 400);
  }

  const given = (body as { command?: unknown } | null)?.command;
  const command = typeof given === 'string' ? given.trim() : '';
  if (!command) {
    return json({ error: 'command_required' }, 400);
  }
  if (command.length > PLAYGROUND_MAX_COMMAND_LENGTH) {
    return json({ error: 'command_too_long', max_length: PLAYGROUND_MAX_COMMAND_LENGTH }, 400);
  }

  try {
    return json(await evaluatePlaygroundCommand(command), 200);
  } catch (err) {
    // Never log the command itself: it is anonymous free text.
    if (!(err instanceof PlaygroundUnavailable)) {
      console.error('[guard-playground] evaluation failed:', (err as Error)?.name || 'Error');
    } else {
      console.warn('[guard-playground] unavailable:', err.message);
    }
    return json({ error: 'unavailable' }, 503);
  }
}
