// A minimal, non-validating XML reader: elements and attributes only (text, comments,
// processing instructions, CDATA and DOCTYPE are skipped). Enough for Cobertura reports.
// Malformed input throws, so a report that cannot be read becomes an ERROR, never a score.

/**
 * @typedef {{ name: string, attrs: Record<string, string>, children: XmlElement[] }} XmlElement
 */

const ENTITIES = /** @type {Record<string, string>} */ ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" });

/** @param {string} value */
function decode(value) {
  return value.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (/** @type {string} */ whole, /** @type {string} */ ref) => {
    if (ref.startsWith('#x')) return String.fromCodePoint(parseInt(ref.slice(2), 16));
    if (ref.startsWith('#')) return String.fromCodePoint(parseInt(ref.slice(1), 10));
    const named = ENTITIES[ref];
    if (named === undefined) throw new Error(`Unknown XML entity ${whole}`);
    return named;
  });
}

const ATTR = /([^\s=/>]+)\s*=\s*("([^"]*)"|'([^']*)')/g;

/**
 * @param {string} text
 * @returns {XmlElement} the root element
 */
export function parseXml(text) {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  /** @type {XmlElement[]} */
  const stack = [];
  /** @type {XmlElement | undefined} */
  let root;
  let i = 0;
  while (i < src.length) {
    const lt = src.indexOf('<', i);
    if (lt < 0) break;
    if (src.startsWith('<!--', lt)) {
      i = expectEnd(src, '-->', lt);
      continue;
    }
    if (src.startsWith('<![CDATA[', lt)) {
      i = expectEnd(src, ']]>', lt);
      continue;
    }
    if (src.startsWith('<?', lt)) {
      i = expectEnd(src, '?>', lt);
      continue;
    }
    if (src.startsWith('<!', lt)) {
      i = expectEnd(src, '>', lt);
      continue;
    }
    const gt = src.indexOf('>', lt);
    if (gt < 0) throw new Error(`Unterminated tag at offset ${lt}`);
    const body = src.slice(lt + 1, gt);
    i = gt + 1;
    if (body.startsWith('/')) {
      const name = body.slice(1).trim();
      const open = stack.pop();
      if (!open || open.name !== name) throw new Error(`Mismatched closing tag </${name}> at offset ${lt}`);
      continue;
    }
    const selfClosing = body.endsWith('/');
    const inner = selfClosing ? body.slice(0, -1) : body;
    const nameMatch = /^[^\s/>]+/.exec(inner);
    if (!nameMatch) throw new Error(`Malformed tag at offset ${lt}`);
    /** @type {XmlElement} */
    const element = { name: nameMatch[0], attrs: {}, children: [] };
    for (const m of inner.slice(nameMatch[0].length).matchAll(ATTR)) {
      element.attrs[m[1]] = decode(m[3] ?? m[4] ?? '');
    }
    const parent = stack.at(-1);
    if (parent) parent.children.push(element);
    else if (root) throw new Error('More than one root element');
    else root = element;
    if (!selfClosing) stack.push(element);
  }
  if (stack.length > 0) throw new Error(`Unclosed element <${stack.at(-1)?.name}>`);
  if (!root) throw new Error('No root element');
  return root;
}

/**
 * @param {string} src
 * @param {string} terminator
 * @param {number} from
 */
function expectEnd(src, terminator, from) {
  const end = src.indexOf(terminator, from);
  if (end < 0) throw new Error(`Unterminated markup at offset ${from}`);
  return end + terminator.length;
}

/**
 * @param {XmlElement} element
 * @param {string} name
 */
export function childrenNamed(element, name) {
  return element.children.filter((c) => c.name === name);
}
