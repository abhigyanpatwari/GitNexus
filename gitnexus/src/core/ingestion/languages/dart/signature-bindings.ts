/**
 * Synthesize parameter-type and return-type bindings for a Dart function /
 * method. Mirror of `languages/swift/signature-bindings.ts`:
 *
 *   - Parameter bindings (`@type-binding.parameter`) are anchored on the
 *     `function_body` node so they land in the (synthesized) Function scope
 *     — the receiver of `param.method()` resolves against the param's type.
 *   - The return-type binding (`@type-binding.return`) is anchored on the
 *     declaration node and carries the function name → return type; the
 *     `bindingScopeFor` hook hoists it to the Module scope so callers (and
 *     `propagateImportedReturnTypes`) see `var u = getUser(); u.m()` resolve.
 *     A LOCAL function's return type stays in the scope that declares the
 *     function, the only place its name is visible.
 *     An awaitable return (`Future<T>` / `FutureOr<T>`) is carried WHOLE —
 *     see `awaitableReturnSpelling`.
 *
 * Reuses `dartMethodConfig.extractParameters/extractName/extractReturnType`,
 * which descend the `method_signature`/`declaration` wrapper internally.
 */

import {
  findChild,
  nodeToCapture,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import type { CaptureMatch } from 'gitnexus-shared';
import { dartUsesWildcardVariables } from './language-version.js';
import { stripQuotes } from './interpret.js';
import {
  type DartParameterInfo,
  dartMethodConfig,
  extractDartFormalParameterList,
  skipTypeComments,
} from '../../method-extractors/configs/dart.js';

const AWAITABLE_BASES: ReadonlySet<string> = new Set(['Future', 'FutureOr']);

const INNER_SIGNATURE_TYPES: ReadonlySet<string> = new Set([
  'function_signature',
  'getter_signature',
  'operator_signature',
]);

/**
 * Dart parses the type arguments as a sibling of the return type. Keep
 * the container intact until an await or index operation selects its value.
 */
function awaitableReturnSpelling(declNode: SyntaxNode, bare: string): string | undefined {
  const inner = INNER_SIGNATURE_TYPES.has(declNode.type)
    ? declNode
    : declNode.namedChildren.find((node) => INNER_SIGNATURE_TYPES.has(node.type));
  const first = inner && findChild(inner, 'type_identifier');
  if (first?.text !== bare) return undefined;
  // The prefix distinguishes an SDK List from a local class named List.
  const next = skipTypeComments(first.nextNamedSibling);
  const qualified = next?.type === 'type_identifier';
  if (qualified) {
    if (next.text !== 'List' || !importsCoreList(declNode, bare)) return undefined;
  } else if (!AWAITABLE_BASES.has(bare) && bare !== 'List') return undefined;
  const type = qualified ? next : first;
  const args = skipTypeComments(type.nextNamedSibling);
  if (args?.type !== 'type_arguments') return;
  if (qualified) return bare + '.' + dartListSpelling(args);
  return type.text === 'List' ? dartListSpelling(args) : type.text + args.text;
}

/** Nullability after the closing bracket belongs to the list itself. */
export function dartListSpelling(args: SyntaxNode): string {
  return dartTypeApplication('List', args);
}

export function dartTypeApplication(name: string, args: SyntaxNode): string {
  const suffix = skipTypeComments(args.nextNamedSibling);
  return name + args.text + (suffix?.type === 'nullable_type' ? '?' : '');
}

function buildBindingMatch(
  anchor: SyntaxNode,
  sourceTag: '@type-binding.parameter' | '@type-binding.return',
  name: string,
  typeText: string,
): CaptureMatch {
  return {
    [sourceTag]: nodeToCapture(sourceTag, anchor),
    '@type-binding.name': syntheticCapture('@type-binding.name', anchor, name),
    '@type-binding.type': syntheticCapture('@type-binding.type', anchor, typeText),
  };
}

/**
 * `declNode` is the declaration wrapper. `bodyNode` is the resolved sibling
 * `function_body` (or `null` for a bodyless/abstract declaration, in which
 * case only the return binding is emitted).
 */
export function synthesizeDartSignatureBindings(
  declNode: SyntaxNode,
  bodyNode: SyntaxNode | null,
): CaptureMatch[] {
  const out = bodyNode === null ? [] : synthesizeDartParameterBindings(declNode, bodyNode);

  // The [] return belongs to the operator declaration. A file-wide binding
  // would conflate operators from different classes.
  if (declNode.type === 'operator_signature') return out;

  const returnType = dartMethodConfig.extractReturnType?.(declNode);
  const funcName = dartMethodConfig.extractName?.(declNode);
  if (
    funcName !== undefined &&
    funcName !== '' &&
    // A callable named `_` publishes no return binding. Hoisted to the Module
    // scope under `_`, it would answer every `_` receiver in the file whose
    // own parameter or local binds no type (above, and in `captures.ts`):
    // `Address _() => …; void f(Other _) { _.save(); }` reached `Address.save`.
    funcName !== '_' &&
    returnType !== undefined &&
    returnType !== '' &&
    returnType !== 'void' &&
    returnType !== 'dynamic'
  ) {
    out.push(
      buildBindingMatch(
        declNode,
        '@type-binding.return',
        funcName,
        awaitableReturnSpelling(declNode, returnType) ?? returnType,
      ),
    );
  }

  return out;
}

// Only the SDK's List and int have the built-in index and promotion rules.
// Keep the qualified names exposed by each import, including show and hide.
const coreIndexTypes = new WeakMap<object, ReadonlySet<string>>();

function importsCoreList(owner: SyntaxNode, prefix: string): boolean {
  return importedIndexTypes(owner).has(prefix + '.List');
}

function coreImportSpecification(directive: SyntaxNode): SyntaxNode | undefined {
  if (directive.type !== 'import_or_export') return;
  const library = findChild(directive, 'library_import');
  const spec = library && findChild(library, 'import_specification');
  if (!spec) return;
  const uri = findChild(spec, 'configurable_uri')?.text;
  if (uri && stripQuotes(uri) === 'dart:core') return spec;
}

function importedIndexTypes(owner: SyntaxNode): ReadonlySet<string> {
  const cached = coreIndexTypes.get(owner.tree);
  if (cached) return cached;
  const names = new Set<string>();
  for (const directive of owner.tree.rootNode.namedChildren) {
    const spec = coreImportSpecification(directive);
    if (!spec) continue;
    const alias = findChild(spec, 'identifier');
    if (!alias) continue;
    for (const name of ['List', 'int']) {
      if (spec.namedChildren.every((part) => exposesCoreName(part, name)))
        names.add(alias.text + '.' + name);
    }
  }
  coreIndexTypes.set(owner.tree, names);
  return names;
}

function exposesCoreName(part: SyntaxNode, name: string): boolean {
  if (part.type !== 'combinator') return true;
  const listed = part.namedChildren.some((id) => id.text === name);
  return part.child(0)?.type === 'show' ? listed : !listed;
}

export function isDartIntegerSpelling(owner: SyntaxNode, type: string): boolean {
  return type === 'int' || (type.endsWith('.int') && importedIndexTypes(owner).has(type));
}

/** Local and field annotations split a qualified type into two siblings. */
export function dartQualifiedAnnotation(prefix: SyntaxNode, name: SyntaxNode): string {
  const type = prefix.text + '.' + name.text;
  const next = skipTypeComments(name.nextNamedSibling);
  if (next?.type === 'type_arguments') return dartTypeApplication(type, next);
  return next?.type === 'nullable_type' ? type + '?' : type;
}

/**
 * Parameter-type bindings for a declaration, closure or local function (DART-11).
 *
 * Anchored on `bodyNode` like the member bindings above, so each lands on the
 * closure's or local function's OWN Function scope and types only the sites
 * inside it: `(Other cs) { cs.save(); }` reads `Other` even when the
 * enclosing function declares `Address cs`.
 *
 * `paramOwner` is a declaration wrapper, the `function_expression` for a closure, whose
 * `formal_parameter_list` is a direct child, or the `function_signature` of a
 * local function. No return binding: a closure declares no return type, and a
 * local function's is published with its declaration
 * (`synthesizeDartSignatureBindings`), which `dartBindingScopeFor` keeps in the
 * declaring scope instead of hoisting it file-wide.
 */
export function synthesizeDartParameterBindings(
  paramOwner: SyntaxNode,
  bodyNode: SyntaxNode,
): CaptureMatch[] {
  let params: readonly DartParameterInfo[] = [];
  if (paramOwner.type === 'function_expression') {
    for (let i = 0; i < paramOwner.namedChildCount; i++) {
      const child = paramOwner.namedChild(i);
      if (child?.type === 'formal_parameter_list') {
        params = extractDartFormalParameterList(child);
        break;
      }
    }
  } else {
    params = dartMethodConfig.extractParameters?.(paramOwner) ?? [];
  }
  const out: CaptureMatch[] = [];
  for (const p of params) {
    // An untyped closure parameter has no `name` field, so the extractor
    // reports `<unknown>` with no type; both guards skip it. A parameter named
    // `_` declares nothing (Dart 3.7 wildcard variables), so `_` inside the
    // body is whatever an enclosing scope calls `_`, never this parameter.
    if (
      p.type === null ||
      p.name === '' ||
      p.name === '<unknown>' ||
      (p.name === '_' && dartUsesWildcardVariables(paramOwner))
    )
      continue;
    out.push(
      buildBindingMatch(
        bodyNode,
        '@type-binding.parameter',
        p.name,
        p.nullableHeritageType ?? p.type,
      ),
    );
  }
  return out;
}
