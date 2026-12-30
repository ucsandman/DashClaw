// What a sentence says about the thing it names. Few README files write
// "production". They write who is on the other end ("the one customers talk
// to", "what visitors get") or how careless you may be with it ("break it as
// you like", "for trying releases"). This turns such a sentence into a side of
// the line, or into nothing when it says neither or both.

import { tierOfLabel, type Tier } from './labels';

// The people a system exists for, whatever the business.
const PEOPLE = '(?:(?:paying|real|actual|existing|external|end|all)\\s+)?(?:customers?|clients|guests?|patients?|nurses|doctors|clinicians|carers|students|pupils|teachers|learners|members|subscribers|policy-?holders?|account\\s?holders?|residents|citizens|voters|taxpayers|donors|volunteers|shoppers|buyers|sellers|merchants|vendors|suppliers|partners|passengers|riders|drivers|couriers|pilots|farmers|growers|players|fans|visitors|readers|viewers|listeners|travell?ers|hikers|tenants|landlords|owners|cashiers|branches|offices|warehouses|shops|stores|schools|clinics|restaurants|kitchens|hotels|libraries|users|people|everyone|everybody|the public|audience|spectators)';

/** Outright: the sentence uses a word for it. */
const SAYS_PROD: RegExp[] = [
  /\b(?:production|prod|live|customer-?facing|public-?facing)\b/i,
  /\bin use by\b|\b(?:goes|going|went) live\b/i,
  new RegExp(`\\b(?:real|actual|paying)\\s+(?:${PEOPLE}|money|orders?|data|traffic|thing|one|site|app|system|cluster|database|server|servers|service|project|account|store|bookings?|payments?)\\b`, 'i'),
  /\b(?:the|our)\s+real\s+\w+/i,
  /\breal\s+(?!time|names?\b|tests?\b|quick)[a-z]+s\b/i,
  /\bon[- ]call\b|\bpag(?:er|es)\b|\bday and night\b|\baround the clock\b|\b24\/7\b/i,
  /\b(?:in|to|from)\s+(?:the\s+)?(?:app|play|both)\s+stores?\b|\bapp in the stores?\b/i,
  /\b(?:hands off|(?:do not|don't|never) touch|nobody touches|downtime|outages?|wakes?\b[^.]{0,20}\bup|has to get up|phone rings|sla\b)/i,
  /\bno undo\b|\bcannot be undone\b|\bonly copy\b|\bthere is (?:only )?one\b|\bbe (?:very )?careful\b/i,
];
/** By who is on the other end. Weaker: customers also turn up in sentences about test data. */
const SAYS_PEOPLE: RegExp[] = [
  new RegExp(`\\b${PEOPLE}\\b`, 'i'),
  /\beveryone else\b/i,
  // `the books of 300 bookkeepers`, `the 212 tram stops`: a number of somebody or something out there.
  /\b(?!0)(?:\d{2,3}|\d{1,3}(?:[,.]\d{3})+|\d{4,})\s?k?\s+(?:[a-z]+\s+)?(?!(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?|times?|lines?|rows?|files?|tests?|bytes?|workers?|containers?|servers?|clusters?|headers?|characters?|parameters?|errors?|directories|repositories|queries|entries|retries|replicas?|instances?|nodes?|cores?|requests?|connections?|items?|records?|messages?|events?|versions?|commits?|ports?|threads?|steps?|pages?|columns?|tables?|keys?|tokens?|issues?|warnings?|percent|status|ms|gb|mb|kb)\b)[a-z]+(?:ers|ors|ists|ants|ents|ees|ies|men|women|people|clubs|shops|stores|stops|stations|sites|schools|offices|branches|companies|teams|homes|farms|depots|hotels|rooms|places|boats|trucks|machines)\b/i,
  // `Accounting uses this`, `the one Sales works in`, `the shop depends on it`
  /\b(?!(?:we|you|i|it|they|this|that|which|who|script|scripts|ci|job|tests?|code|cli|command|tool|app|build|your|the|an|our|my|their|each|every|and|or|to|not|if|can|will|then|with)\b)[a-z][a-z-]+\s+(?:(?:always|still|all|only|actually)\s+)?(?:works? (?:in|on|with|from)|rel(?:ies|y) on|depends? on|talks? to|orders? from|borrows? from|buys? from|connects? to|logs? in to|calls?|hits|quer(?:y|ies)|reads? from|fetch(?:es)? from|closes the month|looks? at)\b/i,
  /\b(?!(?:we|you|i|it|they|this|that|which|who|script|scripts|ci|job|tests?|code|cli|command|tool|app|build|and|or)\b)[a-z][a-z-]+\s+uses?\s+(?:this|it|that|the)\b/i,
  // `the 400 stations that airports read`, `All eleven depots scan against it`
  /\b(?:that|which|where|what)\s+(?:the\s+|our\s+|all\s+)?(?!(?:tests?|scripts?|jobs?|developers?|engineers?|always|is|was|has|does|this)\b)[a-z][a-z-]*s\s+(?:read|use|see|scan|book|buy|order|work|run on|depend on|rely on|log in|look at|get|open|call|need)\b/i,
  /\b(?!(?:tests?|scripts?|jobs?|developers?|this|us|always|is|was|has|does|runs)\b)[a-z][a-z-]*s\s+(?:read|scan|book|buy|order|work|run|depend|rely|sell|pay|print|report|write|post|connect|are)\s+(?:against|on|in|with|from|to|through)\s+(?:it|this|them|there)\b/i,
  // `the version the sorting lines use`, `the one our drivers see`
  /\bthe\s+(?:one|ones|version|copy|\w+)\s+(?:that\s+|which\s+)?(?:the|our|all|every)\s+(?!(?:tests?|scripts?|ci|developers?|team|jobs?|build|app|code|cli|local)\b)[a-z][\w -]{2,30}?\s+(?:uses?|runs? on|sees?|gets?|reads?|works? in|opens?|relies on|rely on)\b/i,
];
const SAYS_NOT: RegExp[] = [
  /\b(?:staging|sandbox(?:es)?|preview|preprod|pre-?release|uat|qa|canary)\b/i,
  /\b(?:local(?:ly|host)?|laptops?|vagrant|emulators?|docker compose|your (?:own|machine|checkout|laptop|computer|copy)|this machine|in your(?! (?:\w+ )?(?:calls?|requests?|repl(?:y|ies)|responses?|messages?|code|commits?|pull|pr|prompts?|configs?|configuration|env|environment|terminal|shell|editor|agents?|scripts?|apps?|project)\b))\b/i,
  /\b(?:dev|devel|develop|development|developers?|test|tests|testing|tested|testers?|test ?bed|e2e)\b|\b(?:for|by|in|only) ci\b|\bci (?:only|databases?|projects?|accounts?|environments?|clusters?|uses|runs against)\b/i,
  /\b(?:lab|bench|classroom|rehears(?:e|al|als|ing)|dry[- ]runs?|training|trainees|practice|demo|demos|playground|scratch|staff only|internal only)\b/i,
  /\b(?:disposable|throwaway|thrown away|throw away|temporary|fake|dummy|mock(?:ed)?|made[- ]up|masked|seeded|synthetic|bots only|load tests?)\b/i,
  /\b(?:play|click|mess|poke|fool|muck)\s+(?:around|with|about)\b|\bexperiment\w*\b|\b(?:for\s+)?(?:trying|try)\s+(?:things|stuff|releases?|out|it|a|new|changes)?\b/i,
  /\bbreaks?\s+(?:it|them|things)\b|\bbreak\b[^.]{0,20}\bas you like\b/i,
  /\bexpires?\s+(?:after|in|by)\b/i,
  /\b(?:in|at|on|under)\s+(?:my|our|the|a|somebody's|someone's)\s+(?:own\s+)?(?:office|desk|basement|garage|shelf|drawer|cupboard|closet|workshop|bench)\b|\bblinking leds?\b/i,
  /\b(?:show|try|review|approve|demo|inspect|check|preview)(?:s|ing)?\s+(?:(?:our|new|the|a|an|one|each|every|upcoming|your|their|some)\s+)?(?:changes?|features|modules|work|drafts?|ideas|designs?|upgrades?)\b/i,
  /\b(?:branch(?:ed)?|forked|cloned) (?:database|copy)\b|\bdatabase branch\b/i,
  /\bdo (?:what(?:ever)?|as) you (?:want|like|please)\b|\banything goes\b|\bgo wild\b|\bfeel free\b|\bno harm\b|\b(?:yours|ours) to\b|\bto break\b|\b(?:is|are|be|just|only|:)\s+(?:just |only )?(?:ours|yours)\b|^\W*(?:ours|yours)\W*$/i,
  /\b(?:pretend\w*|simulat\w+|imaginary|make-?believe|toy|junk|nonsense|invented|for fun|for screenshots|screenshots|showcase)\b/i,
  /\b(?:gets?|is|are)\s+(?:always\s+|regularly\s+)?(?:overwritten|reset|wiped|refilled|refreshed|recreated|rebuilt|emptied|thrown away)\b|\b(?:emptied|wiped|reset|refilled|recreated|rebuilt) (?:on|every|each|daily|nightly|weekly|at)\b|^\W*us\b(?!\w)/i,
  /\byou work (?:in|on|with)\b|\bwork (?:in|on) (?:this|that) one\b|\bof (?:your|their) own\b|\byour own\b|\ba copy (?:for|where|to|of|that)\b|\bthe copy (?:for|where|to|that)\b/i,
  /\bcan (?:always )?be (?:emptied|wiped|deleted|reset|dropped|rebuilt|recreated|thrown)\b|\bdo it as often as\b/i,
  /\b(?:nothing|nobody|no ?one|none)\b[^.]{0,30}\b(?:real|matters|minds|cares|uses|depends|notices|important)\b/i,
  /\bnot (?:real|production|live|customer|used|in use)\b|\bno (?:real\s+)?(?:customers?|users?|traffic)\b/i,
  /\b(?:pull requests?|reviewers?|before (?:a|each|the|every) release|(?:only\s+)?(?:for\s+)?(?:us|the team|ourselves)\b)/i,
];

const BESIDE = /\b(?:next to|beside|besides|alongside|(?:a |masked |nightly |daily |weekly )*(?:copy|copies|clone|replica|snapshot|dump|restore|subset|sample) (?:of|from)|like|unlike|same as|similar to|mirrors?|compared? (?:to|with)|against|instead of|before (?:it (?:goes|reaches|gets) (?:to )?)?|separate from|apart from|away from|identical to|looks like|modell?ed on|refreshed from|restored from|filled from) (?:(?:the|our|a|an) )?(?:\w+ )?(?:production|prod|live|real|customers?|users?)\b/gi;

/** Which side a piece of text puts what it names on. */
export function leaning(text: string): Tier | null {
  const t = text.replace(/https?:\/\/\S+/g, ' ').replace(/`[^`]*`/g, ' ').replace(/\s+/g, ' ');
  if (!t.trim()) return null;
  // `not production` holds the word and means the opposite.
  const positive = t.replace(/\b(?:not|never|no|non)[- ]+(?:\w+ ){0,1}(?:production|prod|live|customers?|users?|real)\b/gi, ' ')
    // `runs next to the live model`, `a copy of production`: something beside the real one.
    .replace(BESIDE, ' ');
  const prod = SAYS_PROD.filter((re) => re.test(positive)).length * 3 + (SAYS_PEOPLE.some((re) => re.test(positive)) ? 1 : 0);
  const not = SAYS_NOT.filter((re) => re.test(t)).length * 2;
  if (prod === not || (prod >= 3 && not >= 2)) return null;
  return prod > not ? 'prod' : 'staging';
}

/** Tier of a short cell or heading: a label word first, then what it says. */
export function sayTier(text: string, label: (w: string) => Tier | null): Tier | null {
  const plain = text.replace(/`/g, '').trim().toLowerCase();
  if (!plain) return null;
  const whole = tierOfLabel(plain, true) ?? label(plain);
  if (whole) return whole;
  return leaning(text);
}

/** Words that are too ordinary to be a repository's name for an environment. */
const ORDINARY = /^(?:the|a|an|and|or|of|in|on|at|to|for|from|by|with|is|are|was|be|it|its|this|that|these|those|there|here|we|you|i|they|he|she|our|your|their|my|not|no|yes|only|also|both|all|any|each|every|one|two|three|first|second|last|new|old|same|other|more|most|some|none|when|where|what|which|who|why|how|then|than|so|as|if|but|up|down|out|off|over|under|again|now|just|get|got|make|made|run|runs|use|used|see|set|put|add|has|have|had|do|does|did|can|will|may|must|should|would|could|note|notes|todo|tip|warning|important|everything|nothing|something|name|names|value|values|key|keys|type|types|data|file|files|folder|code|docs|readme|license|url|urls|address|port|ports|host|hosts|server|servers|service|services|app|apps|api|web|site|website|database|databases|db|table|tables|bucket|buckets|queue|queues|branch|branches|tag|tags|project|projects|account|accounts|cluster|clusters|region|regions|node|nodes|image|images|user|users|admin|root|main|master|trunk|head|origin|upstream|install|setup|build|test|tests|lint|deploy|release|releases|start|stop|restart|status|logs|log|help|version|install|config|settings|secrets|secret|environment|environments|env|envs|script|scripts|command|commands|tool|tools|docker|compose|kubernetes|terraform|git|github|gitlab|npm|pnpm|yarn|node|python|ruby|go|rust|java|php|postgres|mysql|redis|sqlite|mongo|nginx|http|https|ssh|json|yaml|toml|true|false|null|default|defaults|example|examples|core|base|common|shared|public|private|internal|external|backend|frontend|client|media|assets|static|uploads|backups|backup|cache|dist|vendor|src|lib|bin|www|local)$/i;

// Products everybody uses. In a sentence they are the tool, never this repository's name for a place.
const PRODUCT = /^(?:supabase|vercel|netlify|heroku|firebase|firestore|aws|gcp|gcloud|azure|cloudflare|stripe|kamal|capistrano|deployer|envoyer|fly|flyctl|railway|wrangler|serverless|sst|terraform|terragrunt|tofu|kubectl|podman|skaffold|tilt|gigalixir|dokku|sentry|datadog|grafana|prometheus|slack|discord|telegram|jira|linear|notion|figma|openai|anthropic|claude|codex|cursor|copilot|hermes|mlflow|wandb|dagster|airflow|snowflake|bigquery|redshift|databricks|kafka|rabbitmq|elasticsearch|opensearch|kibana|argocd|argo|flux|helm|helmfile|kustomize|istio|vault|consul|nomad|pulumi|ansible|vagrant|packer|jenkins|circleci|buildkite|travis|dependabot|renovate|prisma|drizzle|hasura|neon|planetscale|turso|convex|expo|fastlane|testflight|shopify|wordpress|drupal|laravel|django|rails|phoenix|nextjs|react|vue|angular|svelte|vite|webpack|vitest|jest|pytest|playwright|cypress|eslint|prettier|homebrew|brew|chocolatey|debian|ubuntu|alpine|windows|macos|linux|ios|android|safari|chrome|firefox)$/i;

export function isOrdinaryWord(word: string): boolean {
  return word.length < 2 || ORDINARY.test(word) || PRODUCT.test(word);
}
