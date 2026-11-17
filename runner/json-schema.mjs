// A small JSON Schema validator for the subset the plugin's own schema uses: type, properties,
// required, additionalProperties, minProperties, items, minItems, enum, minimum,
// exclusiveMinimum, minLength, pattern and local $ref (#/$defs/...). Unsupported keywords throw,
// so the schema cannot silently mean more than this validator checks.

const SUPPORTED = new Set([
  '$schema', '$id', '$defs', '$ref', 'title', 'description', 'default',
  'type', 'properties', 'required', 'additionalProperties', 'minProperties',
  'items', 'minItems', 'enum', 'minimum', 'exclusiveMinimum', 'minLength', 'pattern',
]);

/**
 * @param {unknown} value
 * @param {any} schema
 * @returns {string[]} problems, each "<json pointer>: <message>"; empty when valid
 */
export function validate(value, schema) {
  /** @type {string[]} */
  const problems = [];
  check(value, schema, schema, '', problems);
  return problems;
}

/**
 * @param {unknown} value
 * @param {any} schema
 * @param {any} root
 * @param {string} at
 * @param {string[]} problems
 */
function check(value, schema, root, at, problems) {
  if (schema === true) return;
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED.has(key)) throw new Error(`Schema keyword "${key}" is not supported (at ${at || '(root)'})`);
  }
  const where = at || '(root)';
  /** @param {string} message */
  const problem = (message) => problems.push(`${where}: ${message}`);

  if (schema.$ref) {
    const target = resolveRef(root, schema.$ref);
    check(value, target, root, at, problems);
  }
  if (schema.type && !hasType(value, schema.type)) {
    problem(`must be ${[schema.type].flat().join(' or ')}`);
    return;
  }
  if (schema.enum && !schema.enum.some((/** @type {unknown} */ e) => e === value)) {
    problem(`must be one of ${schema.enum.join(', ')}`);
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) problem(`must not be empty`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
      problem(`"${value}" is not allowed (pattern ${schema.pattern})`);
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) problem(`must be at least ${schema.minimum}`);
    if (schema.exclusiveMinimum !== undefined && value <= schema.exclusiveMinimum) {
      problem(`must be greater than ${schema.exclusiveMinimum}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      problem(`needs at least ${schema.minItems} item${schema.minItems === 1 ? '' : 's'}`);
    }
    if (schema.items) value.forEach((item, i) => check(item, schema.items, root, `${at}/${i}`, problems));
  }
  if (isObject(value)) {
    const props = schema.properties ?? {};
    for (const name of schema.required ?? []) {
      if (!(name in value)) problem(`missing required property "${name}"`);
    }
    if (schema.minProperties !== undefined && Object.keys(value).length < schema.minProperties) {
      problem(`needs at least ${schema.minProperties} propert${schema.minProperties === 1 ? 'y' : 'ies'}`);
    }
    for (const [name, child] of Object.entries(value)) {
      const pointer = `${at}/${name.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      if (name in props) check(child, props[name], root, pointer, problems);
      else if (schema.additionalProperties === false) problem(`unknown property "${name}"`);
      else if (isObject(schema.additionalProperties)) check(child, schema.additionalProperties, root, pointer, problems);
    }
  }
}

/** @param {unknown} v @returns {v is Record<string, unknown>} */
const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * @param {unknown} value
 * @param {string | string[]} type
 */
function hasType(value, type) {
  return [type].flat().some((t) => {
    switch (t) {
      case 'object': return isObject(value);
      case 'array': return Array.isArray(value);
      case 'string': return typeof value === 'string';
      case 'boolean': return typeof value === 'boolean';
      case 'number': return typeof value === 'number' && Number.isFinite(value);
      case 'integer': return Number.isInteger(value);
      case 'null': return value === null;
      default: throw new Error(`Schema type "${t}" is not supported`);
    }
  });
}

/**
 * @param {any} root
 * @param {string} ref
 */
function resolveRef(root, ref) {
  if (!ref.startsWith('#/')) throw new Error(`Only local $ref is supported, not ${ref}`);
  let node = root;
  for (const part of ref.slice(2).split('/')) {
    node = node?.[part.replaceAll('~1', '/').replaceAll('~0', '~')];
    if (node === undefined) throw new Error(`Unresolvable $ref ${ref}`);
  }
  return node;
}
