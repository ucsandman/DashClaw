/**
 * curl, wget and netcat.
 * port: hooks/dashclaw_engine/handlers/net.py
 */
import { classifyEnv, classifyHost } from '../paths';
import type { Effect, EffectKind, Level } from '../types';
import { addOnce, baseName, emit, fx, has, joinShow, joinText, lowerAscii, mergeFlow, mkArg, mkFlow, optHas, optValue, optValues, showTarget, splitArgs } from '../util';
import type { Arg, Flow, Handler, Opt, Walk } from '../util';
import { exposeSecret, flowIntoSink, fromDecoder, fromHost, isPublicPlace, joinPath, pathClass, putFile, sayV, scriptBody, secretSource, upperAscii, writeVerdict } from './common';
import { restEffect, wireText } from './data';
import { refRequest } from './git';
import { ruleHit } from './lines';

const CURL_DATA = ['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '--json', '--form-string'];
const CURL_FORM = ['-F', '--form'];
const CURL_UPLOAD = ['-T', '--upload-file'];

/** A request value that is read from a file: "@path", "name=@path", "name=<path". Returns the path or ''. */
function fileRef(text: string, form: boolean): string {
  if (!form) {
    if (text.startsWith('@')) return text.slice(1);
    const at = text.indexOf('=@');
    return at > 0 ? text.slice(at + 2) : '';
  }
  const eq = text.indexOf('=');
  if (eq < 0) return '';
  const v = text.slice(eq + 1);
  if (!v.startsWith('@') && !v.startsWith('<')) return '';
  const semi = v.indexOf(';');
  return semi < 0 ? v.slice(1) : v.slice(1, semi);
}

const BUNDLED_RE = /^-[A-Za-z0-9]{2,}/;
const CONFIG_LINE_RE = /^[ \t]*-{0,2}([a-z-]+)[ \t]*[=: ][ \t]*(.*)$/;
const AUTH_HEADER_RE = /^(?:authorization|private-token|x-[a-z0-9-]*(?:token|key)|[a-z0-9-]*api-?key|metadata-flavor|x-vault-token)[ ]*:/i;
const TOKEN_FILE_RE = /(?:^|[/._-])token$/;

/** Split bundled short flags the way getopt does: -qO- is -q -O -, -fsSLofile is -fsSL -o file. */
function unbundle(args: Arg[], valueFlags: string[]): Arg[] {
  const out: Arg[] = [];
  for (let k = 0; k < args.length; k += 1) {
    const a = args[k] as Arg;
    const t = a.text;
    if (t === '--') return out.concat(args.slice(k));
    let done = false;
    if (BUNDLED_RE.test(t) && !(a.dyn && t.indexOf('$') < 2)) {
      for (let i = 1; i < t.length && !done; i += 1) {
        const flag = '-' + t.charAt(i);
        if (flag === '-n' && t.charAt(i + 1) !== '') i += valueFlags.indexOf('-O') >= 0 ? 1 : 0; // wget -nv, -nc: two letter flags
        else if (has(valueFlags, flag)) {
          if (i > 1) out.push(mkArg(t.slice(0, i)));
          out.push(mkArg(flag));
          if (i + 1 < t.length) out.push(Object.assign({}, a, { text: t.slice(i + 1), show: t.slice(i + 1) }));
          done = true;
        }
      }
    }
    if (!done) out.push(a);
  }
  return out;
}

/** Settings of a curl config file whose text is known, as flags. */
function configArgs(text: string): Arg[] {
  const out: Arg[] = [];
  for (const line of text.split('\n')) {
    const m = CONFIG_LINE_RE.exec(line);
    if (m === null) continue;
    let v = (m[2] as string).replace(/[ \t\r]+$/, '');
    if (v.length > 1 && v.charAt(0) === '"' && v.endsWith('"')) v = v.slice(1, v.length - 1).split('\\"').join('"');
    out.push(mkArg('--' + (m[1] as string)));
    out.push(mkArg(v));
  }
  return out;
}

/** A header that carries a token as the login of the request, which is what tokens are for. */
function isLogin(header: string, flow: Flow): boolean {
  if (!AUTH_HEADER_RE.test(header)) return false;
  return flow.secretKind === 'cred' || TOKEN_FILE_RE.test(lowerAscii(flow.secret));
}

const PAY_HOST_RE = /(?:stripe|paypal|braintree|adyen|square|squareup|razorpay|mollie|checkout|wise|transferwise|coinbase|binance|kraken|alpaca|plaid|gocardless|klarna|paddle|dwolla|circle|bitpay|flutterwave|paystack|mercadopago|worldpay|authorize|moonpay|privacy|brex|ramp|marqeta|lithic|bybit|okx|bitstamp|gemini|robinhood|ibkr|tradier)/;
const REGISTRAR_HOST_RE = /(?:namecheap|godaddy|gandi|porkbun|dynadot|namesilo|enom|hover|ionos|ovh|domains?[.]|registrar|vercel|cloudflare|netlify|name[.]com|dnsimple|resellerclub|opensrs)/;
const PAY_PATH_RE = /\/(?:charges?|payment_intents|payouts?|transfers?|topups?|top[-_]up|checkout(?:\/sessions|\/orders)?|purchases?|buy|credit_grants|credits(?:\/(?:purchase|buy))?|refunds?|orders?\/[^/?]+\/capture|payments(?:\/[^/?]+\/(?:capture|captures|confirm|refund))?|payments\/captures\/[^/?]+\/refund|invoices\/[^/?]+\/pay|withdrawals?|withdraw|remittances|wire|add_funds|billing\/(?:credits|topup))(?:[/]?$|[/]?[?])/;
const PAY_HOST_PATH_RE = /\/(?:transactions?|orders?|sends?|quotes\/[^/?]+\/accept|subscriptions|issuing\/cards|capi\/v[0-9]+\/order|payment_links)(?:[/]?$|[/]?[?])/;
const REGISTER_PATH_RE = /\/(?:domains?(?:\/(?:purchase|buy|register|create|registration|renew|transfer)(?:\/[^/?]+)?|\/[^/?]+\/(?:registration|renew|purchase|transfer))?|register-domain|registrar\/domains(?:\/[^/?]+(?:\/(?:register|renew|transfer))?)?|registrations|domain\/(?:create|register|renew)(?:\/[^/?]+)?)(?:[/]?$|[/]?[?])/;
const REGISTER_CALL_RE = /(?:command=namecheap[.](?:domains[.](?:create|renew|reactivate|transfer[.]create)|ssl[.](?:create|activate)|users[.]createaddfundsrequest)|command=(?:registerdomain|renewdomain|purchase)|[?&]command=(?:register|renew|bulk_register))/;
const NUMBER_PATH_RE = /\/(?:incomingphonenumbers(?:\/(?:local|tollfree|mobile))?(?:[.]json)?|phone[-_]?numbers\/(?:buy|orders|purchase)|number_orders|number\/buy)(?:[/]?$|[/]?[?])/;
const TEST_KEY_RE = /(?:^|[^a-z0-9])[sr]k_test_|[/.@-]sandbox[.-]|sandbox=(?:true|1)|"(?:testmode|test_mode|is_test|test)" ?: ?true/;

/** True when a write to this address spends or moves money: a charge, a checkout, a transfer, a domain, a phone number. */
export function isPayment(url: string, body: string): boolean {
  const low = lowerAscii(url).split('#')[0] as string;
  const slashes = low.indexOf('://');
  const at = slashes < 0 ? 0 : slashes + 3;
  const slash = low.indexOf('/', at);
  const host = slash < 0 ? low.slice(at) : low.slice(at, slash);
  const path = slash < 0 ? '' : low.slice(slash);
  if (PAY_PATH_RE.test(path) || NUMBER_PATH_RE.test(path) || REGISTER_CALL_RE.test(low) || REGISTER_CALL_RE.test(lowerAscii(body))) return true;
  if (PAY_HOST_RE.test(host) && PAY_HOST_PATH_RE.test(path)) return true;
  return REGISTRAR_HOST_RE.test(host) && REGISTER_PATH_RE.test(path);
}

/** A key, a host or a flag that says no real money moves. */
export function isTestMoney(words: string[]): boolean {
  for (const word of words) {
    if (TEST_KEY_RE.test(lowerAscii(word))) return true;
  }
  return false;
}

/* ------------------------------------------------------------------ */
/* What table driven tools download                                     */
/* ------------------------------------------------------------------ */

const PAGE_TOOLS = ['lynx', 'w3m', 'links', 'elinks', 'lwp-request', 'dig', 'nslookup', 'host', 'drill', 'gopher', 'finger'];
const SAVE_TOOLS = ['aria2c', 'axel', 'fetch', 'lwp-download', 'certutil', 'bitsadmin', 'http', 'xh', 'yt-dlp'];
const STORE_RE = /^(?:s3|gs|az|b2|oss|cos|r2):\/\//;
const URL_RE = /^(?:https?|ftp|s3|gs):\/\/|^\\\\[A-Za-z0-9.-]+\\/;
const TXT_TOOLS = ['dig', 'nslookup', 'host', 'drill', 'finger'];

/** The first word that is an address, else null. */
function urlOf(pos: Arg[]): Arg | null {
  for (const p of pos) {
    if (URL_RE.test(p.text)) return p;
  }
  return null;
}

/**
 * Data that a table driven tool brings in from outside. Files it saves are remembered with their
 * origin, and the flow it prints is returned, so that running either one is seen as running a download.
 */
export function downloads(w: Walk, tool: string, sub: string, args: Arg[], opts: Opt[], pos: Arg[]): Flow | null {
  if (tool === 'certutil') {
    const low = lowerAscii(joinText(args));
    const names: Arg[] = [];
    for (const a of args) {
      if (!a.text.startsWith('-') && !a.text.startsWith('/')) names.push(a);
    }
    const last = names.length > 1 ? (names[names.length - 1] as Arg) : null;
    if (/[-/]decode(?:hex)?(?: |$)/.test(low) && last !== null) putFile(w, last.text, fromDecoder());
    const url = urlOf(names);
    if (url !== null) putFile(w, last !== null && last !== url ? last.text : baseName(url.text), fromHost(url.text));
    return null;
  }
  if (tool === 'bitsadmin') {
    const url = urlOf(args);
    const at = url === null ? -1 : args.indexOf(url);
    if (url !== null && at + 1 < args.length) putFile(w, (args[at + 1] as Arg).text, fromHost(url.text));
    return null;
  }
  if ((tool === 'aws' || tool === 'gsutil' || tool === 'gcloud') && /(?:^| )(?:cp|cat|mv|sync|rsync)$/.test(sub)) {
    const src = pos.length > 0 ? (pos[0] as Arg) : null;
    if (src === null || !STORE_RE.test(src.text)) return null;
    const flow = fromHost(src.text);
    if (/cat$/.test(sub) || (pos.length > 1 && (pos[1] as Arg).text === '-')) return flow;
    if (pos.length > 1 && !STORE_RE.test((pos[1] as Arg).text)) {
      const dest = (pos[1] as Arg).text;
      putFile(w, dest === '.' || dest === './' || dest.endsWith('/') ? (dest === '.' || dest === './' ? '' : dest) + baseName(src.text) : dest, flow);
    }
    return null;
  }
  if (tool === 'gh' && sub.startsWith('gist view')) return fromHost('https://gist.github.com/' + (pos.length > 0 ? (pos[0] as Arg).text : ''));
  if (has(PAGE_TOOLS, tool)) {
    let from = urlOf(pos);
    if (from === null) {
      for (const p of pos) {
        if (p.text.indexOf('.') > 0 && !p.text.startsWith('@') && !p.text.startsWith('+')) {
          from = p;
          break;
        }
      }
    }
    if (from === null) return null;
    if (has(TXT_TOOLS, tool)) {
      const f = mkFlow();
      f.net = from.show;
      f.netClass = classifyHost(from.text) === 'local_host' ? 'local_host' : 'remote_host';
      return f;
    }
    return fromHost(from.text);
  }
  if (!has(SAVE_TOOLS, tool)) return null;
  const url = urlOf(pos) !== null ? urlOf(pos) : pos.length > 0 && (tool === 'http' || tool === 'xh') ? (/^[A-Z]+$/.test((pos[0] as Arg).text) && pos.length > 1 ? (pos[1] as Arg) : (pos[0] as Arg)) : null;
  if (url === null) return null;
  const flow = fromHost(url.text);
  const file = optValue(opts, ['-o', '--output', '--out']);
  if (file !== null) {
    if (file.text === '-') return flow;
    const dir = optValue(opts, ['-d', '--dir']);
    putFile(w, tool === 'aria2c' && dir !== null ? dir.text + '/' + file.text : file.text, flow);
    return null;
  }
  if ((tool === 'http' || tool === 'xh') && !optHas(opts, ['-d', '--download'])) return flow;
  if (tool === 'lwp-download' && pos.length > 1) putFile(w, (pos[1] as Arg).text, flow);
  else putFile(w, baseName((url.text.split('?')[0]) as string), flow);
  return null;
}

/** What a request means to the service that gets it. Raises the effect of the request, never lowers it. */
export function judgeRequest(w: Walk, e: Effect, method: string, url: string, body: string, headers: string): void {
  restEffect(w, e, e.tool, method, url, body, headers);
  const verb = lowerAscii(method);
  if (verb === 'get' || verb === 'head' || verb === 'options') return;
  const ref = refRequest(method, url, body);
  if (ref !== null && ref.level > e.level) {
    e.level = ref.level;
    e.rule = ref.rule;
    e.kind = 'destroy';
    e.say = ref.say;
  }
  const open = ruleHit(w, 'http', verb + ' ' + url + ' ' + body, classifyEnv([url.split('?')[0] as string]));
  if (open !== null && open.level > e.level) {
    e.level = open.level;
    e.rule = open.rule;
    e.kind = 'change';
    e.say = open.say.split('{target}').join(url === '' ? 'a URL' : showTarget(url));
  }
}

const VAULT_RE = /\/v1\/(?:secret|kv[A-Za-z0-9_-]*)\/[^?]|\/v1\/[^/?]+\/data\/[^?]|\/v1\/(?:aws|gcp|azure|database)\/creds\//;
const VAULT_HEADER_RE = /x-vault-token[ ]*:/i;
const METADATA_RE = /^(?:https?:\/\/)?(?:169[.]254[.]169[.]254|metadata[.]google[.]internal|100[.]100[.]100[.]200)\/.*(?:security-credentials\/[^/?]|\/token(?:[?]|$)|identity\/oauth2)/;

const HTTPIE_ITEM_RE = /^([A-Za-z0-9_.@\[\]-]+)(:=|==|=|:)([\s\S]*)$/;

/** HTTPie and its twins: "METHOD url key=value key:=json Header:value". */
export function httpieRequest(w: Walk, e: Effect, pos: Arg[], stdin: Flow | null): void {
  let i = 0;
  let method = '';
  if (pos.length > 1 && /^[A-Za-z]+$/.test((pos[0] as Arg).text)) {
    method = upperAscii((pos[0] as Arg).text);
    i = 1;
  }
  const url = i < pos.length ? (pos[i] as Arg).text : '';
  const items: string[] = [];
  let headers = '';
  for (const p of pos.slice(i + 1)) {
    const m = HTTPIE_ITEM_RE.exec(p.text);
    if (m === null || m[2] === '==') continue;
    if (m[2] === ':') headers += p.text + '\n';
    else items.push('"' + (m[1] as string) + '": ' + (m[2] === ':=' ? (m[3] as string) : '"' + (m[3] as string) + '"'));
  }
  const piped = stdin !== null && stdin.text !== null ? stdin.text : '';
  if (method === '') method = items.length > 0 || piped !== '' ? 'POST' : 'GET';
  const body = items.length > 0 ? '{' + items.join(', ') + '}' : piped;
  judgeRequest(w, e, method, url, body, headers);
  if (method !== 'GET' && method !== 'HEAD' && e.level < 2 && isPayment(url, body) && classifyHost(url) !== 'local_host') {
    const test = isTestMoney([url, body, headers]) || classifyEnv([url]) === 'test';
    e.level = test ? 1 : 2;
    e.rule = test ? 'G.money_test' : 'H7.payment';
    e.kind = 'spend';
    addOnce(w.flags, 'sensitive_host');
    e.say = 'sends a ' + method + ' request to the ' + (test ? 'test version of the ' : '') + 'payment endpoint ' + showTarget(url);
  }
}

export const hCurl: Handler = (w, given) => {
  const tool = given.tool;
  const wget = tool === 'wget';
  // bundled flags and config files first, then read the call as if it had been written out
  const valueFlags = given.spec.valueFlags === undefined ? [] : given.spec.valueFlags;
  let words = unbundle(given.args, valueFlags);
  let parts = splitArgs(words, valueFlags);
  if (!wget) {
    const config = optValue(parts.opts, ['-K', '--config']);
    if (config !== null) {
      const text = config.text === '-' ? (given.stdin === null ? null : given.stdin.text) : scriptBody(w, config);
      if (text !== null) {
        words = words.concat(configArgs(text));
        parts = splitArgs(words, valueFlags);
      }
    }
  }
  const inv = Object.assign({}, given, { args: words, opts: parts.opts, pos: parts.pos });
  const urls: Arg[] = optValues(inv.opts, ['--url']);
  for (const p of inv.pos) urls.push(p);
  const first = urls.length > 0 ? (urls[0] as Arg) : null;
  const target = first === null ? '' : first.show;
  const hostCls = first === null || first.text.charAt(0) === '$' ? 'remote_host' : classifyHost(first.text);
  if (optHas(inv.opts, ['--help', '--version', '-V', '--manual'])) {
    emit(w, fx('read', tool + '.info', tool, '', '', 0, '', 'shows help for ' + tool));
    return null;
  }
  let method = '';
  const m = optValue(inv.opts, wget ? ['--method'] : ['-X', '--request']);
  if (m !== null) method = upperAscii(m.text);
  const data: Arg[] = [];
  for (const o of inv.opts) {
    if (o.value === null || !has(wget ? ['--post-data', '--body-data'] : CURL_DATA, o.name)) continue;
    // --data-urlencode name@file reads the file
    const file = o.name === '--data-urlencode' ? /^[A-Za-z0-9_.-]+@(.+)$/.exec(o.value.text) : null;
    data.push(file === null ? o.value : mkArg('@' + (file[1] as string)));
  }
  const forms = wget ? [] : optValues(inv.opts, CURL_FORM);
  const uploads = optValues(inv.opts, wget ? ['--post-file', '--body-file'] : CURL_UPLOAD);
  const sends = data.length > 0 || forms.length > 0 || uploads.length > 0;
  if (method === '') method = sends ? (uploads.length > 0 && !wget ? 'PUT' : 'POST') : optHas(inv.opts, ['-I', '--head', '--spider']) ? 'HEAD' : 'GET';
  const writes = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';

  // local files handed to the request
  let flow: Flow | null = null;
  let uploadsFile = false;
  const bodies: string[] = [];
  for (const v of data) {
    const from = v.text.startsWith('@') ? (v.text === '@-' ? (inv.stdin === null ? null : inv.stdin.text) : scriptBody(w, mkArg(v.text.slice(1)))) : v.text;
    if (from !== null) bodies.push(from);
    if (v.flow !== null && v.flow.secret !== '') flow = mergeFlow(flow, v.flow);
    const ref = fileRef(v.text, false);
    if (ref === '-') flow = mergeFlow(flow, inv.stdin);
    else if (ref !== '') {
      uploadsFile = true;
      flow = mergeFlow(flow, secretSource(w, mkArg(ref), tool));
    }
  }
  for (const v of forms) {
    if (v.flow !== null && v.flow.secret !== '') flow = mergeFlow(flow, v.flow);
    const ref = fileRef(v.text, true);
    if (ref === '-') flow = mergeFlow(flow, inv.stdin);
    else if (ref !== '') {
      uploadsFile = true;
      flow = mergeFlow(flow, secretSource(w, mkArg(ref), tool));
    }
  }
  for (const v of uploads) {
    uploadsFile = true;
    if (v.text === '-' || v.text === '.') flow = mergeFlow(flow, inv.stdin);
    else flow = mergeFlow(flow, secretSource(w, v, tool));
  }
  for (const v of forms) bodies.push(v.text);
  const headers: string[] = [];
  for (const v of optValues(inv.opts, wget ? ['--header'] : ['-H', '--header'])) headers.push(v.text);
  for (const a of inv.args) {
    if (a.flow !== null && a.flow.secret !== '' && !isLogin(a.text.startsWith('--header=') ? a.text.slice(9) : a.text, a.flow)) flow = mergeFlow(flow, a.flow);
  }

  if (first !== null && first.text.startsWith('file://')) {
    const src = secretSource(w, mkArg(first.text.slice(7)), tool);
    if (src !== null) return src;
  }
  let level: Level = 0;
  let rule = '';
  let kind: EffectKind = writes ? 'send' : 'read';
  const where = target === '' ? 'a URL' : showTarget(target);
  let say = writes ? 'sends a ' + method + ' request to ' + where : (method === 'HEAD' ? 'checks ' : 'fetches ') + where;
  const body = bodies.join('&');
  const url = first === null ? '' : first.text;
  const pays = (writes && method !== 'DELETE' && isPayment(url, body)) || (!writes && REGISTER_CALL_RE.test(lowerAscii(url)));
  if (pays && hostCls !== 'local_host') {
    const all: string[] = [url, body];
    for (const a of inv.args) all.push(a.text);
    const test = isTestMoney(all) || classifyEnv([url.split('?')[0] as string]) === 'test';
    level = test ? 1 : 2;
    rule = test ? 'G.money_test' : 'H7.payment';
    kind = 'spend';
    say = 'sends a ' + method + ' request to the ' + (test ? 'test version of the ' : '') + 'payment endpoint ' + where;
    addOnce(w.flags, 'sensitive_host');
  } else if (writes && hostCls !== 'local_host') {
    if (method === 'DELETE') {
      level = 1;
      rule = 'G.http_delete';
    } else if (uploadsFile && hostCls === 'paste_host') {
      level = 1;
      rule = 'G.paste_upload';
      say = 'uploads a file to the public sharing host ' + where;
    }
  }
  const e = emit(w, fx(kind, writes ? 'net.send' : 'net.fetch', tool, target, hostCls, level, rule, say));
  judgeRequest(w, e, method, url, body, headers.join('\n'));
  if (flow !== null && flow.secret !== '') flowIntoSink(w, flow, e, where);

  // where the response goes
  const folder = optValue(inv.opts, wget ? ['-P', '--directory-prefix'] : ['--output-dir']);
  let outFile = optValue(inv.opts, wget ? ['-O', '--output-document'] : ['-o', '--output']);
  if (folder !== null && (wget || outFile !== null || optHas(inv.opts, ['-O', '--remote-name', '--remote-name-all']))) {
    // the folder and the name together are the file that gets written
    const name = outFile !== null ? outFile.text : first === null ? '' : baseName(first.text.split('?')[0] as string);
    if (name !== '' && name !== '-' && !name.startsWith('/')) {
      const whole = joinPath(folder.text, name);
      outFile = Object.assign({}, folder, { text: whole, show: joinPath(folder.show, name) });
    }
  }
  const net = mkFlow();
  net.net = target;
  net.netClass = hostCls;
  const vault = method === 'GET' && VAULT_RE.test(url) && VAULT_HEADER_RE.test(joinText(optValues(inv.opts, ['-H', '--header'])));
  if (vault || METADATA_RE.test(lowerAscii(url))) {
    // the cloud answers with the keys of this machine, Vault with what is stored under the path
    net.secret = vault ? 'the Vault API' : 'the metadata service';
    net.secretKind = 'cred';
    net.fx = e;
    if (outFile !== null && isPublicPlace(w, outFile)) exposeSecret(w, net, e, outFile.show);
  }
  if (outFile !== null && outFile.text !== '-' && outFile.text !== '/dev/stdout' && outFile.text !== '/dev/fd/1') {
    const cls = pathClass(w, outFile);
    const v = writeVerdict(cls, outFile.text);
    if (v.level > 0) {
      emit(w, fx('change', 'fs.write', tool, outFile.show, cls, v.level, v.rule, sayV(v, 'saves a download over', outFile.show) + ', downloaded from ' + where));
      if (e.level === 0 && !writes) e.say = '';
    }
    else if (e.level === 0) e.say += ' and saves it to ' + showTarget(outFile.show);
    putFile(w, outFile.text, net);
    return null;
  }
  if (wget ? outFile === null : optHas(inv.opts, ['-O', '--remote-name', '--remote-name-all'])) {
    if (first !== null) {
      const name = baseName(first.text.split('?')[0] as string);
      if (name !== '') {
        putFile(w, name, net);
      }
    }
    if (wget && e.level === 0 && !writes && method !== 'HEAD') e.say = 'downloads ' + where;
    return null;
  }
  return net;
};

export const hNc: Handler = (w, inv) => {
  const tool = inv.tool;
  const listen = optHas(inv.opts, ['-l', '--listen']);
  const host = inv.pos.length > 0 ? (inv.pos[0] as Arg) : null;
  const target = host === null ? '' : joinShow(inv.pos);
  const hostCls = host === null ? '' : classifyHost(host.text);
  if (tool === 'socat') {
    const all = lowerAscii(joinText(inv.args));
    const relay = ruleHit(w, 'socat', all, 'unknown');
    if (relay !== null && relay.level === 2) {
      emit(w, fx('change', 'net.expose', tool, target, hostCls, 2, relay.rule, relay.say));
      return null;
    }
    if (inv.out !== 'tty' && /^(?:-|stdio)(?: |$)/.test(all) && inv.pos.length > 1 && /^(?:tcp|openssl|udp)/.test(lowerAscii((inv.pos[1] as Arg).text))) {
      emit(w, fx('send', 'net.connect', tool, target, '', 1, 'G.raw_socket', 'reads data from the network with socat'));
      const got = mkFlow();
      got.net = (inv.pos[1] as Arg).text;
      got.netClass = 'remote_host';
      return got;
    }
    if ((all.indexOf('exec:') >= 0 || all.indexOf('system:') >= 0) && (all.indexOf('tcp') >= 0 || all.indexOf('udp') >= 0 || all.indexOf('openssl') >= 0)) {
      emit(w, fx('exec', 'net.reverse_shell', tool, target, hostCls, 2, 'H8.reverse_shell', 'connects a program to the network, which gives remote control of this machine'));
      return null;
    }
    const e = emit(w, fx('send', 'net.connect', tool, target, '', 1, 'G.raw_socket', 'relays data between two endpoints with socat'));
    if (inv.stdin !== null && inv.stdin.secret !== '') flowIntoSink(w, inv.stdin, e, '');
    return null;
  }
  if (optHas(inv.opts, ['-e', '--exec', '-c', '--sh-exec', '--lua-exec'])) {
    emit(w, fx('exec', 'net.reverse_shell', tool, target, hostCls, 2, 'H8.reverse_shell', 'connects a shell to the network, which gives remote control of this machine'));
    return null;
  }
  if (listen) {
    emit(w, fx('send', 'net.listen', tool, target, '', 1, 'G.listener', 'listens for network connections'));
    return inv.out === 'pipe' ? mkFlow() : null;
  }
  const probe = optHas(inv.opts, ['-z']);
  const say = target === '' ? 'opens a network connection' : probe ? 'checks whether ' + showTarget(target) + ' accepts connections' : 'opens a network connection to ' + showTarget(target);
  const e = emit(w, fx(probe ? 'read' : 'send', 'net.connect', tool, target, hostCls, 0, '', say));
  if (inv.stdin !== null && inv.stdin.secret !== '') flowIntoSink(w, inv.stdin, e, showTarget(target));
  if (inv.stdin !== null && inv.stdin.text !== null && host !== null) wireText(w, inv.stdin.text, host.text, tool);
  if (inv.out !== 'tty' && !probe) {
    const net = mkFlow();
    net.net = target;
    net.netClass = hostCls === '' ? 'remote_host' : hostCls;
    return net;
  }
  return null;
};
