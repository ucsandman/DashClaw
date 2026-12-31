/**
 * Compare a captured example response with what a running server answers now.
 *
 * Values differ between two databases, so only the shape is compared: which
 * keys an object has, and what type each value has. A null or an empty list on
 * either side says nothing about the shape, so it matches anything. List items
 * that name their type (signals do) are compared with items of the same type:
 * two types may carry different keys, and two databases hold different ones.
 * The few answers in SAME_VALUE follow from the request, so they must be equal.
 */
const kind = (v) => (v === null || v === undefined ? 'nothing' : Array.isArray(v) ? 'list' : typeof v);

// One word out of a fixed set, the same on every database. Not in a list, which
// holds other rows, and not the status of a server, which depends on the machine.
const SAME_VALUE = /^(?:[^[]*\.)?(?:decision|action_type|derived_action_type|intent_source|verification_status|outcome_status|close_source|reversible|action\.status)$/;

/** One object with the keys of every object in a list, so an optional key counts once. */
const merged = (list) => Object.assign({}, ...list.filter((v) => kind(v) === 'object').reverse());

// What differs between two runs and means nothing: the server's address, the
// agent's name, the ids it gave out and the day of the capture.
const settle = (value) => (typeof value === 'string' ? value : JSON.stringify(value) ?? '')
  .replace(/https?:\/\/[\w.-]+(?::\d+)?/g, '<server>')
  .replace(/\bguide-(?:capture-agent|check-\d+)\b/g, '<agent>')
  .replace(/\b(?:act|asm|cap|gp)_(?:gd_)?(?:<\w+>|[a-f0-9-]{8,})/g, '<id>');

/** What a reader copies or relies on: the call, its status and the sample code. */
const EXACT = ['method', 'path', 'command', 'request', 'status', 'keyKind', 'tool', 'code'];

/**
 * Compare a captured example with a fresh one: the call word for word, and the
 * response by its shape and the values in SAME_VALUE.
 * @returns {string[]} one line per difference
 */
export function exampleDiff(example, fresh) {
  const parse = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };
  return [
    ...EXACT.filter((key) => settle(example[key]) !== settle(fresh[key])).map((key) => `the ${key} in the guide is not the one that was sent or received`),
    ...shapeDiff(parse(example.response), parse(fresh.response)),
  ];
}

/** @returns {string[]} one line per difference, empty when the shapes agree */
export function shapeDiff(captured, live, path = '') {
  const a = kind(captured);
  const b = kind(live);
  if (a === 'nothing' || b === 'nothing') return [];
  if (a !== b) return [`${path || 'response'} is a ${a} in the guide and a ${b} on the server`];
  if (a === 'list') {
    if (captured.length === 0 || live.length === 0) return [];
    if (kind(captured[0]) !== 'object' || kind(live[0]) !== 'object') return shapeDiff(captured[0], live[0], `${path}[]`);
    if (!captured.every((v) => v?.type)) return shapeDiff(merged(captured), merged(live), `${path}[]`);
    return [...new Set(captured.map((v) => v.type))].flatMap((type) => {
      const same = live.filter((v) => v?.type === type);
      return same.length ? shapeDiff(merged(captured.filter((v) => v.type === type)), merged(same), `${path}[${type}]`) : [];
    });
  }
  if (a !== 'object') return SAME_VALUE.test(path) && captured !== live ? [`${path} is ${captured} in the guide and ${live} on the server`] : [];
  const at = (key) => (path ? `${path}.${key}` : key);
  return [
    ...Object.keys(captured).filter((k) => !(k in live)).map((k) => `${at(k)} is in the guide and not on the server`),
    ...Object.keys(live).filter((k) => !(k in captured)).map((k) => `${at(k)} is on the server and not in the guide`),
    ...Object.keys(captured).filter((k) => k in live).flatMap((k) => shapeDiff(captured[k], live[k], at(k))),
  ];
}
