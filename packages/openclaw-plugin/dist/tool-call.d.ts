/**
 * The copy of a tool call that the DashClaw server reads: secrets masked, and
 * cut to the server's limits (validateToolCallField in app/lib/validate.js).
 * A rejected request blocks the call, so the copy always fits.
 *
 * Same rules as wire_call() in hooks/dashclaw_agent_intel/effect_report.py.
 */
export interface ToolCallCopy {
    tool: string;
    input: Record<string, unknown>;
    cwd?: string;
    home?: string;
    branch?: string;
}
export declare function maskSecrets(text: string): string;
/** The parameters with every secret masked, as plain JSON data. */
export declare function maskParams(params: Record<string, unknown> | undefined): Record<string, unknown>;
/**
 * Build the `tool_call` field from already masked parameters. `wasClipped`
 * tells the server that it did not see the whole call.
 */
export declare function buildToolCall(tool: string, params: Record<string, unknown>, where?: {
    cwd?: string;
    home?: string;
    branch?: string;
}): {
    toolCall: ToolCallCopy;
    wasClipped: boolean;
};
/**
 * HMAC-SHA256 of the unmasked call, keyed with the API key.
 *
 * The server sees secrets masked, so two different calls can look the same to
 * it. This value lets it release an approval only for the call that was
 * approved. It is sent as the top-level `call_fingerprint` and must never be
 * put into stored fields or logged. Undefined when it cannot be computed.
 */
export declare function callFingerprint(tool: string, params: Record<string, unknown> | undefined, apiKey: string): string | undefined;
