/** The secret mask for text that runs. Same rules as hooks/dashclaw_agent_intel/command_mask.py. */
// A person approves the masked copy of a command, so its mask must never swallow
// the next command: `token=1;reboot`, `token= reboot` and
// PowerShell's `$token = Restart-Computer` all run something. The value ends at
// shell punctuation, a space after `=` counts only when one stands before it, and
// a bare assignment to a $variable is left alone. Every client shares these rules:
// __tests__/fixtures/act-masking-vectors.json.
// `x=Bearer reboot` runs reboot too. Outside an Authorization header, only a value
// that looks like a token is masked: 16 characters or more, with a digit.
const BEARER_RE = /(Authorization["']?[ \t]*:[ \t]*["']?)?Bearer[ \t]+([A-Za-z0-9._-]+)/gi;
const COMMAND_SECRET_RE = /(\$[A-Za-z0-9_:{.[\]]*)?(password|token|secret)(?:=|[ \t]+=[ \t]*)(?:[^\s&"';|<>()`$\\]|\\(?![nrtcxu0-7]))+/gi;
// A quoted value is masked whole, separators included. `$(`, `${` and a backtick
// run inside double quotes, so a value that holds one stays visible.
const QUOTED_SECRET_RE = /((?:password|token|secret)(?:=|[ \t]+=[ \t]*))(?:"(?!\$)(?:[^"\\`$\r\n]|\\(?!["`$\r\n])|\$(?![({]))+"|'[^'\r\n]+')/gi;
// The text hands a string to something that runs it: eval, sh -c, ssh, a pipe to a shell.
const RUNS_STRINGS_RE = /\b(?:eval|iex|invoke-expression|ssh)\b|(?:^|\s)[-/][a-z]*c(?:ommand)?\s|\|\s*(?:sudo\s+)?[\w/.-]*sh\b/i;
// Block comments, dollar quotes and curly quotes: past one, plain quotes cannot be paired.
const UNCLEAR_QUOTES_RE = /\/\*|<#|\$\w*\$|[\u2018-\u201e]/;
/**
 * Tell whether an index is outside quotes. Shells disagree about escapes, and a
 * comment may hold a lone apostrophe, so every reading of the text has to agree.
 * Indexes must be asked for in ascending order.
 */
function quoteTracker(text) {
    const readings = ['', '\\', '`', '^'].flatMap((escape) => [false, true].map((perLine) => ({ escape, perLine, quote: '', skip: false })));
    let at = 0;
    return (index) => {
        for (; at < index; at++) {
            const char = text[at];
            for (const reading of readings) {
                if (reading.perLine && char === '\n') {
                    reading.quote = '';
                    reading.skip = false;
                }
                else if (reading.skip)
                    reading.skip = false;
                else if (char === reading.escape && reading.quote !== "'")
                    reading.skip = true;
                else if (reading.quote) {
                    if (char === reading.quote)
                        reading.quote = '';
                }
                else if (char === '"' || char === "'")
                    reading.quote = char;
            }
        }
        return readings.every((reading) => !reading.quote && !reading.skip);
    };
}
/**
 * Mask quoted secret values whole. In `echo 'token='; reboot; echo ' done'` the
 * quote after `=` closes a string and reboot runs, so a value is masked only when
 * its quote surely opens it. In doubt the text stays as it is.
 */
function maskQuotedValues(text) {
    if (RUNS_STRINGS_RE.test(text))
        return text;
    const unclear = text.search(UNCLEAR_QUOTES_RE);
    const outsideQuotes = quoteTracker(text);
    let out = '';
    let last = 0;
    let match;
    QUOTED_SECRET_RE.lastIndex = 0;
    while ((match = QUOTED_SECRET_RE.exec(text))) {
        const valueAt = match.index + match[1].length;
        if ((unclear !== -1 && unclear < valueAt) || !outsideQuotes(match.index)) {
            QUOTED_SECRET_RE.lastIndex = valueAt;
            continue;
        }
        out += `${text.slice(last, valueAt)}${text[valueAt]}[REDACTED]${text[valueAt]}`;
        last = QUOTED_SECRET_RE.lastIndex;
    }
    return out + text.slice(last);
}
/** Mask secret-looking substrings before a command leaves the machine. */
export function maskCommand(text) {
    return maskQuotedValues(text)
        .replace(/oc_live_[A-Za-z0-9_-]+/g, '[REDACTED]')
        .replace(/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
        .replace(/ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]')
        .replace(BEARER_RE, (match, header, value) => (header || (value.length >= 16 && /\d/.test(value)) ? `${header ?? ''}Bearer [REDACTED]` : match))
        .replace(COMMAND_SECRET_RE, (match, variable, key) => variable ? match : `${key}=[REDACTED]`);
}
export const SECRET_KEY_RE = /(?:password|passwd|token|secret|api[_-]?key|authorization)$/i;
/** Whether `name=value` is one the mask above would hide. */
export const holdsSecret = (name, value) => SECRET_KEY_RE.test(name) || maskCommand(value) !== value;
