/**
 * Compare a captured example response with what a running server answers now.
 *
 * Values differ between two databases, so only the shape is compared: which
 * keys an object has, and what type each value has. A null or an empty list on
 * either side says nothing about the shape, so it matches anything. List items
 * that name their type (signals do) are compared with items of the same type:
 * two types may carry different keys, and two databases hold different ones.
 */
const kind = (v) => (v === null || v === undefined ? 'nothing' : Array.isArray(v) ? 'list' : typeof v);

/** One object with the keys of every object in a list, so an optional key counts once. */
const merged = (list) => Object.assign({}, ...list.filter((v) => kind(v) === 'object').reverse());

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
  if (a !== 'object') return [];
  const at = (key) => (path ? `${path}.${key}` : key);
  return [
    ...Object.keys(captured).filter((k) => !(k in live)).map((k) => `${at(k)} is in the guide and not on the server`),
    ...Object.keys(live).filter((k) => !(k in captured)).map((k) => `${at(k)} is on the server and not in the guide`),
    ...Object.keys(captured).filter((k) => k in live).flatMap((k) => shapeDiff(captured[k], live[k], at(k))),
  ];
}
