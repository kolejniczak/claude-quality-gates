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

// Markup that is skipped whole, as [prefix, terminator]. Order matters: `<![CDATA[` before `<!`.
const MARKUP = /** @type {[string, string][]} */ ([
  ['<!--', '-->'],
  ['<![CDATA[', ']]>'],
  ['<?', '?>'],
  ['<!', '>'],
]);

/**
 * @typedef {{ stack: XmlElement[], root: XmlElement | undefined }} ParseState
 */

/**
 * @param {string} text
 * @returns {XmlElement} the root element
 */
export function parseXml(text) {
  const src = stripBom(text);
  /** @type {ParseState} */
  const state = { stack: [], root: undefined };
  let lt = src.indexOf('<');
  while (lt >= 0) {
    const next = skipMarkup(src, lt) ?? readTag(src, lt, state);
    lt = src.indexOf('<', next);
  }
  return finish(state);
}

/** @param {string} text */
function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * @param {string} src
 * @param {number} lt offset of the `<`
 * @returns {number | undefined} the offset after the markup, or undefined when `lt` starts a tag
 */
function skipMarkup(src, lt) {
  const markup = MARKUP.find(([prefix]) => src.startsWith(prefix, lt));
  return markup && expectEnd(src, markup[1], lt);
}

/**
 * Reads the opening or closing tag at `lt`.
 * @param {string} src
 * @param {number} lt offset of the `<`
 * @param {ParseState} state
 * @returns {number} the offset after the tag
 */
function readTag(src, lt, state) {
  const gt = src.indexOf('>', lt);
  if (gt < 0) throw new Error(`Unterminated tag at offset ${lt}`);
  const body = src.slice(lt + 1, gt);
  if (body.startsWith('/')) closeTag(state.stack, body.slice(1).trim(), lt);
  else openTag(state, body, lt);
  return gt + 1;
}

/**
 * @param {XmlElement[]} stack
 * @param {string} name
 * @param {number} lt
 */
function closeTag(stack, name, lt) {
  const open = stack.pop();
  if (open?.name !== name) throw new Error(`Mismatched closing tag </${name}> at offset ${lt}`);
}

/**
 * @param {ParseState} state
 * @param {string} body the text between `<` and `>`
 * @param {number} lt
 */
function openTag(state, body, lt) {
  const selfClosing = body.endsWith('/');
  const element = readElement(selfClosing ? body.slice(0, -1) : body, lt);
  attach(state, element);
  if (!selfClosing) state.stack.push(element);
}

/**
 * @param {string} inner the tag's name and attributes
 * @param {number} lt
 * @returns {XmlElement}
 */
function readElement(inner, lt) {
  const name = /^[^\s/>]+/.exec(inner)?.[0];
  if (name === undefined) throw new Error(`Malformed tag at offset ${lt}`);
  return { name, attrs: readAttrs(inner.slice(name.length)), children: [] };
}

/** @param {string} text */
function readAttrs(text) {
  /** @type {Record<string, string>} */
  const attrs = {};
  for (const m of text.matchAll(ATTR)) attrs[m[1]] = decode(m[3] ?? m[4] ?? '');
  return attrs;
}

/**
 * Attaches the element to the open parent, or makes it the root.
 * @param {ParseState} state
 * @param {XmlElement} element
 */
function attach(state, element) {
  const parent = state.stack.at(-1);
  if (parent) parent.children.push(element);
  else if (state.root) throw new Error('More than one root element');
  else state.root = element;
}

/**
 * @param {ParseState} state
 * @returns {XmlElement}
 */
function finish({ stack, root }) {
  const open = stack.at(-1);
  if (open) throw new Error(`Unclosed element <${open.name}>`);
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
