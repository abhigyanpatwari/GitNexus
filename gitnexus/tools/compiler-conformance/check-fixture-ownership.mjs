import { pythonFixtureRule } from './python/fixture-ownership.mjs';
import { rustFixtureRule } from './rust/fixture-ownership.mjs';
import { compareCodeUnits } from './compare.mjs';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';
import traverse from '@babel/traverse';
import { isFunction } from '@babel/types';

const twoPathFsCalls = new Set([
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'rename',
  'renameSync',
]);
const fsCalls = new Set([
  'readFile',
  'readFileSync',
  'writeFile',
  'writeFileSync',
  'appendFile',
  'appendFileSync',
  ...twoPathFsCalls,
  'createReadStream',
  'createWriteStream',
]);
const projectReaders = new Set([
  'runPipelineFromRepo',
  'runFullAnalysis',
  'useFixture',
  'writeFixtureRepo',
]);
const renameFixtureWriters = new Set(['fixture', 'expectRename']);
// Only split resolution suites opt their remaining integration rows into these checks.
// A graph API test can legitimately name e.g. a TypeScript file as metadata.
const sharedResolutionSuites = new Set(
  globSync('*/test/resolution/*.test.ts', { cwd: import.meta.dirname }).map((file) =>
    path.basename(file),
  ),
);

function resolutionFixtureRule(label, extensions, projectPaths, source, independentSuites) {
  return {
    label,
    extensions,
    projectPaths,
    source,
    independentSuites,
    resolutionRows: true,
    inlineSuites: /(?:^|\/)integration\/resolvers\//,
    limitProjectMapsToInlineSuites: true,
    integrationOnly: true,
  };
}

const cDirective = /#\s*(?:include|define)\b/;
const cProject = /(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/c-[^/]+/;
const cppProject = /(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/cpp-[^/]+/;

const objectiveCProject =
  /(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/(?:objective-c|objc)-[^/]+/;

// Three providers accept .h. An explicit project or suite identifies its
// owner. For a standalone header follow the shared language detector.
function headerOwner(file, suite) {
  const normalized = file.replaceAll('\\', '/');
  if (cProject.test(normalized)) return 'c';
  if (cppProject.test(normalized)) return 'cpp';
  if (objectiveCProject.test(normalized) || /^(?:objective-c|objc)[.-]/.test(suite))
    return 'objective-c';
  return /^c[.-]/.test(suite) ? 'c' : 'cpp';
}

const rules = new Map([
  [
    'javascript',
    resolutionFixtureRule(
      'JavaScript',
      ['.js', '.jsx', '.mjs', '.cjs'],
      [
        /(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/(?:js|javascript)-[^/]+/,
        /(?:^|\/)lang-resolution\/(?:member-call-producer|parameter-producer)(?:\/|$)/,
      ],
      /\b(?:import\s*["']|(?:class|import|export|let|const|var|function)\s+[\p{L}_$*{]|module\.exports\b|require\s*\()/u,
      // Route tests exercise HTTP discovery. The worker recovery test injects
      // a provider failure into the unbundled worker, outside compiler runs.
      new Set([
        'dangling-owner-edges.test.ts',
        'express-routes.test.ts',
        'fetch-wrapper-persistence.test.ts',
        'sendbeacon-websocket-routes.test.ts',
      ]),
    ),
  ],
  [
    'php',
    resolutionFixtureRule(
      'PHP',
      ['.php'],
      [/(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/php-[^/]+/],
      /<\?php\b|\b(?:namespace|class|trait|interface|function|enum)\s+[\p{L}_]/u,
    ),
  ],
  [
    'ruby',
    {
      ...resolutionFixtureRule(
        'Ruby',
        ['.rb'],
        [/(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/(?:ruby|rb)-[^/]+/],
        [
          /\b(?:class|module|def|require(?:_relative)?|include|attr_(?:reader|writer|accessor))\s+/,
          /\b(?:lambda|proc)\s*[{(]/,
          // A graph edge also contains ->. Look for a parameter list or a block.
          /->[ \t]*(?:[{(]|do\b)/,
          /->[ \t]*[\p{L}_*&][^#;{}\r\n>]*(?:\{|[ \t]do\b)/u,
        ],
      ),
      inlineSuites: /(?:^|\/)integration\/(?:resolvers\/|field-info-worker-metadata\.test\.ts$)/,
      captureMethod: 'emitRubyScopeCaptures',
    },
  ],
  [
    'r',
    {
      ...resolutionFixtureRule(
        'R',
        ['.R', '.r'],
        [/(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/r-[^/]+/],
        /<-|::|\b(?:function|library|require|source|setClass|setMethod|setRefClass|R6Class)\s*\(/,
      ),
      indirectProjects: new Set(
        globSync('r-*', { cwd: new URL('../../test/fixtures/lang-resolution/', import.meta.url) }),
      ),
    },
  ],
  [
    'typescript',
    resolutionFixtureRule(
      'TypeScript',
      ['.ts', '.tsx', '.mts', '.cts'],
      [
        /(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/(?:typescript|ts|tsx)-[^/]+/,
        /(?:^|\/)lang-resolution\/nuxt-auto-imports(?:\/|$)/,
      ],
      /\b(?:import\s*["']|(?:class|type|interface|enum|import|export|let|const|var|function|namespace)\s+[\p{L}_$*{])/u,
      // The application code supplies HTTP endpoints for these product tests.
      new Set([
        'express-routes.test.ts',
        'fetch-wrapper-consumers.test.ts',
        'sendbeacon-websocket-routes.test.ts',
        'fetch-wrapper-persistence.test.ts',
      ]),
    ),
  ],
  [
    'c',
    resolutionFixtureRule(
      'C',
      ['.c', '.h'],
      [cProject],
      [cDirective, /\b(?:struct|union|typedef|int|void|static|extern|enum)\s+[\w*{]/],
    ),
  ],
  [
    'cpp',
    resolutionFixtureRule(
      'C++',
      ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx', '.h'],
      [cppProject],
      [
        cDirective,
        /\b(?:namespace|class|struct|union|typedef|using|auto|int|void|static|extern|enum)\s+[\w*{]|\btemplate\s*</,
      ],
    ),
  ],
  [
    'csharp',
    resolutionFixtureRule(
      'C#',
      ['.cs'],
      [/(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/csharp-[^/]+/],
      /\b(?:class|record|struct|enum|using|namespace|interface|delegate|static|void)\s+[\p{L}_@]/u,
    ),
  ],
  [
    'kotlin',
    resolutionFixtureRule(
      'Kotlin',
      ['.kt', '.kts'],
      [/(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/kotlin-[^/]+/],
      /\b(?:package|import|fun|class|interface|object|val|var|typealias)\s+[\p{L}_`<]/u,
    ),
  ],
  [
    'dart',
    resolutionFixtureRule(
      'Dart',
      ['.dart'],
      [/(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/dart-[^/]+/],
      [
        /\b(?:class|enum|mixin|extension|typedef|library|import|export|part|void|final|var|const|external)\s+[\p{L}_$'"]/u,
        // Return types vary. Recognize a body after a parameter list or getter name.
        /(?:\)|\bget\s+[$_\p{ID_Start}][$\p{ID_Continue}]*)\s*(?:(?:async|sync)\*?\s*)?(?:=>|\{)/u,
      ],
    ),
  ],
  [
    'objective-c',
    resolutionFixtureRule(
      'Objective-C',
      ['.m', '.mm', '.h'],
      [objectiveCProject],
      [
        cDirective,
        /#\s*import\b|@(?:interface|implementation|class|protocol|property)\b|\b(?:struct|typedef|int|void)\s+[\w*{]/,
        // A C-style function can be the only declaration in an Objective-C unit.
        /\b[A-Za-z_]\w*[\s*]+[A-Za-z_]\w*\s*\([^(){};]*\)\s*[{;]/,
      ],
    ),
  ],
  [
    'swift',
    resolutionFixtureRule(
      'Swift',
      ['.swift'],
      [/(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/swift-[^/]+/],
      /\b(?:class|struct|func|protocol|extension|actor|let|var|enum|import)\s+[\p{L}_]/u,
    ),
  ],
  [
    'java',
    {
      label: 'Java',
      resolutionRows: true,
      extension: '.java',
      mentionsFixture: /java|FIXTURES/i,
      projectPaths: [
        /(?:^|\/)(?:compiler-conformance\/java-[^/]+|java-resolution\/[^/]+)(?:\/|$)/,
        /(?:^|\/)fixtures(?:\/[^/]+)*\/java(?:-[^/]+)?(?:\/|$)/,
      ],
      source: /\b(?:class|interface|enum|record)\s+[\p{L}$_]|\b(?:package|import)\s+[\w.$]+\s*;/u,
    },
  ],
  [
    'go',
    {
      label: 'Go',
      resolutionRows: true,
      extension: '.go',
      mentionsFixture: /\bgo\b|FIXTURES/i,
      projectPaths: [
        /(?:^|\/)(?:compiler-conformance|lang-resolution|cross-file-binding)\/go-[^/]+(?:\/|$)/,
      ],
      source: /\bpackage\s+[\p{L}_]/u,
      inlineSuites: /(?:^|\/)integration\/(?:resolvers\/|go[-.])/,
    },
  ],
  ['python', pythonFixtureRule],
  ['rust', rustFixtureRule],
]);
const fixtureRoots = new Map([
  ['FIXTURES', 'fixtures/lang-resolution'],
  ['CROSS_FILE_FIXTURES', 'fixtures/cross-file-binding'],
]);
const fsModule = /^(?:node:)?fs(?:\/promises)?$/;
const pathModule = /^(?:node:)?path(?:\/posix|\/win32)?$/;

function children(node) {
  return Object.values(node)
    .flatMap((value) => (Array.isArray(value) ? value : [value]))
    .filter((child) => child && typeof child === 'object' && typeof child.type === 'string');
}

function nameOf(node) {
  return node?.name ?? node?.value;
}

function literalIdentifier(node, bindings, seen) {
  if (seen.has(node.name)) return '*';
  const binding = bindingFor(bindings, node);
  if (binding?.path)
    return literal(binding.path.node, binding.path.scope, new Set([...seen, node.name]));
  const name = binding ? nameOf(binding.imported) : node.name;
  return fixtureRoots.get(name) ?? '*';
}

function literal(node, bindings, seen = new Set()) {
  if (!node) return '';
  switch (node.type) {
    case 'StringLiteral':
      return node.value;
    case 'TemplateLiteral':
      return node.quasis
        .map(
          (q, i) =>
            q.value.cooked +
            (i < node.expressions.length
              ? literal(node.expressions[i], bindings, seen) || '*'
              : ''),
        )
        .join('');
    case 'Identifier':
      return literalIdentifier(node, bindings, seen);
    case 'TSAsExpression':
    case 'TSSatisfiesExpression':
    case 'TSNonNullExpression':
      return literal(node.expression, bindings, seen);
    case 'BinaryExpression':
      return node.operator === '+'
        ? literal(node.left, bindings, seen) + literal(node.right, bindings, seen)
        : '';
    case 'NewExpression':
      return nameOf(node.callee) === 'URL' ? literal(node.arguments[0], bindings, seen) : '';
    case 'CallExpression': {
      const op = nodePathExport(node.callee, bindings);
      if (typeof op === 'function') {
        const parts = node.arguments.map((n) => literal(n, bindings, seen));
        // The scanner's working directory supplies no evidence about the test's paths.
        if (op === path.posix.resolve || op === path.win32.resolve) return op('/', ...parts);
        return op(...parts);
      }
      const method =
        nameOf(node.callee.property) ?? nameOf(bindingFor(bindings, node.callee)?.imported);
      if (method === 'fileURLToPath' || node.callee.name === 'fileURLToPath')
        return literal(node.arguments[0], bindings, seen);
      return '';
    }
    default:
      return '';
  }
}

function sourceMapFixture(node, bindings, matchesFile, seen = new Set()) {
  if (!node) return '';
  if (node.type === 'Identifier' && !seen.has(node.name)) {
    const init = bindingFor(bindings, node)?.path;
    return init
      ? sourceMapFixture(init.node, init.scope, matchesFile, new Set([...seen, node.name]))
      : '';
  }
  if (node.type === 'TSAsExpression' || node.type === 'TSSatisfiesExpression')
    return sourceMapFixture(node.expression, bindings, matchesFile, seen);
  if (node.type !== 'ObjectExpression') return '';
  for (const property of node.properties) {
    const match = sourceProperty(property, bindings, matchesFile, seen);
    if (match) return match;
  }
  return '';
}

function sourceProperty(property, bindings, matchesFile, seen) {
  if (property.type === 'SpreadElement')
    return sourceMapFixture(property.argument, bindings, matchesFile, seen);
  const key = property.computed ? literal(property.key, bindings) : nameOf(property.key);
  return matchesFile(key) ? key : '';
}

function requiredModule(node, scope) {
  if (
    node?.type === 'CallExpression' &&
    node.callee.type === 'Identifier' &&
    node.callee.name === 'require' &&
    !scope.getBinding('require') &&
    node.arguments.length === 1 &&
    node.arguments[0].type === 'StringLiteral'
  )
    return { module: node.arguments[0].value };
  if (node?.type !== 'MemberExpression') return undefined;
  const owner = requiredModule(node.object, scope);
  if (!owner || owner.imported) return undefined;
  const imported = node.property;
  if (node.computed && imported.type !== 'StringLiteral') return undefined;
  const name = nameOf(imported);
  if ((name === 'posix' || name === 'win32') && pathModule.test(owner.module))
    return { module: 'node:path/' + name };
  return name === 'promises' && /^(?:node:)?fs$/.test(owner.module)
    ? { module: owner.module + '/promises' }
    : { module: owner.module, imported };
}

function directAssignmentValue(write, read) {
  if (
    !write.isAssignmentExpression({ operator: '=' }) ||
    !write.get('left').isIdentifier({ name: read.node.name })
  )
    return undefined;
  const statement = write.parentPath;
  const block = statement.parentPath;
  return statement.isExpressionStatement() &&
    (block.isBlockStatement() || block.isProgram()) &&
    block.isAncestor(read)
    ? write.get('right')
    : undefined;
}

// A write after a read can reach that read on the next loop iteration.
function mayReadPreviousIteration(read, latest, writes) {
  for (const loop of read.getAncestry().filter((path) => path.isLoop())) {
    if (latest && loop.isAncestor(latest)) continue;
    if (writes.some((write) => loop.isAncestor(write))) return true;
  }
  return false;
}

// A mutable binding has a known value after a direct assignment in a block
// enclosing the read. Writes behind a branch or in another function can make
// the value uncertain. Never substitute the initializer for an uncertain read.
function valueAtReference(binding, node) {
  const initial = binding.path.get('init');
  if (binding.constant) return initial;
  const read = binding.referencePaths.find((ref) => ref.node === node);
  if (!read) return undefined;
  const fn = read.getFunctionParent()?.node;
  if (fn !== binding.path.getFunctionParent()?.node) return undefined;
  let latest;
  for (const write of binding.constantViolations) {
    if (write.getFunctionParent()?.node !== fn) return undefined;
    if (write.node.end <= node.start && write.node.end > (latest?.node.end ?? -1)) latest = write;
  }
  if (mayReadPreviousIteration(read, latest, binding.constantViolations)) return undefined;
  return latest ? directAssignmentValue(latest, read) : initial;
}

function bindingFor(scope, identifier) {
  const name = identifier?.name;
  const binding = name && scope.getBinding(name);
  if (!binding) return undefined;
  const declaration = binding.path;
  if (declaration.parentPath.isImportDeclaration())
    return { module: declaration.parent.source.value, imported: declaration.node.imported };
  if (declaration.isFunctionDeclaration()) return { path: declaration };
  if (!declaration.isVariableDeclarator()) return {};
  const { id, init } = declaration.node;
  const value = valueAtReference(binding, identifier);
  if (!value?.node) return {};
  const required = requiredModule(value.node, value.scope);
  if (value.node !== init || id.type === 'Identifier') return required ?? { path: value };
  if (id.type !== 'ObjectPattern') return {};
  const imported = id.properties.find((property) => nameOf(property.value) === name)?.key;
  if (!imported) return {};
  if (required && !required.imported) return { module: required.module, imported };
  return fixtureHelper(init, value.scope, nameOf(imported));
}

function callableFactory(node, scope, method) {
  if (method !== 'runSource') return false;
  if (node?.type !== 'CallExpression' || node.callee.type !== 'Identifier') return false;
  const name = node.callee.name;
  const declaration = scope.getBinding(name)?.path;
  if (!declaration) return name === 'createCallableFixtures';
  return (
    declaration.isImportSpecifier() &&
    nameOf(declaration.node.imported) === 'createCallableFixtures'
  );
}

function fixtureHelper(init, scope, method) {
  const factory = nameOf(init?.callee);
  if (factory === 'createWorkerFixtures') return { writesFixture: true };
  if (factory === 'createRenameFixtureHelpers')
    return { writesFixture: renameFixtureWriters.has(method) };
  if (callableFactory(init, scope, method)) return { writesSource: true };
  return {};
}

// Follow local fixture writers only when their implementation reaches real I/O.
function writesFiles(binding, mocked, seen = new Set()) {
  if (binding?.writesFixture) return true;
  const definition = binding?.path;
  if (!definition?.isFunction() || seen.has(definition.node)) return false;
  seen.add(definition.node);
  let writes = false;
  definition.traverse({
    CallExpression(call) {
      const {
        binding: resolved,
        method,
        actualFs,
        identifier,
      } = fixtureCall(call.node, call.scope, mocked);
      if (
        (actualFs && fsCalls.has(method)) ||
        (projectReaders.has(method) && (!resolved || resolved.module)) ||
        (identifier && writesFiles(resolved, mocked, seen))
      ) {
        writes = true;
        call.stop();
      }
    },
  });
  return writes;
}

function fixtureRow(node, parent, bindings, policy) {
  if (parent?.type !== 'ObjectExpression') return undefined;
  const key = nameOf(node.key);
  if (key !== 'file' && key !== 'path' && key !== 'extension') return undefined;
  const value = literal(node.value, bindings);
  const file = key === 'extension' ? 'main.' + value : value;
  if (!policy.sourceFile(file)) return undefined;
  const source = parent.properties.find(
    (entry) => entry.type === 'ObjectProperty' && ['content', 'source'].includes(nameOf(entry.key)),
  );
  return source && policy.matchesSource(literal(source.value, bindings)) ? file : undefined;
}

function sourcePair(filename, source, bindings, policy, prefix = '') {
  const file = prefix + literal(filename, bindings);
  return policy.sourceFile(file) && policy.matchesSource(literal(source, bindings))
    ? file
    : undefined;
}

// Table-driven tests may build a file map with a computed key in the callback.
// Check adjacent filename and source columns while both are still literals.
function tupleFixture(elements, bindings, policy) {
  for (let i = 0; i + 1 < elements.length; i++) {
    const file = sourcePair(elements[i], elements[i + 1], bindings, policy);
    if (file) return file;
  }
  return undefined;
}

function virtualSource(node, parent, bindings, policy) {
  if (node.type === 'ArrayExpression' && policy.resolutionRows)
    return tupleFixture(node.elements, bindings, policy);
  if (node.type !== 'ObjectProperty') return undefined;
  const row =
    (policy.resolutionRows || nameOf(node.key) === 'extension') &&
    fixtureRow(node, parent, bindings, policy);
  if (row) return row;
  const key = node.computed ? literal(node.key, bindings) : nameOf(node.key);
  const value = node.value;
  const languageRow =
    key === policy.id &&
    value.type === 'ArrayExpression' &&
    literal(value.elements[0], bindings) === policy.id;
  if (!languageRow && !policy.sourceFile(key)) return undefined;
  const source = literal(languageRow ? value.elements[1] : value, bindings);
  return policy.matchesSource(source) ? key : undefined;
}

function stubExports(node) {
  if (node?.type === 'CallExpression')
    return (
      nameOf(node.callee.object) === 'vi' &&
      nameOf(node.callee.property) === 'fn' &&
      node.arguments.length === 0
    );
  return (
    node?.type === 'ObjectExpression' &&
    node.properties.every(
      (property) => property.type === 'ObjectProperty' && stubExports(property.value),
    )
  );
}

function completeFsMock(factory) {
  if (!factory) return true;
  if (!isFunction(factory)) return false;
  const body = factory.body;
  if (body.type !== 'BlockStatement') return stubExports(body);
  return (
    body.body.length === 1 &&
    body.body[0].type === 'ReturnStatement' &&
    stubExports(body.body[0].argument)
  );
}

function callableBinding(scope, identifier) {
  let binding = bindingFor(scope, identifier);
  const seen = new Set();
  while (binding?.path?.isIdentifier() && !seen.has(binding.path.node)) {
    const alias = binding.path;
    seen.add(alias.node);
    identifier = alias.node;
    binding = bindingFor(alias.scope, identifier);
  }
  return { name: identifier?.name, binding };
}

function pathMember(api, name) {
  if (!api || typeof api === 'function') return undefined;
  if (name === 'join' || name === 'resolve' || name === 'posix' || name === 'win32')
    return api[name];
  return undefined;
}

// Resolve only the Node path exports used to construct fixture paths.
function nodePathExport(node, scope, seen = new Set()) {
  if (!node || seen.has(node)) return undefined;
  if (node.type === 'MemberExpression') {
    if (node.computed && node.property.type !== 'StringLiteral') return undefined;
    return pathMember(nodePathExport(node.object, scope, seen), nameOf(node.property));
  }
  const binding =
    node.type === 'Identifier' ? bindingFor(scope, node) : requiredModule(node, scope);
  if (binding?.path) {
    seen.add(node);
    return nodePathExport(binding.path.node, binding.path.scope, seen);
  }
  if (!pathModule.test(binding?.module ?? '')) return undefined;
  const flavor = binding.module.split('/')[1];
  const api = flavor ? path[flavor] : path;
  return binding.imported ? pathMember(api, nameOf(binding.imported)) : api;
}

function fixtureCall(node, bindings, mocked) {
  const callee = node.callee;
  const identifier = callee.type === 'Identifier';
  let owner = callee.object;
  if (nameOf(owner?.property) === 'promises') owner = owner.object;
  const target = callableBinding(bindings, identifier ? callee : owner);
  const binding = target.binding ?? requiredModule(owner, bindings);
  const method = identifier ? (nameOf(binding?.imported) ?? target.name) : nameOf(callee.property);
  const actualFs =
    fsModule.test(binding?.module ?? '') && !mocked.has(binding.module.replace(/^node:/, ''));
  const isProject = projectReaders.has(method) && identifier && (!binding || binding.module);
  const explicitProjectPath =
    (node.type === 'NewExpression' && method === 'URL') ||
    typeof nodePathExport(callee, bindings) === 'function';
  return { binding, method, identifier, actualFs, isProject, explicitProjectPath };
}

function projectFromTable(call, method, bindings, projects) {
  if (nameOf(call?.callee?.object) !== 'Object' || nameOf(call.callee.property) !== method)
    return '';
  const table = bindingFor(bindings, call.arguments[0])?.path?.node;
  if (table?.type !== 'ObjectExpression') return '';
  return table.properties.map((row) => nameOf(row.key)).find((key) => projects.has(key));
}

function projectFromArgument(reference, projects) {
  const call = reference.parent;
  if (call.type !== 'CallExpression') return '';
  if (call.callee === reference.node) return literal(call.arguments[0], reference.scope);
  if (nameOf(call.callee.property) === 'map' && call.arguments[0] === reference.node)
    return projectFromTable(call.callee.object, 'keys', reference.scope, projects);
  return '';
}

// Trace the parameter in path.join(FIXTURES, name) back to the helper
// argument or it.each table. A project name elsewhere can be graph metadata.
function indirectProject(node, bindings, projects) {
  const argument = node.arguments?.at(-1);
  if (argument?.type !== 'Identifier') return '';
  const parameter = bindings.getBinding(argument.name);
  const fn = parameter?.path.getFunctionParent();
  if (!fn || fn.node.params[0] !== parameter.identifier) return '';
  const factory = fn.parent.callee;
  if (nameOf(factory?.callee?.property) === 'each')
    return projectFromTable(factory.arguments[0], 'entries', fn.parentPath.scope, projects);
  const name = fn.node.id?.name ?? fn.parent.id?.name;
  const helper = name && fn.parentPath.scope.getBinding(name);
  for (const reference of helper?.referencePaths ?? []) {
    const project = projectFromArgument(reference, projects);
    if (projects.has(project)) return project;
  }
  return '';
}

function fixturePathArgument(paths, bindings, actualFs, policy) {
  for (const arg of paths) {
    const candidate = literal(arg, bindings).replaceAll('\\', '/');
    if (policy.ownsProject(candidate) || (actualFs && policy.sourceFile(candidate)))
      return candidate;
    if (policy.indirectProjects && candidate === 'fixtures/lang-resolution/*') {
      const project = indirectProject(arg, bindings, policy.indirectProjects);
      if (project) return 'fixtures/lang-resolution/' + project;
    }
  }
  return '';
}

function resolutionArgument(method, args, bindings, policy) {
  if (method === 'runFixture') {
    const project = literal(args[0], bindings);
    if (policy.ownsProject('lang-resolution/' + project)) return project;
  }
  if (method === 'parseAndExtractMethods') return sourcePair(args[3], args[1], bindings, policy);
  if (policy.captureMethod && method === policy.captureMethod)
    return sourcePair(args[1], args[0], bindings, policy);
  if (method === 'resolveImportTarget') {
    const from = literal(args[1], bindings);
    if (policy.sourceFile(from)) return from;
  }
  return '';
}

function fixtureArgument(
  node,
  bindings,
  { method, actualFs, isProject, explicitProjectPath },
  policy,
) {
  if ((actualFs && fsCalls.has(method)) || isProject || explicitProjectPath) {
    const count = twoPathFsCalls.has(method) ? 2 : 1;
    const paths = explicitProjectPath ? [node] : node.arguments.slice(0, count);
    const fixture = fixturePathArgument(paths, bindings, actualFs, policy);
    if (fixture) return fixture;
  }
  if (isProject && (method === 'useFixture' || method === 'writeFixtureRepo'))
    return sourceMapFixture(node.arguments[1], bindings, policy.projectFile);
  return policy.resolutionRows ? resolutionArgument(method, node.arguments, bindings, policy) : '';
}

function writesCallableSource(node, bindings, { identifier, binding, method }) {
  if (identifier) return binding?.writesSource;
  const owner = binding?.path;
  return callableFactory(owner?.node ?? node.callee.object, owner?.scope ?? bindings, method);
}

function writtenFixture(node, bindings, call, mocked, policy) {
  if (writesCallableSource(node, bindings, call))
    return sourcePair(node.arguments[0], node.arguments[1], bindings, policy, 'main.');
  const { identifier, binding } = call;
  if (!identifier || !binding) return '';
  for (const arg of node.arguments) {
    const candidate = (
      sourceMapFixture(arg, bindings, policy.sourceFile) || literal(arg, bindings)
    ).replaceAll('\\', '/');
    if (
      (policy.sourceFile(candidate) || policy.ownsProject(candidate)) &&
      writesFiles(binding, mocked)
    )
      return candidate;
  }
  return '';
}

function parseSuite(source, filename) {
  return parse(source, {
    sourceType: 'unambiguous',
    plugins: ['typescript', ...(filename.endsWith('x') ? ['jsx'] : [])],
  });
}

/** Check compiler-owned project paths throughout Vitest and source maps in the migrated suites. */
export function fixtureUses(
  provider,
  source,
  filename = 'suite.test.ts',
  readTree = () => parseSuite(source, filename),
) {
  const rule = rules.get(provider);
  if (!rule) throw new Error('Unknown fixture owner: ' + provider);
  const suite = filename.replaceAll('\\', '/');
  const basename = path.posix.basename(suite);
  const integration = /(?:^|\/)integration\//.test(suite);
  if (rule.integrationOnly && !integration) return [];
  if (rule.mentionsFixture && !rule.mentionsFixture.test(source)) return [];
  const sharedSuite = rule.resolutionRows && integration && sharedResolutionSuites.has(basename);
  const inspectInline =
    ((rule.inlineSuites?.test(suite) ?? true) || sharedSuite) &&
    !rule.independentSuites?.has(basename);
  const extensions = rule.extensions ?? [rule.extension];
  const projectFile = (value) =>
    typeof value === 'string' &&
    extensions.some((suffix) => value.endsWith(suffix)) &&
    (!value.endsWith('.h') || headerOwner(value, basename) === provider);
  const sourceFile = (value) => inspectInline && projectFile(value);
  const sources = [rule.source].flat();
  const policy = {
    ...rule,
    matchesSource: (text) => sources.some((pattern) => pattern.test(text)),
    id: provider,
    ownsProject:
      rule.ownsProject ??
      ((candidate) => rule.projectPaths.some((pattern) => pattern.test(candidate))),
    projectFile: rule.limitProjectMapsToInlineSuites ? sourceFile : projectFile,
    sourceFile,
  };
  const tree = readTree();
  const findings = [];
  const inlineSources = [];
  const mocked = new Set();
  function findMocks(node) {
    if (
      node.type === 'CallExpression' &&
      nameOf(node.callee.object) === 'vi' &&
      nameOf(node.callee.property) === 'mock'
    ) {
      const spec = node.arguments[0]?.value;
      if (typeof spec === 'string' && fsModule.test(spec) && completeFsMock(node.arguments[1]))
        mocked.add(spec.replace(/^node:/, ''));
    }
    for (const child of children(node)) findMocks(child);
  }
  findMocks(tree.program);
  function visit({ node, parent, scope: bindings }) {
    const virtual = inspectInline && virtualSource(node, parent, bindings, policy);
    if (virtual)
      inlineSources.push({
        line: node.loc.start.line,
        method: `inline ${rule.label} source`,
        path: virtual,
      });
    if (node.type !== 'CallExpression' && node.type !== 'NewExpression') return;
    const call = fixtureCall(node, bindings, mocked);
    const match =
      fixtureArgument(node, bindings, call, policy) ||
      writtenFixture(node, bindings, call, mocked, policy);
    if (match) findings.push({ line: node.loc.start.line, method: call.method, path: match });
  }
  traverse(tree, { 'ObjectProperty|ArrayExpression|CallExpression|NewExpression': visit });
  const reportedPaths = new Set(findings.map((issue) => issue.path));
  return [...findings, ...inlineSources.filter((issue) => !reportedPaths.has(issue.path))];
}

function checkFixtures(owner) {
  const providers = owner === '--all' ? [...rules.keys()] : [owner];
  if (!providers.every((provider) => rules.has(provider)))
    throw new Error('Specify a fixture owner: ' + [...rules.keys(), '--all'].join(', '));
  const root = fileURLToPath(new URL('../../test/', import.meta.url));
  const findings = [];
  for (const file of globSync('**/*.{test,spec}.{ts,tsx,js,jsx,mts,mjs,cts,cjs}', { cwd: root })) {
    const source = readFileSync(path.join(root, file), 'utf8');
    // Share a single parse across owners and skip parsing when no rule applies.
    let tree;
    const readTree = () => (tree ??= parseSuite(source, file));
    for (const provider of providers) {
      for (const issue of fixtureUses(provider, source, file, readTree))
        findings.push(
          file +
            ':' +
            issue.line +
            ' ' +
            rules.get(provider).label +
            ' ' +
            issue.method +
            ' ' +
            issue.path,
        );
    }
  }
  if (findings.length) {
    findings.sort(compareCodeUnits);
    console.error('Run source fixtures in compiler conformance:\n' + findings.join('\n'));
    process.exitCode = 1;
  } else console.log(`${providers.join(', ')} fixture ownership passed`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href)
  checkFixtures(process.argv[2]);
