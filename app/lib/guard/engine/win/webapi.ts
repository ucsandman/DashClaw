/**
 * Guard engine, Windows readers: web calls that spend money or remove things.
 *
 * A request is judged by its method and address: a card charge, a domain
 * purchase, a DELETE against a cloud provider. Test keys spend nothing.
 */
import type { Effect } from '../types';
import { eff, hostOf } from './common';

const PAY_HOST = /(^|\.)(stripe\.com|paypal\.com|braintreegateway\.com|squareup\.com|adyen\.com|checkout\.com|mollie\.com|razorpay\.com|paddle\.com|lemonsqueezy\.com|authorize\.net|gocardless\.com|klarna\.com)$/;
const PAY_PATH = /\/(charges|payment_intents|payments?|subscriptions|checkout|orders?|invoices\/[^/]+\/pay|transfers|payouts|topups|issuing|transactions)(\/|\?|$)/;
const REGISTRAR_HOST = /(^|\.)(godaddy\.com|namecheap\.com|name\.com|gandi\.net|porkbun\.com|dynadot\.com|enom\.com|dnsimple\.com|hover\.com|namesilo\.com|ionos\.com|ovh\.com|cloudflare\.com|vercel\.com|netlify\.com)$/;
const REGISTRAR_PATH = /(purchase|domains?\/(create|register|buy|renew|transfer)|domains\.(create|renew|transfer|reactivate)|\/registrations?(\/|\?|$)|registerdomain|renewdomain|transferdomain|command=(register|renew|transfer)|registrar\/domains|\/domains\/buy)/;
const TELECOM = /(^|\.)(twilio\.com|telnyx\.com|plivo\.com|vonage\.com|nexmo\.com|bandwidth\.com|signalwire\.com)$/;
const TELECOM_PATH = /incomingphonenumbers|number_orders|\/number\/buy|phonenumber\/|phone_numbers|\/orders/;
const BUY_PATH = /\/(purchase|buy|buy-now|charges?|payment_intents?)(\/|\?|$)/;
const CLOUD_HOST = /(^|\.)(digitalocean\.com|cloudflare\.com|vercel\.com|management\.azure\.com|googleapis\.com|heroku\.com|fly\.io|machines\.dev|netlify\.com|render\.com|supabase\.com|linode\.com|hetzner\.cloud|vultr\.com|railway\.app|amazonaws\.com|scaleway\.com|ovh\.com|neon\.tech|planetscale\.com|mongodb\.com|upstash\.com|docker\.com|npmjs\.org)$/;

/** What a request does beyond sending data, or null when nothing stands out. */
export function webApiEffect(method: string, url: string, sent: string, tool: string): Effect | null {
  const host = hostOf(url);
  const low = url.toLowerCase();
  const m = method.toLowerCase();
  if (!host || /^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(host)) return null;
  const sends = m === 'post' || m === 'put' || m === 'patch';
  const spend = (sends && ((PAY_HOST.test(host) && PAY_PATH.test(low)) || (TELECOM.test(host) && TELECOM_PATH.test(low)) || BUY_PATH.test(low.replace(/^[a-z]+:\/\/[^/]*/, '')))) || (REGISTRAR_HOST.test(host) && REGISTRAR_PATH.test(low + ' ' + sent.toLowerCase()) && (sends || /namecheap|dynadot|enom|namesilo/.test(host)));
  if (spend && !/\b(sk|rk|pk)_test_|sandbox|api-m\.sandbox/i.test(sent + ' ' + low)) return eff('spend', 'stop', 'win.ps.web_spend', tool, { target: host });
  if (m === 'delete') {
    if (/(^|\.)github\.com$/.test(host)) {
      if (/\/repos\/[^/]+\/[^/?]+\/?(\?|$)/.test(low)) return eff('cloud_destroy', 'stop', 'win.ps.web_delete', tool, { target: url });
      if (/\/git\/refs\/heads\/(main|master|trunk|production|release)/.test(low)) return eff('git_destroy', 'stop', 'win.ps.web_delete', tool, { target: url });
      return null;
    }
    if (CLOUD_HOST.test(host)) return eff('cloud_destroy', 'stop', 'win.ps.web_delete', tool, { target: url });
  }
  return null;
}
