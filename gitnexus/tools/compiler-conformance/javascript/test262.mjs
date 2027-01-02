import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { globSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from '@babel/parser';
import { load } from 'js-yaml';
import { getProvider } from '../../../dist/core/ingestion/languages/index.js';
import { decodeIdentifierEscapes } from '../../../dist/core/ingestion/utils/ecmascript-literals.js';
import { createTreeReleaser } from '../../../dist/core/tree-sitter/native-tree-release.js';
import { createParserForLanguage } from '../../../dist/core/tree-sitter/parser-loader.js';
import { compareCodeUnits } from '../compare.mjs';
import { observeProgram, recordSyntax, syntaxInventory } from '../native/syntax.mjs';

// A malformed negative must not become a positive grammar example.
function metadataFor(source, file) {
  const metadata = /\/\*---([\s\S]*?)---\*\//.exec(source);
  assert.ok(metadata, 'Missing Test262 metadata in ' + file);
  const data = load(metadata[1]);
  const invalid = 'Invalid Test262 metadata in ' + file;
  assert.ok(data && typeof data === 'object' && !Array.isArray(data), invalid);
  const { flags = [], features = [], negative, esid } = data;
  for (const tags of [flags, features])
    assert.ok(Array.isArray(tags) && tags.every((tag) => typeof tag === 'string'), invalid);
  if (flags.includes('onlyStrict'))
    assert.ok(!flags.includes('raw') && !flags.includes('noStrict'), invalid);
  if (negative !== undefined) {
    assert.ok(['parse', 'resolution', 'runtime'].includes(negative?.phase), invalid);
    assert.ok(typeof negative.type === 'string' && negative.type.trim(), invalid);
  }
  return { flags, features, negative, esid };
}

// See Test262 INTERPRETING.md. A module is already strict. Raw tests are never rewritten.
function modes(flags) {
  if (flags.includes('module')) return ['module'];
  if (flags.includes('onlyStrict')) return ['strict'];
  if (flags.includes('raw') || flags.includes('noStrict')) return ['script'];
  return ['script', 'strict'];
}

const strictPrefix = '"use strict";\n';
const contextual = new Set(['await', 'yield', 'of']);
const babelKinds = new Map([
  ['CallExpression', 'call'],
  ['OptionalCallExpression', 'call'],
  ['ImportExpression', 'call'],
  ['TaggedTemplateExpression', 'tag'],
  ['NewExpression', 'new'],
  ['ThisExpression', 'this'],
  ['Super', 'super'],
  ['MetaProperty', 'meta'],
  ['AwaitExpression', 'awaitExpression'],
  ['RestElement', 'rest'],
  ['SpreadElement', 'spread'],
  ['ObjectExpression', 'object'],
  ['ArrayExpression', 'array'],
]);

function span(kind, start, end, prefix) {
  return kind + '@' + (start - prefix) + '..' + (end - prefix);
}

// Identify the member's source key and role without resolving its runtime value.
function memberKind(owner, kind, privateKey, { computed, static: isStatic, async, generator }) {
  return [
    owner,
    isStatic && 'static',
    privateKey && 'private',
    computed && 'computed',
    async && 'async',
    generator && 'generator',
    kind,
  ]
    .filter(Boolean)
    .join('.');
}

// Babel can report the same token as both key and value of a shorthand.
// Deduplicate contextual names only. Keep each call and each binding role.
function babelSites(program, prefix) {
  const pending = [program];
  const names = new Set();
  const sites = [];
  const add = (kind, node) => sites.push(span(kind, node.start, node.end, prefix));
  // Destructuring binds values, never property keys, default expressions or holes.
  function babelBindings(kind, node) {
    if (!node) return;
    if (node.type === 'Identifier') add(kind, node);
    else if (node.type === 'AssignmentPattern') babelBindings(kind, node.left);
    else if (node.type === 'RestElement') babelBindings(kind, node.argument);
    else if (node.type === 'ArrayPattern') {
      for (const child of node.elements) babelBindings(kind, child);
    } else if (node.type === 'ObjectPattern') {
      for (const child of node.properties)
        babelBindings(kind, child.type === 'RestElement' ? child : child.value);
    } else assert.fail('Unexpected Babel binding pattern ' + node.type);
  }
  function recordBabelDeclaration(node) {
    switch (node.type) {
      case 'VariableDeclarator':
        // Empty patterns and elisions can declare a pattern without binding a name.
        if (node.id.type !== 'Identifier') add('variablePattern', node.id);
        babelBindings('variable', node.id);
        break;
      case 'FunctionDeclaration':
        add(node.generator ? 'generator' : 'function', node.id);
        break;
      case 'FunctionExpression':
        add(node.generator ? 'generatorExpression' : 'functionExpression', node.id);
        break;
      case 'ClassDeclaration':
        add('class', node.id);
        break;
      case 'ClassExpression':
        add('classExpression', node.id);
        break;
    }
  }
  function babelMember(node) {
    const owner = node.type === 'ObjectMethod' ? 'object' : 'class';
    const kind = node.kind === 'constructor' ? 'method' : (node.kind ?? 'field');
    add(memberKind(owner, kind, node.key.type === 'PrivateName', node), node.key);
  }
  function babelDefinition(node) {
    switch (node.type) {
      case 'StaticBlock':
        return add('staticBlock', node);
      case 'ClassMethod':
      case 'ClassPrivateMethod':
      case 'ClassPrivateProperty':
      case 'ClassProperty':
      case 'ObjectMethod':
        return babelMember(node);
      case 'ClassDeclaration':
      case 'ClassExpression':
        if (!node.id) add('anonymousClass', node);
        return;
      case 'FunctionDeclaration':
      case 'FunctionExpression':
        if (!node.id) add(node.generator ? 'anonymousGenerator' : 'anonymousFunction', node);
        break;
      case 'ArrowFunctionExpression':
        add('arrow', node);
        break;
      default:
        return;
    }
    if (node.async) add('async', { start: node.start, end: node.start + 5 });
  }
  function recordBabelExpression(node) {
    const kind =
      node.type === 'OptionalCallExpression' && node.optional
        ? 'optionalCall'
        : babelKinds.get(node.type);
    if (kind) add(kind, node);
    if (node.type === 'YieldExpression') add(node.delegate ? 'delegate' : 'yieldExpression', node);
    if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
      const key = node.computed ? 'index' : 'member';
      add(node.optional ? 'optional.' + key : key, node);
    }
    if (node.type === 'LabeledStatement') add('label', node.label);
  }
  function recordBabelModule(node) {
    switch (node.type) {
      case 'ImportDeclaration':
        for (const attribute of node.attributes ?? []) add('importAttribute', attribute);
        break;
      case 'ImportSpecifier':
      case 'ImportDefaultSpecifier':
      case 'ImportNamespaceSpecifier':
        add('importLocal', node.local);
        if (node.imported) add('imported', node.imported);
        break;
      case 'ExportSpecifier':
      case 'ExportNamespaceSpecifier':
      case 'ExportDefaultSpecifier':
        add('exported', node.exported);
        if (node.local) add('exportSource', node.local);
        break;
    }
  }
  function recordBabelSite(node) {
    babelDefinition(node);
    recordBabelExpression(node);
    if (node.id) recordBabelDeclaration(node);
    if (node.type === 'CatchClause') babelBindings('catch', node.param);
    if (node.params) for (const parameter of node.params) babelBindings('parameter', parameter);
    if (node.type === 'Identifier' && contextual.has(node.name))
      names.add(span(node.name, node.start, node.end, prefix));
    recordBabelModule(node);
  }
  while (pending.length) {
    const node = pending.pop();
    if (!node?.type) continue;
    recordBabelSite(node);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const element of child) pending.push(element);
      } else if (child?.type) pending.push(child);
    }
  }
  return sites.concat([...names]).sort(compareCodeUnits);
}

const providerExpressions = new Map([
  ['object', 'object'],
  ['array', 'array'],
  ['this', 'this'],
  ['super', 'super'],
  ['meta_property', 'meta'],
  ['await_expression', 'awaitExpression'],
  ['rest_pattern', 'rest'],
  ['spread_element', 'spread'],
]);

const providerDeclarations = new Map([
  ['function_declaration', 'function'],
  ['function_expression', 'functionExpression'],
  ['generator_function_declaration', 'generator'],
  ['generator_function', 'generatorExpression'],
  ['class_declaration', 'class'],
  ['class', 'classExpression'],
]);

function providerSites(root, prefix) {
  const sites = [];
  const add = (kind, node) => {
    if (node) sites.push(span(kind, node.startIndex, node.endIndex, prefix));
  };
  // Only declaration roots license binding patterns. The same grammar nodes
  // appear on the left of assignments and on non-declaring for-in/of heads.
  function providerBindings(kind, node) {
    if (!node || node.isExtra) return;
    const type = node.type;
    if (
      type === 'identifier' ||
      type === 'shorthand_property_identifier_pattern' ||
      type === 'undefined'
    )
      add(kind, node);
    else if (type === 'assignment_pattern' || type === 'object_assignment_pattern')
      providerBindings(kind, node.childForFieldName('left'));
    else if (type === 'pair_pattern') providerBindings(kind, node.childForFieldName('value'));
    else if (
      type === 'formal_parameters' ||
      type === 'array_pattern' ||
      type === 'object_pattern' ||
      type === 'rest_pattern'
    )
      for (const child of node.namedChildren) providerBindings(kind, child);
  }
  function recordModuleSpecifier(node) {
    const imported = node.type === 'import_specifier';
    const name = node.childForFieldName('name');
    const alias = node.childForFieldName('alias') ?? name;
    add(imported ? 'imported' : 'exportSource', name);
    add(imported ? 'importLocal' : 'exported', alias);
  }
  function providerMember(node) {
    const field = node.type === 'field_definition';
    const name = node.childForFieldName(field ? 'property' : 'name');
    const owner = node.parent.type === 'object' ? 'object' : 'class';
    const tokens = node.children.filter((child) => !child.isNamed).map((child) => child.type);
    const accessor = tokens.find((type) => type === 'get' || type === 'set');
    const computed = name?.type === 'computed_property_name';
    let key = name;
    while (key?.type === 'computed_property_name' || key?.type === 'parenthesized_expression')
      key = key.namedChildren.find((child) => !child.isExtra);
    add(
      memberKind(
        owner,
        field ? 'field' : (accessor ?? 'method'),
        name?.type === 'private_property_identifier',
        {
          computed,
          static: tokens.includes('static'),
          async: tokens.includes('async'),
          generator: tokens.includes('*'),
        },
      ),
      key,
    );
  }
  function providerFunction(node, declaration) {
    const name = node.childForFieldName('name');
    if (name) add(declaration, name);
    else if (declaration === 'classExpression' || declaration === 'class')
      add('anonymousClass', node);
    else if (declaration.startsWith('generator')) add('anonymousGenerator', node);
    else add('anonymousFunction', node);
    add(
      'async',
      node.children.find((child) => child.type === 'async'),
    );
  }
  function recordProviderExpression(node) {
    switch (node.type) {
      case 'yield_expression':
        return add(
          node.children.some((child) => child.type === '*') ? 'delegate' : 'yieldExpression',
          node,
        );
      case 'member_expression':
      case 'subscript_expression': {
        const key = node.type === 'subscript_expression' ? 'index' : 'member';
        return add(node.childForFieldName('optional_chain') ? 'optional.' + key : key, node);
      }
      case 'labeled_statement':
        return add('label', node.childForFieldName('label'));
      case 'new_expression':
        return add('new', node);
      case 'call_expression':
        if (node.childForFieldName('optional_chain')) return add('optionalCall', node);
        return add(
          node.childForFieldName('arguments')?.type === 'template_string' ? 'tag' : 'call',
          node,
        );
    }
    // Babel decodes identifier escapes. Keep the original span on both sides.
    const name = node.text;
    const decoded = name.includes('\\') ? decodeIdentifierEscapes(name) : name;
    if (contextual.has(decoded)) add(decoded, node);
  }
  function recordImportAttributes(node) {
    for (const entry of node.namedChildren)
      if (entry.type === 'pair') add('importAttribute', entry);
  }
  function recordVariable(node) {
    const loop = node.type === 'for_in_statement';
    if (loop && !node.childForFieldName('kind')) return;
    const binding = node.childForFieldName(loop ? 'left' : 'name');
    if (binding?.type === 'array_pattern' || binding?.type === 'object_pattern')
      add('variablePattern', binding);
    providerBindings('variable', binding);
  }
  function recordProviderSite(node) {
    const type = node.type;
    const expression = providerExpressions.get(type);
    if (type === 'object' && node.parent.type === 'import_attribute')
      return recordImportAttributes(node);
    if (expression) return add(expression, node);
    const declaration = providerDeclarations.get(type);
    if (declaration) {
      if (node.isNamed) providerFunction(node, declaration);
      return;
    }
    switch (type) {
      case 'class_static_block':
        return add('staticBlock', node);
      case 'field_definition':
      case 'method_definition':
        return providerMember(node);
      case 'variable_declarator':
      case 'for_in_statement':
        return recordVariable(node);
      case 'formal_parameters':
        return providerBindings('parameter', node);
      case 'arrow_function':
        add('arrow', node);
        add(
          'async',
          node.children.find((child) => child.type === 'async'),
        );
        return providerBindings('parameter', node.childForFieldName('parameter'));
      case 'catch_clause':
        return providerBindings('catch', node.childForFieldName('parameter'));
      case 'import_clause':
      case 'namespace_import':
        return add(
          'importLocal',
          node.namedChildren.find((child) => child.type === 'identifier'),
        );
      case 'namespace_export':
        return add(
          'exported',
          node.children.find((child) => ['identifier', 'string', 'default'].includes(child.type)),
        );
      case 'import_specifier':
      case 'export_specifier':
        return recordModuleSpecifier(node);
      default:
        return recordProviderExpression(node);
    }
  }
  for (const node of root.descendantsOfType([
    'call_expression',
    'new_expression',
    'identifier',
    'statement_identifier',
    'property_identifier',
    'shorthand_property_identifier',
    'shorthand_property_identifier_pattern',
    ...providerDeclarations.keys(),
    ...providerExpressions.keys(),
    'member_expression',
    'subscript_expression',
    'yield_expression',
    'labeled_statement',
    'method_definition',
    'field_definition',
    'class_static_block',
    'variable_declarator',
    'for_in_statement',
    'formal_parameters',
    'arrow_function',
    'catch_clause',
    'import_clause',
    'namespace_import',
    'namespace_export',
    'import_specifier',
    'export_specifier',
  ]))
    recordProviderSite(node);
  return sites.sort(compareCodeUnits);
}

// A clean parse can still turn an await operator into a call. Compare all
// occurrences, retaining complete spans for repairs and disagreements.
function occurrenceEvidence(program, actual, prefix, reparsed, spans) {
  if (!program) return { actual, status: 'BLOCKED' };
  const expected = babelSites(program, prefix);
  if (!actual) return { expected, status: 'BLOCKED' };
  const matches =
    expected.length === actual.length && expected.every((site, i) => actual[i] === site);
  if (!matches || reparsed) return { expected, actual, status: matches ? 'PASS' : 'FAIL' };
  const counts = {};
  for (const site of expected) {
    const kind = site.slice(0, site.indexOf('@'));
    counts[kind] = (counts[kind] ?? 0) + 1;
  }
  return { counts, status: 'PASS', ...(spans && { expected, actual }) };
}

// Opt in only on the exact Test262 feature. Untagged scripts and modules
// retain the standard grammar, including for parse-phase negatives.
const proposalSyntax = new Map([
  ['import-defer', ['deferredImportEvaluation']],
  ['source-phase-imports', ['sourcePhaseImports']],
  ['decorators', ['decorators', 'decoratorAutoAccessors']],
]);

function observeSyntax(parser, text, origin, valid, { labels, plugins, spans }) {
  const { file, mode } = origin;
  const prefix = mode === 'strict' ? strictPrefix.length : 0;
  let sites;
  const { recovery, issues, providerRecovery, reparsed } = observeProgram(
    parser,
    text,
    file,
    mode === 'strict' ? 1 : 0,
    (root, repaired) => {
      if (valid || repaired) sites = providerSites(root, prefix);
      if (valid && labels) recordSyntax(labels, root, { ...origin, reparsed: repaired }, prefix);
    },
    getProvider('javascript'),
  );
  const observed = {
    actual: recovery ? 'recover' : 'accept',
    provider: providerRecovery ? 'recover' : 'accept',
    reparsed,
    issues,
  };
  let program;
  try {
    program = parse(text, { sourceType: mode === 'module' ? 'module' : 'script', plugins }).program;
    observed.babel = 'accept';
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    observed.babel = 'reject';
    observed.babelReason = error.reasonCode;
  }
  if (valid || reparsed) observed.ast = occurrenceEvidence(program, sites, prefix, reparsed, spans);
  return observed;
}

function auditVariant(parser, source, origin, metadata, options) {
  const { flags, features, negative, esid } = metadata;
  const phase = negative?.phase;
  // Resolution and runtime negatives both require a syntactically valid program.
  const expected = phase === 'parse' ? 'reject' : 'accept';
  const text = origin.mode === 'strict' ? strictPrefix + source : source;
  const { labels } = options;
  const before = labels?.observed;
  const result = observeSyntax(parser, text, origin, expected === 'accept', options);
  const required = expected === 'accept' ? 'accept' : 'recover';
  const status = result.actual === required ? 'PASS' : 'FAIL';
  const providerStatus = result.provider === required ? 'PASS' : 'FAIL';
  const spans =
    expected === 'accept' || result.reparsed ? (result.ast?.status ?? 'BLOCKED') : 'PASS';
  const verdict = status === 'PASS' && providerStatus === 'PASS' ? spans : 'FAIL';
  // The first example of a grammar kind may have an unverified oracle.
  if (labels && labels.observed !== before) {
    for (const example of Object.values(labels.examples).slice(before)) example.verdict = verdict;
  }
  return {
    ...origin,
    features,
    esid,
    flags,
    phase,
    negativeType: negative?.type,
    expected,
    ...result,
    status,
    providerStatus,
    verdict,
  };
}

// The feature catalogue and ECMA-262 use different release boundaries.
// Test262 tags for additions completed after the 17th edition, checked against
// https://github.com/tc39/proposals/blob/main/finished-proposals.md
const completedAfter2026 = new Set([
  'explicit-resource-management',
  'Temporal',
  'Atomics.pause',
  'joint-iteration',
  'iterator-chunking',
  'iterator-includes',
  'Iterator.prototype.join',
  'import-text',
]);

function featureProfile(features, proposals, group) {
  let completed = false;
  for (const tag of features) {
    if (completedAfter2026.has(tag)) completed = true;
    else if (proposals.has(tag)) return 'other-proposal';
  }
  if (completed) return 'completed-addition';
  return group === 'annexB' ? 'legacy-script' : 'no-later-flag';
}

function countProfile(profiles, profile, result) {
  profiles[profile] ??= {
    valid: 0,
    rawAccepted: 0,
    providerAccepted: 0,
    matchingSpans: 0,
    parseNegatives: 0,
    negativesAccepted: 0,
    failedChecks: 0,
  };
  const row = profiles[profile];
  if (result.verdict !== 'PASS') row.failedChecks++;
  if (result.expected === 'reject') {
    row.parseNegatives++;
    if (result.provider === 'accept') row.negativesAccepted++;
    return;
  }
  row.valid++;
  if (result.actual === 'accept') row.rawAccepted++;
  if (result.provider === 'accept') row.providerAccepted++;
  if (result.ast?.status === 'PASS') row.matchingSpans++;
}

/** Parse the original tests, including their comments and line endings. Never execute a test. */
export async function auditTest262(root, grammars, { spans = false } = {}) {
  const catalogue = readFileSync(path.join(root, 'features.txt'), 'utf8');
  const fingerprint = createHash('sha256').update(JSON.stringify(['features.txt', catalogue]));
  const groups = catalogue.split('## Standard language features');
  assert.equal(groups.length, 2, 'Unrecognized Test262 feature catalogue');
  const proposals = new Set(groups[0].split(/\r?\n/));
  const parser = await createParserForLanguage('javascript', 'test.js');
  const labels = grammars && (grammars.javascript ??= syntaxInventory(parser));
  const release = createTreeReleaser();
  const variants = [];
  const counts = {};
  const profiles = {};
  const files = globSync(['test/language/**/*', 'test/annexB/**/*'], {
    cwd: root,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile() && !entry.name.includes('_FIXTURE'))
    .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
    .sort();
  let fileCount = 0;
  for (const filename of files) {
    const file = filename.split(path.sep).join('/');
    const source = readFileSync(path.join(root, filename), 'utf8');
    // Some Test262 sources lack a suffix. Require metadata for all .js files
    // and every other file that starts a frontmatter block.
    if (!file.endsWith('.js') && !source.includes('/*---')) continue;
    const metadata = metadataFor(source, file);
    fingerprint.update(JSON.stringify([file, source]));
    fileCount++;
    const { flags, features } = metadata;
    const group = features.some((feature) => proposals.has(feature))
      ? 'proposal'
      : file.split('/')[1];
    const profile = featureProfile(features, proposals, group);
    const plugins =
      group === 'proposal' ? features.flatMap((tag) => proposalSyntax.get(tag) ?? []) : undefined;
    const options = { labels, plugins, spans };
    for (const mode of modes(flags)) {
      const origin = { file, mode, group };
      const result = auditVariant(parser, source, origin, metadata, options);
      result.profile = profile;
      variants.push(result);
      countProfile(profiles, profile, result);
      const key = [group, result.expected, result.actual, result.babel].join('/');
      counts[key] = (counts[key] ?? 0) + 1;
      await release();
    }
  }
  assert.ok(fileCount, 'No Test262 grammar tests found');
  const scope = {
    status: 'Raw parser acceptance or recovery',
    providerStatus: 'Provider acceptance or recovery after any reparse',
    verdict: 'Both parser checks and the span comparison for every valid or reparsed program',
    parseNegatives:
      'Recovery shows an error or missing token. Its cause and location are unverified.',
    spans: [
      'Calls, constructions and tagged templates',
      'Contextual identifiers await, yield and of',
      'Named functions, generators and classes, variables, variable patterns, parameters and catch bindings',
      'Import and export names',
      'Class fields and class or object method keys, including computed keys and modifier roles',
      'Static blocks, anonymous functions and classes, arrows and async function modifiers',
      'Member access, optional chains, this, super, meta-properties, yield and await expressions',
      'Object and array expressions, spread, rest and statement labels',
      'Attribute entries on static imports',
    ],
    unmeasured: ['Binding ownership, module resolution and runtime behavior'],
  };
  const require = createRequire(import.meta.url);
  const versions = { node: process.versions.node };
  for (const name of ['@babel/parser', 'tree-sitter', 'tree-sitter-javascript', 'js-yaml'])
    versions[name] = require(name + '/package.json').version;
  const inputs = { sha256: fingerprint.digest('hex'), versions };
  return { inputs, files: fileCount, counts, profiles, variants, scope };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { spans: { type: 'boolean' } },
  });
  const [root, output, syntaxPath] = positionals;
  assert.ok(
    root && output && positionals.length <= 3,
    'Usage: node test262.mjs TEST262_DIRECTORY OUTPUT.json [SYNTAX.json] [--spans]',
  );
  if (syntaxPath) assert.notEqual(path.resolve(output), path.resolve(syntaxPath));
  const grammars = syntaxPath && {};
  const report = await auditTest262(root, grammars, values);
  writeFileSync(output, JSON.stringify(report) + '\n');
  if (syntaxPath) writeFileSync(syntaxPath, JSON.stringify(grammars, null, 2) + '\n');
  console.log(report.files, 'files,', report.variants.length, 'variants', report.counts);
  if (report.variants.some(({ verdict }) => verdict !== 'PASS')) process.exitCode = 1;
}
