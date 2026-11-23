// .NET CRAP from Microsoft Code Coverage Cobertura reports. Pure: no I/O.
//
// CRAP = c^2 * (1 - cov)^3 + c, where c is the method's cyclomatic complexity and cov its line
// coverage (covered lines / lines with sequence points). Line hits are merged across reports
// before scoring. Scores are compared unrounded; they are only rounded for display.

import { childrenNamed, parseXml } from '../xml.mjs';
import { errorMessage } from '../exec.mjs';

/**
 * @typedef {{ path: string, text: string }} Report
 * @typedef {'all' | number[]} FileChange
 * @typedef {{ dir: string, name: string }} Project
 * @typedef {{
 *   file: string, className: string, method: string, signature: string,
 *   complexity: number, coverage: number, crap: number, startLine: number, endLine: number,
 *   coveredLines: number, totalLines: number, ceiling: number, allowed: boolean
 * }} ScoredMethod
 * @typedef {{ file: string, line: number, ceiling: number | null, reason: string, method: string | null, problem?: string }} Marker
 * @typedef {{ file: string, line: number, method: string, crap?: number, ceiling?: number, message: string }} CrapFinding
 * @typedef {{
 *   status: 'PASS' | 'FAIL' | 'ERROR' | 'SKIP', error?: string, skipReason?: string,
 *   findings: CrapFinding[], methods: ScoredMethod[], markers: Marker[]
 * }} CrapEvaluation
 * @typedef {import('../xml.mjs').XmlElement} XmlElement
 */

/**
 * @param {number} complexity
 * @param {number} coverage 0..1
 */
export function crapScore(complexity, coverage) {
  return complexity ** 2 * (1 - coverage) ** 3 + complexity;
}

/** @param {number} score */
export const displayScore = (score) => (Math.round(score * 100) / 100).toFixed(2);

/**
 * @param {{
 *   reports: Report[],
 *   repoRoot: string,
 *   changes: Record<string, FileChange>,
 *   projectOf: (file: string) => Project | null,
 *   readSource: (file: string) => string,
 *   limit: number,
 *   excludeAssemblies: string[],
 * }} input
 * @returns {CrapEvaluation}
 */
export function evaluateCrap(input) {
  const { repoRoot, changes, projectOf, readSource, limit } = input;
  const excluded = input.excludeAssemblies.map(globToRegExp);
  const isExcludedAssembly = (/** @type {string} */ name) => excluded.some((re) => re.test(name));

  /** @type {CrapEvaluation} */
  const out = { status: 'PASS', findings: [], methods: [], markers: [] };
  /** @param {string} error */
  const fail = (error) => ({ ...out, status: /** @type {const} */ ('ERROR'), error });

  if (input.reports.length === 0) return fail('No coverage report was produced (no *.cobertura.xml).');

  /** @type {RawMethod[]} */
  let all;
  try {
    all = mergeReports(input.reports, repoRoot);
  } catch (e) {
    return fail(errorMessage(e));
  }
  const coveredMethods = all.filter((m) => !isExcludedAssembly(m.assembly));

  const { scoredFiles, problems } = scopeFiles(Object.keys(changes), coveredMethods, { projectOf, isExcludedAssembly });

  for (const file of scoredFiles) {
    const scored = scoreFile(file, coveredMethods, { change: changes[file], readSource, limit });
    out.markers.push(...scored.markers);
    out.findings.push(...scored.findings);
    out.methods.push(...scored.methods);
  }

  if (problems.length > 0) return fail(problems.join('; '));
  return verdict(out, scoredFiles.length);
}

/**
 * FAIL on any finding, SKIP when no changed method was scored, PASS otherwise.
 * @param {CrapEvaluation} out
 * @param {number} scoredFileCount how many changed files were in scope
 * @returns {CrapEvaluation}
 */
function verdict(out, scoredFileCount) {
  if (out.findings.length > 0) return { ...out, status: 'FAIL' };
  if (out.methods.length > 0) return out;
  const skipReason =
    scoredFileCount === 0
      ? 'no changed production C# file in scope'
      : `no changed method in ${scoredFileCount} changed C# file(s)`;
  return { ...out, status: 'SKIP', skipReason };
}

/**
 * @typedef {{ projectOf: (file: string) => Project | null, isExcludedAssembly: (name: string) => boolean }} Projects
 *   which project a file belongs to, and whether an assembly is left out
 * @typedef {{ scored: boolean, problem?: string }} FileScope
 *   whether a changed file is scored, and the problem that makes the result ERROR, if any
 * @typedef {{ change: FileChange | undefined, readSource: (file: string) => string, limit: number }} FileScoring
 *   a file's change, how to read its source, and the CRAP limit
 * @typedef {{ markers: Marker[], findings: CrapFinding[], methods: ScoredMethod[] }} ScoredFile
 */

/**
 * Which changed files are scored, and the problems that make the result ERROR. A changed production
 * C# file is scored when its project is covered; a file of an excluded assembly is neither scored
 * nor a problem.
 * @param {string[]} changed
 * @param {RawMethod[]} coveredMethods methods of the assemblies that are not excluded
 * @param {Projects} projects
 * @returns {{ scoredFiles: string[], problems: string[] }}
 */
function scopeFiles(changed, coveredMethods, projects) {
  const coveredProjects = new Set(
    [...new Set(coveredMethods.map((m) => m.file))].flatMap((file) => projects.projectOf(file)?.dir ?? []),
  );
  const scopes = changed
    .filter(isProductionSource)
    .sort()
    .map((file) => ({ file, ...fileScope(file, coveredProjects, projects) }));
  return {
    scoredFiles: scopes.filter((s) => s.scored).map((s) => s.file),
    problems: scopes.flatMap((s) => s.problem ?? []),
  };
}

/**
 * @param {string} file
 * @param {Set<string>} coveredProjects directories of the projects with coverage
 * @param {Projects} projects
 * @returns {FileScope}
 */
function fileScope(file, coveredProjects, { projectOf, isExcludedAssembly }) {
  const project = projectOf(file);
  if (!project) return { scored: false, problem: `${file} belongs to no project (no .csproj above it)` };
  if (isExcludedAssembly(project.name)) return { scored: false };
  if (!coveredProjects.has(project.dir)) {
    return { scored: false, problem: `project ${project.name} (${project.dir}) is changed but missing from coverage` };
  }
  return { scored: true };
}

/**
 * Scores one file: its markers, the methods that overlap its change, and its findings, marker
 * problems first, then breaches in start-line order.
 * @param {string} file
 * @param {RawMethod[]} coveredMethods
 * @param {FileScoring} scoring
 * @returns {ScoredFile}
 */
function scoreFile(file, coveredMethods, { change, readSource, limit }) {
  const inFile = coveredMethods
    .filter((m) => m.file === file)
    .map((m) => score(m, limit))
    .sort((a, b) => a.startLine - b.startLine);
  const markers = readMarkers(file, readSource(file), inFile);
  const methods = inFile.filter((method) => overlaps(method, change));
  const findings = [
    ...markers.flatMap((marker) => markerFinding(file, marker)),
    ...methods.filter(breaches).map((method) => breachFinding(file, method, limit)),
  ];
  return { markers, findings, methods };
}

/**
 * @param {string} file
 * @param {Marker} marker
 * @returns {CrapFinding[]} one finding for a marker with a problem, none otherwise
 */
function markerFinding(file, { line, method, problem }) {
  return problem ? [{ file, line, method: method ?? '?', message: problem }] : [];
}

/**
 * @param {string} file
 * @param {ScoredMethod} method
 * @param {number} limit
 * @returns {CrapFinding}
 */
function breachFinding(file, method, limit) {
  const measured = `complexity ${method.complexity}, coverage ${percent(method.coverage)}`;
  return {
    file,
    line: method.startLine,
    method: method.method,
    crap: method.crap,
    ceiling: method.ceiling,
    message: method.allowed
      ? `CRAP ${displayScore(method.crap)} exceeds its crap-allow ceiling ${method.ceiling} (${measured})`
      : `CRAP ${displayScore(method.crap)} reaches the limit ${limit} (${measured})`,
  };
}

/** @param {string} file */
const isProductionSource = (file) => file.endsWith('.cs') && !isGenerated(file);

/**
 * The limit is the first failing score; a crap-allow ceiling is the highest allowed score.
 * Both compare the unrounded score.
 * @param {ScoredMethod} m
 */
const breaches = (m) => (m.allowed ? m.crap > m.ceiling : m.crap >= m.ceiling);

/** @param {number} c */
const percent = (c) => `${(Math.round(c * 10000) / 100).toString()}%`;

/**
 * @typedef {{
 *   assembly: string, file: string, rawClass: string, rawMethod: string, signature: string,
 *   complexity: number, lines: Map<number, number>
 * }} RawMethod
 * @typedef {{ assembly: string, rawClass: string, file: string, method: XmlElement }} MethodSite
 *   a <method> with its package (assembly) name, its class name and the class's repo-relative file
 */

/**
 * @param {Report[]} reports
 * @param {string} repoRoot
 * @returns {RawMethod[]}
 */
function mergeReports(reports, repoRoot) {
  /** @type {Map<string, RawMethod>} */
  const merged = new Map();
  // Kept sequential, one report read, listed and merged before the next is read: an earlier
  // report's error must win over a later report that cannot be read.
  for (const report of reports) {
    for (const site of reportMethods(readReport(report), repoRoot)) {
      const entry = mergeMethod(merged, report, site);
      addLineHits(entry, site.method, report);
    }
  }
  // A method without sequence points has nothing to score.
  return [...merged.values()].filter((m) => m.lines.size > 0);
}

/**
 * The root of a Cobertura report; throws when the report cannot be read or is not Cobertura.
 * @param {Report} report
 * @returns {XmlElement}
 */
function readReport(report) {
  let root;
  try {
    root = parseXml(report.text);
  } catch (e) {
    throw new Error(`Coverage report ${report.path} cannot be read: ${errorMessage(e)}`);
  }
  if (root.name !== 'coverage') throw new Error(`Coverage report ${report.path} is not Cobertura (root <${root.name}>)`);
  return root;
}

/**
 * A report's <method>s in document order, each with its package, class and file. A class whose
 * file is outside the repo or generated is left out.
 * @param {XmlElement} root
 * @param {string} repoRoot
 * @returns {MethodSite[]}
 */
function reportMethods(root, repoRoot) {
  return childrenAlong(root, 'packages', 'package').flatMap((pkg) =>
    childrenAlong(pkg, 'classes', 'class').flatMap((cls) => classMethods(pkg, cls, repoRoot)),
  );
}

/**
 * @param {XmlElement} pkg
 * @param {XmlElement} cls
 * @param {string} repoRoot
 * @returns {MethodSite[]}
 */
function classMethods(pkg, cls, repoRoot) {
  const file = relativeTo(repoRoot, cls.attrs.filename ?? '');
  if (file === null || isGenerated(file)) return [];
  const assembly = pkg.attrs.name ?? '';
  const rawClass = cls.attrs.name ?? '';
  return childrenAlong(cls, 'methods', 'method').map((method) => ({ assembly, rawClass, file, method }));
}

/**
 * Merges a <method> into the running total and returns its entry: the same file, class, method
 * name and signature across reports is one entry, with the highest complexity seen. Throws on a
 * method without a numeric complexity.
 * @param {Map<string, RawMethod>} merged
 * @param {Report} report
 * @param {MethodSite} site
 * @returns {RawMethod}
 */
function mergeMethod(merged, report, { assembly, rawClass, file, method }) {
  const key = [file, rawClass, method.attrs.name, method.attrs.signature].join('\u0000');
  const complexity = Number(method.attrs.complexity);
  if (!Number.isFinite(complexity)) {
    throw new Error(`Coverage report ${report.path}: method ${method.attrs.name} has no complexity`);
  }
  let entry = merged.get(key);
  if (!entry) {
    entry = {
      assembly,
      file,
      rawClass,
      rawMethod: method.attrs.name ?? '',
      signature: method.attrs.signature ?? '',
      complexity,
      lines: new Map(),
    };
    merged.set(key, entry);
  }
  entry.complexity = Math.max(entry.complexity, complexity);
  return entry;
}

/**
 * Adds a <method>'s line hits to its merged entry; throws on a <line> without an integer
 * number or a numeric hit count.
 * @param {RawMethod} entry
 * @param {XmlElement} method
 * @param {Report} report
 */
function addLineHits(entry, method, report) {
  for (const line of childrenAlong(method, 'lines', 'line')) {
    const lineNumber = Number(line.attrs.number);
    const hits = Number(line.attrs.hits);
    if (!Number.isInteger(lineNumber) || !Number.isFinite(hits)) {
      throw new Error(`Coverage report ${report.path}: bad <line> in ${method.attrs.name}`);
    }
    entry.lines.set(lineNumber, (entry.lines.get(lineNumber) ?? 0) + hits);
  }
}

/**
 * The elements reached from `element` by following child names in order, in document order:
 * `childrenAlong(root, 'packages', 'package')` is every <package> of every <packages>.
 * @param {XmlElement} element
 * @param {...string} names
 * @returns {XmlElement[]}
 */
function childrenAlong(element, ...names) {
  return names.reduce((level, name) => level.flatMap((e) => childrenNamed(e, name)), [element]);
}

/**
 * @param {RawMethod} m
 * @param {number} limit
 * @returns {ScoredMethod}
 */
function score(m, limit) {
  const { className, method } = displayNames(m.rawClass, m.rawMethod);
  const numbers = [...m.lines.keys()];
  const covered = [...m.lines.values()].filter((h) => h > 0).length;
  const coverage = covered / m.lines.size;
  return {
    file: m.file,
    className,
    method,
    signature: m.signature,
    complexity: m.complexity,
    coverage,
    crap: crapScore(m.complexity, coverage),
    startLine: Math.min(...numbers),
    endLine: Math.max(...numbers),
    coveredLines: covered,
    totalLines: m.lines.size,
    ceiling: limit,
    allowed: false,
  };
}

/**
 * Compiler names to source names: an async/iterator state machine's MoveNext is its method; a
 * local function keeps its own name; a lambda is named after the method that holds it.
 * @param {string} rawClass
 * @param {string} rawMethod
 */
function displayNames(rawClass, rawMethod) {
  const segments = splitTypeName(rawClass);
  let method = rawMethod;
  // Walk out of compiler-generated nested classes: state machines and closure classes.
  while (segments.length > 1) {
    const last = /** @type {string} */ (segments.at(-1));
    const stateMachine = /^<(.+)>d(?:__\d+)?(?:<.*>)?$/.exec(last);
    if (stateMachine && method === 'MoveNext') {
      segments.pop();
      method = stateMachine[1];
      continue;
    }
    if (/^<>c(?:__DisplayClass[\d_]+)?(?:<.*>)?$/.test(last)) {
      segments.pop();
      continue;
    }
    break;
  }
  return { className: segments.join('.'), method: sourceMethodName(method) };
}

/**
 * @param {string} name
 * @returns {string}
 */
function sourceMethodName(name) {
  const local = /^<(.+?)>g__(.+?)\|[\d_]+$/.exec(name);
  if (local) return local[2];
  const lambda = /^<(.*)>b__([\d_]+)$/.exec(name);
  if (lambda) return `${sourceMethodName(lambda[1] || '?')} (lambda ${lambda[2]})`;
  const topLevel = /^<(.+)>\$$/.exec(name); // top-level statements: <Main>$
  if (topLevel) return topLevel[1];
  if (name === '.ctor') return 'ctor';
  if (name === '.cctor') return 'cctor';
  return name;
}

/**
 * Split a type name on dots that are not inside angle brackets.
 * @param {string} name
 */
function splitTypeName(name) {
  /** @type {string[]} */
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of name) {
    if (ch === '<') depth++;
    if (ch === '>') depth--;
    if (endsSegment(ch, depth, current)) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * A dot outside angle brackets ends the segment before it, when there is one; any other dot is
 * part of the name.
 * @param {string} ch
 * @param {number} depth how many angle brackets are open
 * @param {string} current the segment so far
 */
const endsSegment = (ch, depth, current) => ch === '.' && depth === 0 && current !== '';

const MARKER = /\/\/\s*crap-allow:(.*)$/;
const MARKER_BODY = /^\s*(\d+(?:\.\d+)?)(?:\s*(?:—|–|--|-|:)\s*|\s+)?(.*)$/;

/**
 * Every crap-allow marker in a file, read without coverage: its line, ceiling and reason, and its
 * problem when it gives no score or no reason. The audit lists them; the CRAP check binds them.
 * @param {string} file
 * @param {string} text
 * @returns {Omit<Marker, 'method'>[]}
 */
export function scanMarkers(file, text) {
  return text.split(/\r?\n/).flatMap((content, index) => {
    const m = MARKER.exec(content);
    if (!m) return [];
    const { ceiling, reason } = parseMarker(m[1]);
    const problem = formProblem(ceiling, reason);
    return [{ file, line: index + 1, ceiling, reason, ...(problem ? { problem } : {}) }];
  });
}

/**
 * Markers in a file, each bound to the first scored method that starts after it.
 * @param {string} file
 * @param {string} text
 * @param {ScoredMethod[]} methods sorted by start line; ceilings are set here
 * @returns {Marker[]}
 */
function readMarkers(file, text, methods) {
  return scanMarkers(file, text).map((scanned) => bindMarker(scanned, methods));
}

/**
 * A marker bound to the first scored method that starts after it. A sound marker sets that
 * method's ceiling; any other carries its problem.
 * @param {Omit<Marker, 'method'>} scanned
 * @param {ScoredMethod[]} methods sorted by start line
 * @returns {Marker}
 */
function bindMarker(scanned, methods) {
  const target = methods.find((x) => x.startLine > scanned.line) ?? null;
  /** @type {Marker} */
  const marker = { ...scanned, method: target?.method ?? null };
  if (marker.problem) return marker;
  if (!target) marker.problem = 'crap-allow marker is not followed by any scored method';
  else allowUpTo(target, /** @type {number} */ (marker.ceiling));
  return marker;
}

/**
 * @param {string} text what follows `crap-allow:`
 * @returns {{ ceiling: number | null, reason: string }}
 */
function parseMarker(text) {
  const body = MARKER_BODY.exec(text);
  if (!body) return { ceiling: null, reason: text.trim() };
  return { ceiling: Number(body[1]), reason: body[2].trim() };
}

/**
 * What a marker's text lacks: a score or a reason; undefined when it has both.
 * @param {number | null} ceiling
 * @param {string} reason
 */
function formProblem(ceiling, reason) {
  if (ceiling === null) return 'crap-allow marker has no score: use // crap-allow: <score> — <reason>';
  if (!reason) return 'crap-allow marker gives no reason: use // crap-allow: <score> — <reason>';
  return undefined;
}

/**
 * @param {ScoredMethod} method
 * @param {number} ceiling
 */
function allowUpTo(method, ceiling) {
  method.ceiling = ceiling;
  method.allowed = true;
}

/**
 * @param {ScoredMethod} method
 * @param {FileChange | undefined} change
 */
function overlaps(method, change) {
  if (change === undefined) return false;
  if (change === 'all') return true;
  return change.some((line) => line >= method.startLine && line <= method.endLine);
}

/** @param {string} file */
const isGenerated = (file) => /\.g(?:\.i)?\.cs$/i.test(file) || /(^|\/)(obj|bin)\//i.test(file);

/** @param {string} glob */
function globToRegExp(glob) {
  return new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
}

/**
 * Repo-relative, forward-slash path of a Cobertura filename; null when outside the repo.
 * Windows paths compare case-insensitively.
 * @param {string} root
 * @param {string} file
 */
export function relativeTo(root, file) {
  const norm = (/** @type {string} */ p) => p.replaceAll('\\', '/').replace(/\/+$/, '');
  const r = norm(root);
  const f = norm(file);
  const insensitive = /^[a-zA-Z]:\//.test(r);
  const prefix = `${r}/`;
  const head = f.slice(0, prefix.length);
  if (insensitive ? head.toLowerCase() !== prefix.toLowerCase() : head !== prefix) return null;
  return f.slice(prefix.length);
}
