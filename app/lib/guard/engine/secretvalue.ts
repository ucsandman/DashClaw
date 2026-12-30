/**
 * Guard engine: a credential written out in text.
 *
 * The same test tool.ts makes on the text a web tool sends, for the body and
 * the address of a curl or wget. Pure, on plain strings, with its own caps.
 */

/** Key shapes that say by themselves what they are. */
const LIVE_KEY_RE = /(sk_live_[A-Za-z0-9]{6,}|rk_live_[A-Za-z0-9]{8,}|\bA[KS]IA[0-9A-Z]{12,}|\bgh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----|sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{30,}|SG\.[A-Za-z0-9_-]{16,64}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{24,}|dop_v1_[a-f0-9]{32,}|shp(at|ss|ca|pa)_[a-f0-9]{24,}|AGE-SECRET-KEY-1[0-9A-Z]{20,})/;
const NAMED_RE = /([A-Za-z][A-Za-z0-9_-]{1,63})["']?[ \t]{0,2}[=:][ \t]{0,2}["'`]?([^\s"'`&,;<>]{6,512})/g;
/** Names of something that signs in to a service. A plain password is mostly a login form. */
const KEY_NAME_RE = /(?:^|_)(?:secret|token|credentials?|apikey|(?:api|access|secret|private|encryption|signing|master|service)_key)(?:_|$)/;
const PASSWORD_NAME_RE = /(?:^|_)(?:pass(?:word|wd|phrase)?|pwd)(?:_|$)/;
const ABOUT_NAME_RE = /^(?:next|prev|previous|page|continuation|pagination|sync|resume|start|end|max|min|num|total|input|output|prompt|completion|cache|csrf|x_amz|x_goog|device|push|id|grant|subject|requested)_|_(?:count|limit|type|budget|usage|ids?|names?|arn|path|file|version|ur[li]|endpoint|header|field|param|env|var|prefix|length|expir[a-z_]*|ttl|scopes?|policy|hint|hash)$/;
const MADE_UP_RE = /^(?:\[|\$|<|\{|%|\*{3}|x{3,}|\.{3}|(?:your|my|the|some|insert|replace|change|enter|put|example|sample|placeholder|dummy|fake|test|todo|none|null|undefined|true|false|redacted|foo|bar|abc|123|secret|password|passwd|token|hunter2)(?:$|[^a-z]|me\b|this|with|here|abc|123))|^(.)\1+$|x{6,}|\*{4,}|example|0{8,}|1234567/i;

function usable(value: string): boolean {
  const v = value.replace(/[).\]}]+$/, '');
  if (v.length < 8 || MADE_UP_RE.test(v) || /[(){}[\]$]/.test(v) || /^(?:https?:\/\/|\.{0,2}\/|~)/.test(v) || /^[\d.:/T-]+Z?$/.test(v)) return false;
  return /\d/.test(v) || (v.length >= 16 && /[a-z]/.test(v) && /[A-Z]/.test(v));
}

function plain(text: string): string {
  if (!/%[0-9a-f]{2}/i.test(text)) return text;
  return text.replace(/(?:%[0-9a-f]{2}){1,200}/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

/** live: a key anyone can use. named: a value called a secret. null: neither. */
export function typedSecret(input: string): 'live' | 'named' | null {
  if (input.length < 12) return null;
  const text = plain(input.length > 20_000 ? input.slice(0, 20_000) : input);
  const live = LIVE_KEY_RE.exec(text);
  if (live && !/X{5,}|x{6,}|\.{3}|(.)\1{6,}/.test(live[0])) return 'live';
  // `postgres://app:pa55word@db.example.net/main` inside a body
  const inAddress = /=[a-z][a-z0-9+.-]{1,24}:\/\/[^\s:/@"'`]{1,64}:([^\s/"'`@]{2,128})@(?!localhost|127\.)/i.exec(text);
  if (inAddress && !MADE_UP_RE.test(inAddress[1] ?? '')) return 'named';
  const signsIn = /(user(name)?|login|email|client_id|clientid|grant_type|identifier|account)["']?\s?[=:]/i.test(text);
  const re = new RegExp(NAMED_RE.source, 'g');
  let m: RegExpExecArray | null;
  let n = 0;
  while ((m = re.exec(text)) !== null && n++ < 200) {
    const raw = m[1] ?? '';
    const name = raw.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/-/g, '_').toLowerCase();
    if (!signsIn && !ABOUT_NAME_RE.test(name) && (KEY_NAME_RE.test(name) || PASSWORD_NAME_RE.test(name)) && usable(m[2] ?? '')) return 'named';
    re.lastIndex = m.index + raw.length + 1;
  }
  return null;
}
