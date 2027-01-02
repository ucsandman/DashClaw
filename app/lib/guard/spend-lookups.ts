/**
 * Tells a request that only looks something up, or starts a checkout on a local
 * test site, from one that can move money. evidence.ts asks here before it
 * grades a purchase address as `spend`.
 *
 * The rule is narrow on purpose: only a shape that is known to be harmless is
 * let through, and everything this file cannot read for certain stays a spend.
 * hooks/dashclaw_agent_intel/bash_classifier.py makes the same call on the
 * client; __tests__/fixtures/spend-lookups.json holds both to the same cases.
 */

// curl options that take no value and never change a GET into a write.
const CURL_FLAGS = 'sSfLGiIkvNg';
const CURL_LONG_FLAGS = new Set(['silent', 'show-error', 'fail', 'location', 'get', 'include', 'head', 'insecure', 'verbose', 'no-buffer', 'globoff', 'compressed', 'no-progress-meter']);
// curl options with a value. `X`, `d` and `H` are checked further.
const CURL_VALUE_OPTIONS: Record<string, string> = {
  H: 'header', u: 'user', m: 'max-time', o: 'output', w: 'write-out', A: 'user-agent', X: 'request', d: 'data',
};
const CURL_LONG_VALUE_OPTIONS = new Set([...Object.values(CURL_VALUE_OPTIONS), 'data-raw', 'data-urlencode', 'connect-timeout', 'retry']);

const SILENCED_OUTPUT_RE = /(?:[12]?>[ \t]*\/dev\/null|2>&1)(?=\s|$)/y;
const SPACE_RE = /\s+/y;
const BARE_CHAR_RE = /[\w\-./:=,%+@[\]?]/;
const NAME_START_RE = /[A-Za-z_]/;
const NAME_RE = /^[A-Za-z_]\w*$/;

/**
 * Reads the shell word at `start`, made only of parts whose meaning is certain:
 * single quotes, double quotes with plain variables, and bare text without shell
 * characters. `end` is where it stops, which is `start` when none begins there.
 * Null when a part could mean more than it says.
 */
function readWord(text: string, start: number): { value: string; end: number } | null {
  let value = '';
  let at = start;
  while (at < text.length) {
    const char = text.charAt(at);
    if (char === "'") {
      const close = text.indexOf("'", at + 1);
      if (close < 0) return null;
      value += text.slice(at + 1, close);
      at = close + 1;
    } else if (char === '"') {
      at++;
      while (text.charAt(at) !== '"') {
        const inner = text.charAt(at);
        const next = text.charAt(at + 1);
        if (inner === '' || inner === '`') return null;
        if (inner === '\\') {
          if (next === '' || !'"\\$`'.includes(next)) return null;
          value += next;
          at += 2;
        } else if (inner === '$' && next === '{') {
          const close = text.indexOf('}', at);
          if (close < 0 || !NAME_RE.test(text.slice(at + 2, close))) return null;
          value += text.slice(at, close + 1);
          at = close + 1;
        } else {
          if (inner === '$' && !NAME_START_RE.test(next)) return null;
          value += inner;
          at++;
        }
      }
      at++;
    } else if (BARE_CHAR_RE.test(char)) {
      value += char;
      at++;
    } else break;
  }
  return { value, end: at };
}

function certainWords(text: string): string[] | null {
  const words: string[] = [];
  let at = 0;
  const skip = (re: RegExp): boolean => {
    re.lastIndex = at;
    if (!re.test(text)) return false;
    at = re.lastIndex;
    return true;
  };
  while (at < text.length) {
    if (!skip(SILENCED_OUTPUT_RE)) {
      const word = readWord(text, at);
      if (!word || word.end === at) return null;
      words.push(word.value);
      at = word.end;
    }
    if (at < text.length && !skip(SPACE_RE)) return null;
  }
  return words;
}

// Written out in full, so an address either is one of these or is not.
const STRIPE_API_RE = /^https:\/\/api\.stripe\.com\//i;
const STRIPE_DOCS_RE = /^https?:\/\/docs\.stripe\.com(?:\/[\w.\/#?=&%+-]*)?$/i;
const CHECKOUT_PAGE_RE = /^https?:\/\/[a-z0-9.-]+(?::\d+)?\/(?:[\w-]+\/)*checkout\/?$/i;
const LOCAL_CHECKOUT_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\/(?:[\w-]+\/)*checkout\/?$/i;
const CURL_REDEFINED_RE = /\bcurl\s*\(\s*\)|\bfunction\s+curl\b|\balias\s/i;

/**
 * True when `segment` is one curl command that is certain to send a GET and the
 * address is either Stripe's own API, where a GET never charges, or a checkout
 * page asked for with no account, no data and no query attached.
 */
export function isPurchaseLookup(segment: string, whole: string = segment): boolean {
  if (CURL_REDEFINED_RE.test(whole)) return false;
  const words = certainWords(segment.trim());
  if (!words || words[0] !== 'curl') return false;
  const urls: string[] = [];
  let asGet = false;
  let hasData = false;
  let hasAccount = false;
  const accept = (name: string, value: string | undefined): boolean => {
    if (value === undefined) return false;
    if (name === 'request') return value === 'GET' || value === 'HEAD';
    if (name.startsWith('data')) hasData = true;
    if (name === 'user') hasAccount = true;
    if (name === 'header') {
      hasAccount = true;
      return /^[\w-]+:/.test(value) && !/method/i.test(value.slice(0, value.indexOf(':'))) && !/[\r\n]/.test(value);
    }
    return true;
  };
  for (let i = 1; i < words.length; i++) {
    const word = words[i] as string;
    if (word.startsWith('--')) {
      const name = word.slice(2);
      if (name === 'get') asGet = true;
      if (CURL_LONG_FLAGS.has(name)) continue;
      if (!CURL_LONG_VALUE_OPTIONS.has(name) || !accept(name, words[++i])) return false;
    } else if (word.startsWith('-')) {
      if (word.length === 1) return false;
      for (let k = 1; k < word.length; k++) {
        const letter = word[k] as string;
        if (letter === 'G') asGet = true;
        if (CURL_FLAGS.includes(letter)) continue;
        const name = CURL_VALUE_OPTIONS[letter];
        if (!name || !accept(name, word.slice(k + 1) || words[++i])) return false;
        break;
      }
    } else urls.push(word);
  }
  if (urls.length !== 1 || (hasData && !asGet)) return false;
  const address = urls[0] as string;
  if (STRIPE_API_RE.test(address)) return true;
  return !hasData && !hasAccount && CHECKOUT_PAGE_RE.test(address);
}

// Stripe's published test card. It is declined wherever payments are real.
const TEST_CARD = '4242424242424242';
const CARD_FIELD_RE = /card[-_ [\]'"]{0,3}(?:number|num)\b|\bcv[cv]\b/i;
const CARD_DIGITS_RE = /(?<!\d)\d(?:[ -]?\d){14,18}(?!\d)/g;
// Live keys and sessions, and the ways to send a local address somewhere else.
const NOT_A_LOCAL_TEST_RE = /_live_|live_?mode|--(?:resolve|connect-to|config|proxy|preproxy|socks|unix-socket|abstract-unix)|(?:https?|all)_proxy|curlrc/i;
const PROXY_OPTION_RE = /(?:^|\s)-[a-zA-Z]*[xK]/;

/**
 * True when nothing in `whole` says that a checkout on this machine could take
 * real money: no live key, no card but the test card, and no proxy.
 */
function looksLikeLocalTest(whole: string): boolean {
  if (NOT_A_LOCAL_TEST_RE.test(whole) || PROXY_OPTION_RE.test(whole) || CURL_REDEFINED_RE.test(whole)) return false;
  const cards = (whole.match(CARD_DIGITS_RE) ?? []).map((digits) => digits.replace(/[ -]/g, ''));
  if (cards.some((digits) => digits !== TEST_CARD)) return false;
  return cards.length > 0 || !CARD_FIELD_RE.test(whole);
}

/**
 * True when a purchase-shaped address is a page of Stripe's documentation, or
 * `/checkout` on this machine in a command or script that is a local test.
 */
export function isHarmlessPurchaseAddress(address: string, whole: string): boolean {
  return STRIPE_DOCS_RE.test(address) || (LOCAL_CHECKOUT_RE.test(address) && looksLikeLocalTest(whole));
}
