/**
 * Finds a typed count of anything app/lib/derived/counts.json counts: routes,
 * SDK methods, MCP tools and resources, policy types, shields.
 *
 * The rule is that prose carries no such number at all, right or wrong, because
 * a correct one is stale after the next change. Code imports counts.json.
 *
 *   findCounts(text)          every count in a piece of prose
 *   visibleText(source)       a JS or TS file with all but its visible text masked
 *   findHandKeptCounts(root)  every count in the product docs, manifests, examples
 *                             and shipped code of a checkout
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { CATALOG, isPlainAsset, isProductDoc, isSeparateProject, isShippedCode, listFiles } from './product-files.mjs';
import { inDatedSection, isMarked } from './recorded-text.mjs';

const ONES = 'two|three|four|five|six|seven|eight|nine';
const TEENS = 'ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen';
const TENS = 'twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety';
const UNDER_100 = `(?:${TENS})(?:[- ](?:one|${ONES}))?|${TEENS}|${ONES}`;
// 0 and 1 are left out: "one tool call" says nothing about the surface.
const DIGITS = String.raw`(?:\d{1,3}(?:,\d{3})+|[2-9]|\d{2,4})(?![\w.%]*\d|%)\+?`;
const SPELLED = String.raw`\b(?:(?:a|one|${ONES}) hundred(?: (?:and )?(?:${UNDER_100}))?|(?:a|half a|${ONES}) dozen|${UNDER_100})\b`;
const NUMBER = `(?:${DIGITS}|${SPELLED})`;
// In front of a noun a number can belong to something else: "$41", "step 3", "RFC 9728".
const LEADING = String.raw`(?<![\w.$#:,-]|\b(?:HTTP|layer|level|part|phase|port|RFC|step|tier) )${NUMBER}(?: ?\([\w -]+\))?`;

// "three tool calls" counts calls, not tools.
const NOUN = String.raw`(?:(?:routes?|endpoints?|tools?|toolset|methods?|resources?|shields?|safety switch(?:es)?|policy (?:types?|kinds?)|(?:types?|kinds?) of (?:\w+ )?polic(?:y|ies))\b(?! (?:calls?|invocations?|results?|uses?)\b))`;
const CALLS = '(?:calls|commands|functions|handlers|operations|paths|verbs)';

// Words that end the noun phrase a number belongs to: "3 minutes per tool", "8192 characters and most tools".
const STOP = 'a|an|are|at|by|bytes?|cannot|characters?|days?|each|every|for|from|hours?|if|in|is|it|lines?|minutes?|on|one|per|seconds?|than|that|the|then|this|to|via|was|when|which|while|with|your';

// Text keeps its line breaks, so S stays on the line and only a cell edge may wrap.
const S = String.raw`[^\S\n]`;
const CELL = String.raw`[|\s]{0,200}\|[|\s]{0,200}`;
const END = String.raw`(?=${S}*(?:$|\n|[|),.;/"'}]|and counting|altogether|in all|in total|of them|so far|today|total\b|-[a-z]))`;

const PATTERNS = [
  // "41 tools", "a 41-tool server", "over 200 public HTTP API routes"
  String.raw`${LEADING}(?:${S}|-)+(?:(?!(?:${STOP})(?![\w-]))[\w&/'’-]+,?${S}+){0,5}?${NOUN}`,
  // "tools: 41", "Tools (41)", "tools exposed today: 41"
  String.raw`\b${NOUN}(?:${S}+(?!(?:${STOP})\b)[\w/]+){0,4}["']?${S}*[:=(,–—-]+${S}*(?:(?:about|all|almost|around|over|roughly)${S}+|~)?${NUMBER}${END}`,
  // "tool count is 41", "the tools number 41"
  String.raw`\b${NOUN}(?:${S}+(?:are|at|count|counts|currently|exactly|grew|grown|has|have|is|now|number|of|reached|stands|surface|to|today|total|totals)){0,4}${S}+(?:(?:about|almost|around|over|roughly)${S}+|~)?${NUMBER}${END}`,
  // "| Tools | 41 |", "| 41 | MCP tools |"
  String.raw`\b${NOUN}(?:${S}+[\w()/]+){0,3}${CELL}~?${NUMBER}${END}`,
  String.raw`\|\s*~?${NUMBER}${CELL}(?:[\w/-]+${S}+){0,3}${NOUN}${S}*(?=\||\n|$)`,
  // "43 stable, 18 beta, 75 experimental"
  String.raw`${LEADING}${S}+(?:stable|beta|experimental)(?=${S}*(?:$|\n|[|),.;:/·&]|and\b))`,
  // The groups of the tool list, and an SDK's own total: "Retrospection (4)", "Python SDK 61"
  String.raw`\b(?:agent identity|core governance|plans|retrospection|(?:Node|Python) SDK|team tasks)(?:${S}|[(:])+${NUMBER}${END}`,
  String.raw`\b(?:across|in)${S}+${NUMBER}${S}+(?:tool${S}+)?groups\b`,
  // "the SDK has 41 functions"
  String.raw`\b(?:API|MCP|SDK)\b(?! keys?\b)[^.\n|]{0,40}?${LEADING}${S}+(?:[\w-]+${S}+)?${CALLS}\b`,
  String.raw`${LEADING}${S}+(?:[\w-]+${S}+)?(?:API|MCP|REST|SDK)${S}+${CALLS}\b`,
].map((p) => new RegExp(p, 'gi'));

/** Markdown and HTML marks become spaces. Every index still fits the source. */
function plain(text) {
  const blank = (m) => m.replace(/[^\n]/g, ' ');
  return text
    // A line that only continues a paragraph is part of the same sentence.
    .replace(/(?<!\n[ \t]*)\n(?=[ \t]*(?:> ?)?(?!\d+[.)] )(?:\*\*|[`_[])?[a-z0-9(])/gi, ' ')
    .replace(/<\/?[a-z][^<>\n]*>|&nbsp;/gi, blank)
    .replace(/(?<=\n[ \t]*)> |[*`_[\]]/g, blank);
}

/** "| Routes | Tools |" over "| 136 | 41 |": the noun is the column's heading. */
function columnCounts(text) {
  const cells = (line) => line.split('|').slice(1, -1);
  const lines = text.split('\n');
  const found = [];
  let header = null;
  let index = 0;
  lines.forEach((line, i) => {
    if (/^\s*\|[\s|:-]+\|\s*$/.test(line)) header = cells(lines[i - 1] ?? '');
    else if (!/^\s*\|/.test(line)) header = null;
    else if (header) {
      cells(line).forEach((cell, c) => {
        if (new RegExp(`^\\s*~?${NUMBER}\\s*$`, 'i').test(cell) && new RegExp(`${NOUN}\\s*$`, 'i').test(header[c] ?? '')) {
          found.push({ index, match: `${header[c].trim()}: ${cell.trim()}` });
        }
      });
    }
    index += line.length + 1;
  });
  return found;
}

// Numbers that say nothing about how many we have, whatever their size: what an
// agent did ("used 12 tools"), a limit ("at most 50 resources per page"), a list
// window ("the last 10 tools"), and somebody else's tools or endpoints.
const ACTIVITY = /\b(?:called|hit|invoked|made|needed|opened|picked|ran|touched|tried|used|using) (?:(?:about|almost|around|at least|just|only|over|roughly|up to) )?$/i;
const PAGE = /\b(?:a|each|every|one) (?:batch|page|request|response) (?:can |may )?(?:contains?|has|holds?|returns?|takes?) (?:(?:at most|up to) )?$/i;
const LIMIT = /\b(?:at (?:least|most)|batch(?:es)? of|first|fewer than|last|limit(?:ed)?(?: is| of| to)?|max(?:imum)?(?: is| of)?|next|page(?:s)? of|top) $/i;
const PER = /^ (?:at (?:a time|once)|(?:in (?:a single|one)|per|each|every) (?:batch|call|minute|page|query|request|response|run|second|session|step|turn))\b/i;
const THEIR_KIND = /\b(?:agent's|browser|edit|file|host|shell) tools?$/i;
// "five Windsurf tools": a name in front of a noun in lower case. "Seven Core Tools" is a title.
const THEIR_NAME = /(?<![\w-])(?!(?:DashClaw|Governance|Node|Python)\b)[A-Z]\w*[a-z]\w*\b.* [a-z]+$/;
const THEIRS = new RegExp([
  String.raw`\b(?:another|demo|example|sample|test|their|toy|your)(?: [\w-]+){0,2} (?:API|app|application|backend|codebase|company|framework|product|project|repo|service|shop|site|store|team)`,
  String.raw`\b(?:an?|one|some)(?: [\w-]+){0,2} (?:agency|bank|business|company|competitor|customer|developer|enterprise|firm|organi[sz]ation|shop|startup|team|vendor)s?`,
].map((p) => String.raw`${p} (?:that |which )?(?:exposes?|ha[ds]|have|maintains?|of|offers?|owns?|runs?|serves?|ships?|with)(?: [\w-]+){0,2} $`).join('|'), 'i');

// Two to ten of a thing is not our total, because we have many more. It is a claim
// only behind a word of totality, on its own like a label, or in front of a name of ours.
const NUMBERS = new RegExp(String.raw`(?<![\w.])${NUMBER}`, 'gi');
const SMALL = new RegExp(`^(?:[2-9]|10|${ONES}|ten)$`, 'i');
const ALL = /\ball (?:of )?(?:our |the )?$/i;
const CONDITION = /\b(?:if|in case|once|suppose|unless|until|when|whenever|where|whether|while)\b[^.,;:!?|\n]{0,60}$/i;
const CLAIM = /\b(?:adds?|contains?|exposes?|features?|gets?|gives?|has|have|includes?|lists|offers?|our|provides?|ships?|there are|total|(?<!\b(?:along|compared?|deals?|starts?|works?)(?: \w+)? )with)(?: [\w'-]+){0,2} $/i;
const IN_TOTAL = /^ (?:altogether|in all|in total|of them)\b/i;
const LABEL_START = /(?:^|[\n|(·•:;–—]|[.!?] )[\s#>"'-]*$/;
const LABEL_END = /^\s*(?:$|[|(),.:;·•&+/]|and\b)/;
const OURS = /\b(?:beta|DashClaw|experimental|governance|governed|groups|MCP|resources?|safety|SDK|shields?|stable)\b/i;

function saysNothingAboutUs(source, { index, end }) {
  const match = source.slice(index, end);
  const number = [...match.matchAll(NUMBERS)].pop(); // "4 of 12 tools" counts to 12
  const noun = match.slice(number.index + number[0].length).replace(/\s+/g, ' ');
  const at = index + number.index;
  const before = source.slice(Math.max(0, at - 80), at).replace(/[^\S\n]+/g, ' ');
  const after = source.slice(end, end + 40).replace(/[^\S\n]+/g, ' ');
  if (THEIR_KIND.test(noun) || THEIR_NAME.test(noun) || PER.test(after) || ACTIVITY.test(before) || PAGE.test(before)) return true;
  if (LIMIT.test(before) && !/\b(?:exposes?|has|have|offers?|provides?|ships?|with) [^.]{0,30}$/i.test(before)) return true;
  const theirs = THEIRS.exec(before)?.[0];
  if (theirs && !OURS.test(theirs + noun)) return true;

  if (!SMALL.test(number[0]) || !/[a-z]/i.test(noun) || ALL.test(before)) return false;
  if (CONDITION.test(before)) return true;
  if (CLAIM.test(before) || IN_TOTAL.test(after) || (LABEL_START.test(before) && LABEL_END.test(after))) return false;
  return / other /i.test(noun) || !OURS.test(noun);
}

/** Every typed count in `text`: { index, match }. */
export function findCounts(text) {
  const source = plain(text);
  const found = PATTERNS.flatMap((re) => [...source.matchAll(re)])
    .filter((m) => !saysNothingAboutUs(source, { index: m.index, end: m.index + m[0].length }))
    .map((m) => ({ index: m.index, end: m.index + m[0].length, match: m[0].replace(/[|\s]*\|[|\s]*/g, ' | ').replace(/\s+/g, ' ').trim() }))
    .sort((a, b) => a.index - b.index);
  return found
    .filter((f, i) => !found.slice(0, i).some((g) => g.end > f.index))
    .map(({ index, match }) => ({ index, match }))
    .concat(columnCounts(source));
}

// Props and keys that lay out, link or configure. Any other may end up on the page.
const NOT_TEXT = /^(?:class\w*|col\w*|d|data-.*|delay|duration|fill\w*|height|href|id|key|limit|max\w*|min\w*|points|r|rows?|\w*score|\w*size|src|status\w*|step|stroke\w*|style|tabIndex|timeout\w*|to|type|variant|viewBox|width|[xy]\d?)$/i;
const INLINE = /^(?:a|abbr|b|code|em|i|Link|mark|span|strong|sub|sup)$/;

/**
 * A JS or TS source of the same length in which only what a visitor reads is
 * left. All other code becomes `|`, the edge of a table cell, so
 * `{ value: 41, label: 'MCP tools' }` reads like a table row. Inline tags and
 * string joins become spaces, so `<b>41</b> tools` stays one phrase.
 */
export function visibleText(source) {
  const tree = ts.createSourceFile('page.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out = source.replace(/\S/g, '|').split('');
  const show = (from, to) => { for (let i = from; i < to; i += 1) out[i] = source[i]; };
  const blank = (from, to) => { for (let i = from; i < to; i += 1) if (source[i] !== '\n') out[i] = ' '; };
  const nameOf = (node) => node.name?.getText(tree).replace(/['"]/g, '') ?? '';

  // Is the value of this literal text on the page?
  function isShown(node, parent) {
    if (ts.isJsxExpression(parent)) return ts.isJsxAttribute(parent.parent) ? isShown(parent, parent.parent) : true;
    if (ts.isJsxAttribute(parent)) return !NOT_TEXT.test(nameOf(parent));
    if (ts.isPropertyAssignment(parent)) return parent.initializer === node && !NOT_TEXT.test(nameOf(parent));
    if (ts.isArrayLiteralExpression(parent)) return !ts.isNumericLiteral(node) || parent.elements.some(ts.isStringLiteralLike);
    return !ts.isNumericLiteral(node) && !ts.isImportDeclaration(parent) && !ts.isLiteralTypeNode(parent) && !ts.isElementAccessExpression(parent);
  }

  function visit(node) {
    const [start, end] = [node.getStart(tree), node.end];
    if (ts.isJsxText(node)) show(node.pos, end);
    else if ((ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) && isShown(node, node.parent)) {
      const quote = ts.isNumericLiteral(node) ? 0 : 1;
      const wrap = ts.isJsxExpression(node.parent) && !ts.isJsxAttribute(node.parent.parent) ? node.parent : node;
      if (wrap !== node || ts.isBinaryExpression(node.parent)) blank(wrap.getStart(tree), wrap.end);
      show(start + quote, end - quote);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) {
      show(start + 1, end - (ts.isTemplateTail(node) ? 1 : 2));
    } else if ((ts.isJsxOpeningLikeElement(node) || ts.isJsxClosingElement(node)) && INLINE.test(node.tagName.getText(tree))) {
      blank(start, end);
    } else if (node.kind === ts.SyntaxKind.PlusToken) blank(start, end);
    ts.forEachChild(node, visit);
  }

  visit(tree);
  return out.join('').replace(/\\[nt]/g, '  ');
}

// const TOOL_COUNT = 41, { totalRoutes: 136 }
const CONSTANT = /\b\w*(?:tool|route|endpoint|method|resource|shield|policy_?type)s?_?(?:count|total|s)\b['"]?\s*[:=]\s*['"]?(?:[2-9]|\d{2,4})\b(?!\s*\/|\.)/gi;

const MANIFEST = /(?:^|\/)(?:package|plugin|marketplace|server|glama|release|openclaw\.plugin|submission)\.json$|(?:^|\/)(?:plugin\.yaml|pyproject\.toml)$/;
const PYTHON = /^(?:examples|hooks|sdk-python)\/(?!.*\btests?\b).*\.py$/;

function countsIn(file, source) {
  // The numbers in an error list are HTTP status codes: "405 Method Not Allowed".
  if (file === CATALOG) return findCounts(source.replace(/"errors": ".*"/g, (m) => ' '.repeat(m.length)));
  if (isProductDoc(file)) return findCounts(source).filter((f) => !inDatedSection(source, f.index));
  if (MANIFEST.test(file) || PYTHON.test(file) || isPlainAsset(file)) return findCounts(source);
  if (!isShippedCode(file)) return [];
  return [
    ...findCounts(visibleText(source)),
    ...[...source.matchAll(CONSTANT)].map((m) => ({ index: m.index, match: m[0] })),
  ];
}

/** Every typed count in a checkout, as { file, line, match }. */
export function findHandKeptCounts(root) {
  return listFiles(root).filter((file) => !isSeparateProject(file)).flatMap((file) => {
    if (!/\.(?:[cm]?js|jsx|tsx?|py|mdx?|json|yaml|toml)$/.test(file) && !isPlainAsset(file)) return [];
    const source = readFileSync(join(root, file), 'utf8');
    return countsIn(file, source).filter(({ index }) => !isMarked(source, index)).map(({ index, match }) => ({
      file, line: source.slice(0, index).split('\n').length, match,
    }));
  });
}
