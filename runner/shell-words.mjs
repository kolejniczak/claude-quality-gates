// Splits a shell command line into its simple commands and their words, the way bash would read
// them, far enough for a hook to tell which commands a line runs. It does not run or expand
// anything: a word with a $-expansion or a command substitution is kept as written and marked
// dynamic, with the text inside each command substitution kept for a caller to read. Quotes, escapes, comments, redirections and heredocs (also inside $(...)) are
// understood. What it cannot read reliably (an unclosed quote, heredoc or substitution, a
// subshell or a { } group) throws Unparsable with the reason.

export class Unparsable extends Error {}

/**
 * A word of a command: its text after quote removal, as written, and whether it expands when the
 * command runs.
 * @typedef {{ text: string, raw: string, dynamic: boolean, substitutions: string[] }} Word
 * @typedef {{ delimiter: string, stripTabs: boolean }} Heredoc
 */

/**
 * The simple commands in a command line, in order, each as its words. Operators (&&, ||, ;, |, &,
 * newline) separate them; redirections and their targets are dropped.
 * @param {string} source
 * @returns {Word[][]}
 */
export function splitCommands(source) {
  return new Lexer(source).run();
}

/** A redirection operator, at the lexer's position. */
const REDIRECTION = /&>>?|<<<|<<-|<<|<>|<&|>&|>>|>\||<|>/y;
/** A heredoc's operator and delimiter, inside a command substitution. */
const HEREDOC_START = /<<(-?)[ \t]*(['"]?)([^\s'"<>;&|()]+)\2/y;
/** Words that open or close a { } group when they start a command. */
const GROUP_WORDS = new Set(['{', '}']);
/** What may follow $ to name a parameter. */
const PARAMETER = /[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-]/y;

class Lexer {
  /** @param {string} source */
  constructor(source) {
    this.source = source;
    this.at = 0;
    /** @type {Word[][]} */ this.commands = [];
    /** @type {Word[]} */ this.words = [];
    /** @type {{ text: string, start: number, dynamic: boolean, substitutions: string[] } | null} */ this.word = null;
    /** @type {Heredoc[]} */ this.heredocs = [];
    /** @type {'target' | 'heredoc' | 'heredoc-strip' | null} what the next word is for, after a redirection */
    this.redirect = null;
  }

  run() {
    while (this.at < this.source.length) this.step(this.source[this.at]);
    this.endCommand();
    if (this.heredocs.length > 0) throw new Unparsable('an unclosed heredoc');
    return this.commands;
  }

  /** @param {string} c */
  step(c) {
    const handler = Object.hasOwn(HANDLERS, c) ? HANDLERS[c] : (/** @type {Lexer} */ lexer) => lexer.literal(c, 1);
    handler(this);
  }

  /** Append text to the current word, starting one if needed. @param {string} text @param {number} length source characters it takes */
  literal(text, length) {
    this.startWord().text += text;
    this.at += length;
  }

  startWord() {
    this.word ??= { text: '', start: this.at, dynamic: false, substitutions: [] };
    return this.word;
  }

  endWord() {
    const word = this.word;
    this.word = null;
    if (!word) return;
    const finished = { text: word.text, raw: this.source.slice(word.start, this.at), dynamic: word.dynamic, substitutions: word.substitutions };
    if (this.redirect) return this.redirectTo(finished);
    if (this.words.length === 0 && GROUP_WORDS.has(finished.raw)) throw new Unparsable('a subshell or group');
    this.words.push(finished);
  }

  /** The word after a redirection: a heredoc's delimiter, or a target that is dropped. @param {Word} word */
  redirectTo(word) {
    if (this.redirect !== 'target') this.heredocs.push({ delimiter: word.text, stripTabs: this.redirect === 'heredoc-strip' });
    this.redirect = null;
  }

  endCommand() {
    this.endWord();
    if (this.words.length > 0) this.commands.push(this.words);
    this.words = [];
  }

  blank() {
    this.endWord();
    this.at += 1;
  }

  newline() {
    this.endCommand();
    this.at = skipHeredocBodies(this.source, this.at + 1, this.heredocs);
    this.heredocs = [];
  }

  operator() {
    if (this.source.startsWith('&>', this.at)) return this.redirection();
    this.endCommand();
    const op = /&&|\|\||;;|\|&|[;&|]/y;
    op.lastIndex = this.at;
    this.at += /** @type {RegExpExecArray} */ (op.exec(this.source))[0].length;
  }

  redirection() {
    // A file descriptor number written right before the operator belongs to it.
    if (this.word && /^\d+$/.test(this.source.slice(this.word.start, this.at))) this.word = null;
    this.endWord();
    REDIRECTION.lastIndex = this.at;
    const op = /** @type {RegExpExecArray} */ (REDIRECTION.exec(this.source))[0];
    this.at += op.length;
    this.redirect = op === '<<' ? 'heredoc' : op === '<<-' ? 'heredoc-strip' : 'target';
  }

  escape() {
    const next = this.source[this.at + 1];
    if (next === '\n') this.at += 2;
    else this.literal(next ?? '', 2);
  }

  singleQuote() {
    const end = this.source.indexOf("'", this.at + 1);
    if (end < 0) throw new Unparsable('an unclosed quote');
    this.literal(this.source.slice(this.at + 1, end), end + 1 - this.at);
  }

  doubleQuote() {
    this.startWord();
    this.at += 1;
    while (this.source[this.at] !== '"') this.inDoubleQuotes(this.source[this.at]);
    this.at += 1;
  }

  /** @param {string | undefined} c */
  inDoubleQuotes(c) {
    if (c === undefined) throw new Unparsable('an unclosed quote');
    if (c === '\\' && '"\\$`'.includes(this.source[this.at + 1] ?? 'x')) return this.literal(this.source[this.at + 1], 2);
    if (c === '$' || c === '`') return this.step(c);
    this.literal(c, 1);
  }

  dollar() {
    const next = this.source[this.at + 1];
    if (next === '(') return this.substitution(2, skipSubstitution(this.source, this.at + 2));
    if (next === '{') return this.expansion(closing(this.source, this.at + 2, '}', 'an unclosed ${'));
    PARAMETER.lastIndex = this.at + 1;
    const name = PARAMETER.exec(this.source);
    if (name) return this.expansion(this.at + 1 + name[0].length);
    this.literal('$', 1);
  }

  backtick() {
    this.substitution(1, closing(this.source, this.at + 1, '`', 'an unclosed command substitution'));
  }

  /**
   * A command substitution from here to `end`, with its opening `open` characters long: an expansion whose inner text is kept.
   * @param {number} open @param {number} end
   */
  substitution(open, end) {
    this.startWord().substitutions.push(this.source.slice(this.at + open, end - 1));
    this.expansion(end);
  }

  /** The expansion from here to `end`, kept as written; the word becomes dynamic. @param {number} end */
  expansion(end) {
    this.startWord().dynamic = true;
    this.literal(this.source.slice(this.at, end), end - this.at);
  }

  comment() {
    if (this.word) return this.literal('#', 1);
    const end = this.source.indexOf('\n', this.at);
    this.at = end < 0 ? this.source.length : end;
  }
}

/** @type {Record<string, (lexer: Lexer) => void>} */
const HANDLERS = {
  ' ': (l) => l.blank(),
  '\t': (l) => l.blank(),
  '\r': (l) => l.blank(),
  '\n': (l) => l.newline(),
  ';': (l) => l.operator(),
  '&': (l) => l.operator(),
  '|': (l) => l.operator(),
  '<': (l) => l.redirection(),
  '>': (l) => l.redirection(),
  '\\': (l) => l.escape(),
  "'": (l) => l.singleQuote(),
  '"': (l) => l.doubleQuote(),
  $: (l) => l.dollar(),
  '`': (l) => l.backtick(),
  '#': (l) => l.comment(),
  '(': () => {
    throw new Unparsable('a subshell or group');
  },
  ')': () => {
    throw new Unparsable('a subshell or group');
  },
};

/**
 * The index just after the next `close` at or after `from`, skipping backslash escapes.
 * @param {string} source @param {number} from @param {string} close @param {string} reason why it is unparsable when there is none
 */
function closing(source, from, close, reason) {
  for (let i = from; i < source.length; i += source[i] === '\\' ? 2 : 1) {
    if (source[i] === close) return i + 1;
  }
  throw new Unparsable(reason);
}

/**
 * The index just after the `)` that closes a $( starting before `from`. Quotes, escapes, nested
 * substitutions and heredoc bodies inside it are skipped, so a `)` in them does not close it.
 * @param {string} source @param {number} from
 */
function skipSubstitution(source, from) {
  const state = { at: from, depth: 1, /** @type {Heredoc[]} */ heredocs: [] };
  while (state.depth > 0) {
    const c = source[state.at];
    if (c === undefined) throw new Unparsable('an unclosed command substitution');
    if (Object.hasOwn(SUBSTITUTION_STEPS, c)) SUBSTITUTION_STEPS[c](source, state);
    else state.at += 1;
  }
  return state.at;
}

/**
 * @typedef {{ at: number, depth: number, heredocs: Heredoc[] }} SubstitutionState
 * @type {Record<string, (source: string, state: SubstitutionState) => void>}
 */
const SUBSTITUTION_STEPS = {
  '(': (_, s) => {
    s.depth += 1;
    s.at += 1;
  },
  ')': (_, s) => {
    s.depth -= 1;
    s.at += 1;
  },
  '\\': (_, s) => {
    s.at += 2;
  },
  "'": (source, s) => {
    s.at = closing(source, s.at + 1, "'", 'an unclosed quote');
  },
  '"': (source, s) => {
    s.at = skipDoubleQuoted(source, s.at + 1);
  },
  '`': (source, s) => {
    s.at = closing(source, s.at + 1, '`', 'an unclosed command substitution');
  },
  $: (source, s) => {
    s.at = source[s.at + 1] === '(' ? skipSubstitution(source, s.at + 2) : s.at + 1;
  },
  '<': (source, s) => {
    HEREDOC_START.lastIndex = s.at;
    const m = HEREDOC_START.exec(source);
    if (m) s.heredocs.push({ delimiter: m[3], stripTabs: m[1] === '-' });
    s.at += m ? m[0].length : 1;
  },
  '\n': (source, s) => {
    s.at = skipHeredocBodies(source, s.at + 1, s.heredocs);
    s.heredocs = [];
  },
};

/**
 * The index just after a double-quoted string's closing quote, from just after its opening one.
 * @param {string} source @param {number} from
 */
function skipDoubleQuoted(source, from) {
  let at = from;
  while (source[at] !== '"') {
    if (source[at] === undefined) throw new Unparsable('an unclosed quote');
    if (source[at] === '$' && source[at + 1] === '(') at = skipSubstitution(source, at + 2);
    else at += source[at] === '\\' ? 2 : 1;
  }
  return at + 1;
}

/**
 * Skip the bodies of the heredocs started on the line that ends just before `from`, in order.
 * @param {string} source @param {number} from @param {Heredoc[]} heredocs
 * @returns {number} the index after the last delimiter line
 */
function skipHeredocBodies(source, from, heredocs) {
  let at = from;
  for (const { delimiter, stripTabs } of heredocs) {
    for (;;) {
      if (at >= source.length) throw new Unparsable('an unclosed heredoc');
      const end = source.indexOf('\n', at);
      const lineEnd = end < 0 ? source.length : end;
      const line = source.slice(at, lineEnd).replace(/\r$/, '');
      at = lineEnd + 1;
      if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) break;
    }
  }
  return Math.min(at, source.length);
}
