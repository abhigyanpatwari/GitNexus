import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { diagnosticForCall, sourcePositions } from './positions.mjs';
import { readCompilerTree } from './llvm.mjs';
import { compilerReport } from './report.mjs';
import { compilerPath } from '../toolchain.mjs';

const functions = new Set(['FunctionDecl', 'CXXMethodDecl']);
const invocations = new Set(['CallExpr', 'CXXMemberCallExpr']);
const transparent = new Set(['ImplicitCastExpr', 'ParenExpr']);

function callee(node) {
  let expression = node.inner?.[0];
  while (transparent.has(expression?.kind)) expression = expression.inner?.[0];
  if (expression?.kind === 'DeclRefExpr') return expression.referencedDecl;
  if (expression?.kind === 'MemberExpr')
    return { name: expression.name, id: expression.referencedMemberDecl };
}

// System headers such as <type_traits> also contain definitions. Only
// fixture files can contribute callers or linkage targets.
function isProjectDefinition(node, source, state) {
  return (
    state.positions.has(source) &&
    node.inner?.some((child) => child.kind === 'CompoundStmt' || child.kind === 'CXXTryStmt')
  );
}

// Clang prints a file name only when it changes. Use its source offsets
// for header prototypes as well as definitions and count each declaration
// once even when the header occurs in several translation units.
function declaration(node, source, state, isTemplate) {
  const position = state.positions.get(source);
  const at = source + '#' + position(node.range.begin.offset);
  const { mangledName, name } = node;
  const entry = { name, at };
  if (state.declarations.has(at)) assert.deepEqual(state.declarations.get(at), entry);
  state.declarations.set(at, entry);
  // A primary function template or a method in a class template can lack
  // a linker symbol. Its instances point to the same source declaration.
  if (isTemplate && !mangledName) return { at };
  assert.ok(mangledName, 'No linkage name for ' + name);
  const local = node.kind === 'FunctionDecl' && node.storageClass === 'static';
  const linkage = JSON.stringify([local ? source : '', mangledName]);
  if (isProjectDefinition(node, source, state)) {
    assert.ok(!state.definitions.has(linkage), 'Duplicate definition for ' + linkage);
    state.definitions.set(linkage, at);
  }
  return { at, linkage };
}

const supportedErrors = [
  'too few arguments',
  'too many arguments',
  'ambiguous',
  'no matching function',
];

function compilerTree(root, file, compiler, flags) {
  return readCompilerTree(
    compilerPath(compiler),
    [
      ...flags,
      '-fsyntax-only',
      '-Werror',
      '-fno-color-diagnostics',
      '-fno-caret-diagnostics',
      '-Xclang',
      '-ast-dump=json',
      file,
    ],
    { root, file, identify: (line) => supportedErrors.find((text) => line.includes(text)) },
  );
}

function rejectedCall(node, file, names, position, diagnostics) {
  const fn = node.inner?.[0];
  const name = fn?.kind === 'UnresolvedLookupExpr' ? fn.name : callee(node)?.name;
  if (!names.has(name)) return;
  const start = node.range.begin.offset;
  const end = node.range.end.offset + node.range.end.tokLen;
  const reason = diagnosticForCall(diagnostics, start, end, file + ':' + position(start));
  const status = reason === 'ambiguous' ? 'ambiguous' : 'rejected';
  return { name, file, start: position(start), end: position(end), status };
}

function collectTranslationUnit(project, file, compiler, flags, state) {
  const { tree: ast, diagnostics } = compilerTree(project.root, file, compiler, flags);
  const position = state.positions.get(file);
  // Declaration IDs are unique only within a single invocation of Clang.
  // System headers can use a selected name for declarations of their own. A
  // project call to one of them has no symbol here and fails below.
  const symbols = new Map();
  const memberDeclarations = new Map();
  const pending = [];
  let source = file;

  function recordFunction(node, from, isTemplate) {
    // Clang can repeat an instantiation by ID alone under a redeclared template.
    // Require an earlier declaration with a real location in this translation unit.
    if (isTemplate && !node.range && symbols.has(node.id)) return from;
    if (project.names.has(node.name) && state.positions.has(source))
      symbols.set(node.id, declaration(node, source, state, isTemplate));
    // A same-file out-of-line method shares its caller with the in-class
    // declaration. Follow Clang's exact redeclaration ID across overloads.
    // Delay position conversion until the body. Unrelated macro declarations
    // can have expansion locations without a direct byte offset.
    const previous = memberDeclarations.get(node.previousDecl);
    const offset = previous?.source === source ? previous.offset : node.range?.begin.offset;
    if (node.kind === 'CXXMethodDecl') memberDeclarations.set(node.id, { source, offset });
    if (!isProjectDefinition(node, source, state)) return from;
    return source + '#' + state.positions.get(source)(offset);
  }

  function visit(node, from, isTemplate = false) {
    if (node.loc?.file) source = normalize(node.loc.file);
    // Clang 24 expands a using shadow with the nominated declaration and
    // its body. The original declaration owns those calls and that ID.
    if (node.kind === 'UsingShadowDecl') return;
    if (functions.has(node.kind) && !node.isImplicit) from = recordFunction(node, from, isTemplate);
    if (node.kind === 'RecoveryExpr') {
      const site = rejectedCall(node, file, project.names, position, diagnostics);
      if (site) state.rejected.push(site);
    }
    if (invocations.has(node.kind) && state.positions.has(source)) {
      const reference = callee(node);
      if (reference && project.names.has(reference.name)) {
        const { begin, end } = node.range;
        const at = state.positions.get(source);
        pending.push({
          name: reference.name,
          id: reference.id,
          file: source,
          from,
          start: at(begin.offset),
          end: at(end.offset + end.tokLen),
        });
      }
    }
    // A partial specialization is still a template. Its concrete instances
    // use ClassTemplateSpecializationDecl and must still supply linkage.
    const template =
      node.kind === 'FunctionTemplateDecl' ||
      node.kind === 'ClassTemplateDecl' ||
      node.kind === 'ClassTemplatePartialSpecializationDecl' ||
      (isTemplate && node.kind === 'CXXRecordDecl');
    for (const child of node.inner ?? []) visit(child, from, template);
  }

  visit(ast);
  for (const error of diagnostics) {
    assert.ok(
      error.used,
      'Unexpected compiler diagnostic in ' + file + ' at ' + position(error.offset),
    );
    state.diagnostics.push(error.reason);
  }
  for (const call of pending) {
    const symbol = symbols.get(call.id);
    assert.ok(symbol, 'No compiler declaration for ' + call.name);
    state.calls.push({ ...call, ...symbol });
  }
}

export function clangReport(project, compiler, flags) {
  const positions = new Map(
    project.files.map((file) => [file, sourcePositions(readFileSync(join(project.root, file)))]),
  );
  const state = {
    positions,
    definitions: new Map(),
    declarations: new Map(),
    calls: [],
    rejected: [],
    diagnostics: [],
  };
  for (const file of project.files) {
    if (file.endsWith('.c') || file.endsWith('.cpp'))
      collectTranslationUnit(project, file, compiler, flags, state);
  }
  // A C call can bind through external linkage to the definition in a
  // different translation unit. C++ names the visible overload declaration.
  const calls = state.calls.map((call) => ({
    ...call,
    id: compiler === 'clang' ? state.definitions.get(call.linkage) : call.at,
  }));
  const report = compilerReport(compiler, state.declarations, calls);
  return { ...report, sites: [...report.sites, ...state.rejected], diagnostics: state.diagnostics };
}
