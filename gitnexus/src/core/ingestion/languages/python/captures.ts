/**
 * `emitScopeCaptures` for Python.
 *
 * Drives the scope query against `tree-sitter-python` and groups raw
 * matches into `CaptureMatch[]` for the central extractor, then layers
 * two synthesized streams on top:
 *
 *   1. **Per-name import statements** — `import a, b` and
 *      `from m import x, y` decompose to one match per imported name
 *      (see `import-decomposer.ts`).
 *   2. **Receiver type bindings** — methods emit an implicit `self` / `cls`
 *      binding, and `__init__` assignments from annotated parameters emit
 *      class-scoped instance-field bindings (see `receiver-binding.ts`).
 *
 * No I/O. A `.ipynb` path also depends on `filePath` and `sourceMeta`, not only the source text.
 */

import type { Capture, CaptureMatch, Range } from 'gitnexus-shared';
import { compareCodeUnits } from '../../../../lib/utils.js';
import {
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { unwrapTransparentReceiver } from '../../utils/call-analysis.js';
import { splitImportStatement } from './import-decomposer.js';
import { expandPythonScopeMatches, getPythonParser, pythonScopeQueryMatches } from './query.js';
import {
  extractNotebookPython,
  isNotebookPath,
  mapExtractLine,
  type NotebookLineSegment,
} from '../../ipynb-extractor.js';
import {
  isPythonDelegatedCall,
  synthesizeConstructorFieldTypeBindings,
  synthesizeReceiverTypeBinding,
} from './receiver-binding.js';
import { synthesizeEntryReceiverResult, typeByContextManagerEntry } from './context-managers.js';
import { pythonResourceLifetime } from './resource-lifetime.js';
import { synthesizeDependsReferences } from './depends-references.js';
import { computePythonArityMetadata } from './arity-metadata.js';
import { recordInvocationArguments, recordInvocationDeclaration } from './invocation.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { isPythonGlobalDeclaration, pythonFunctionDefinitionLabel } from './simple-hooks.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { capturePythonKeyDefinitions } from './index-declarations.js';
import { pythonIndexOperandForFile } from './index-operand.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { applyPythonLexicalBindings } from './lexical-bindings.js';
import { pythonCallShapeOf } from './call-binding.js';
import { isPythonTypeAnnotation, pythonAttributeAccessKinds } from './attribute-references.js';
import {
  beginPythonSubtypeDispatchCapture,
  recordPythonChainedArguments,
  recordPythonKeywordCall,
  recordPythonSimplePositionalCall,
  recordPythonSubtypeMethodShape,
  recordPythonUnionClass,
} from './subtype-dispatch.js';
import {
  beginPythonModuleAccessorCapture,
  recordPythonLiteralAll,
  recordPythonModuleAccessor,
  recordPythonCleanupDeclaration,
  recordPythonCleanupWrites,
  recordPythonResourceLifetime,
  synthesizePythonCallResultAssignment,
} from './module-accessors.js';
import { synthesizePythonInstanceFieldCaptures } from './instance-fields.js';
import { bindingBranchArms, parameterBranchArms, type BranchArm } from './branch-arms.js';

const PYTHON_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set(['function_definition', 'lambda']),
  callNodeTypes: new Set(['call']),
  parameterListNodeTypes: new Set(['parameters', 'argument_list']),
  parameterNodeTypes: new Set([
    'identifier',
    'default_parameter',
    'typed_parameter',
    'typed_default_parameter',
    'list_splat_pattern',
    'dictionary_splat_pattern',
  ]),
  bindingNodeTypes: new Set(['assignment', 'named_expression']),
  assignmentNodeTypes: new Set(['assignment', 'named_expression']),
  identifierNodeTypes: new Set(['identifier']),
  functionScopedValueBindings: true,
  returnsItsCallable: (node: SyntaxNode) =>
    /^(?:functools\.)?partial$/.test(node.childForFieldName('function')?.text ?? ''),
  // `a if c else b` is a FIELDLESS `conditional_expression` (positional
  // value, condition, value), so the shared condition/consequence/alternative
  // rule never sees its branches and only the last operand flowed (#3354).
  // `a or b` is a fielded `boolean_operator` the shared rule already handles.
  valueAlternatives: (node: SyntaxNode) => {
    if (node.type !== 'conditional_expression') return undefined;
    const named = node.namedChildren.filter(
      (child): child is SyntaxNode => child !== null && child.type !== 'comment',
    );
    const [value, , alternative] = named;
    return named.length === 3 && value !== undefined && alternative !== undefined
      ? [value, alternative]
      : undefined;
  },
} as const;

/** An unannotated override shadows the ancestor even when a bound result cannot be proven. */
function methodDeclarationCapture(anchor: Capture, fnNode: SyntaxNode): Capture {
  const method = { ...anchor, name: '@declaration.method' };
  if (fnNode.childForFieldName('return_type') !== null) return method;
  return { ...method, declaration: { ...method.declaration, untypedReturnKind: 'unknown' } };
}

export function emitPythonScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
  sourceMeta?: {
    sourceKind?: 'full-file' | 'pre-extracted-script';
    notebookSegments?: readonly NotebookLineSegment[];
  },
): readonly CaptureMatch[] {
  beginPythonSubtypeDispatchCapture(filePath);
  beginPythonModuleAccessorCapture(filePath);
  let parseText = sourceText;
  let tree = cachedTree as ReturnType<ReturnType<typeof getPythonParser>['parse']> | undefined;
  let notebookSegments: readonly NotebookLineSegment[] | undefined;
  if (isNotebookPath(filePath)) {
    const resolved = resolveNotebookCaptureSource(sourceText, tree, sourceMeta);
    if (resolved === null) return [];
    parseText = resolved.parseText;
    tree = resolved.tree;
    notebookSegments = resolved.notebookSegments;
  }
  const subtypeLineMapper =
    notebookSegments === undefined
      ? undefined
      : (line: number): number => mapExtractLine(line - 1, notebookSegments) + 1;
  // Skip the parse when the caller (the scope-resolution orchestrator's
  // `treeCache`) already produced a Tree for this source — empty under
  // worker-pool runs, so cache miss = re-parse. The cachedTree parameter
  // is typed as `unknown` at the
  // contract layer (see `LanguageProvider.emitScopeCaptures`); cast
  // here at the use site.
  if (tree === undefined) {
    try {
      tree = parseSourceSafe(getPythonParser(), parseText, undefined, {
        bufferSize: getTreeSitterBufferSize(parseText),
      });
    } catch (err) {
      throw scopeExtractionError('parse', filePath, err);
    }
    recordCacheMiss();
  } else {
    recordCacheHit();
  }
  if (/close|setattr|delattr|\.\s*__|\bvars\b/.test(parseText))
    recordPythonCleanupWrites(
      filePath,
      tree.rootNode,
      notebookSegments === undefined ? undefined : (range) => remapRange(range, notebookSegments),
    );

  let rawMatches: ReturnType<typeof pythonScopeQueryMatches>;
  try {
    rawMatches = pythonScopeQueryMatches(tree.rootNode);
  } catch (err) {
    throw scopeExtractionError('scope query', filePath, err);
  }

  capturePythonKeyDefinitions(filePath, tree.rootNode, parseText.includes('__index__'));
  if (parseText.includes('__all__')) recordPythonLiteralAll(filePath, tree.rootNode);
  const pythonSubscriptSelectsElement = pythonIndexOperandForFile(tree.rootNode);
  const out: CaptureMatch[] = [];
  const captureLifetimes = notebookSegments === undefined && parseText.includes('yield');
  const dependsCalleeSites = new Set<string>();
  const resultCalls = resultProducingMembers(tree.rootNode);

  for (const captures of expandPythonScopeMatches(rawMatches)) {
    // Group captures by their tag name. Tree-sitter strips the leading
    // `@`; we put it back so the central extractor's prefix lookups
    // (`@scope.`, `@declaration.`, …) work.
    const grouped: Record<string, Capture> = {};
    // Parallel tag -> captured SyntaxNode map. The tree-sitter query already
    // hands us each matched node as `c.node`, so anchor nodes can be used
    // directly (or via a bounded LOCAL walk) instead of re-deriving them with
    // `findNodeAtRange(tree.rootNode, ...)`, which scanned all of root's named
    // children on every match -> O(matches x rootChildren). That was the #1848
    // hotpath in Go (fixed in eaf0a305); the same shape lived here in Python.
    const nodeMap: Record<string, SyntaxNode> = {};
    for (const c of captures) {
      const tag = '@' + c.name;
      grouped[tag] = nodeToCapture(tag, c.node);
      nodeMap[tag] = c.node;
    }
    if (Object.keys(grouped).length === 0) continue;

    narrowForTargetAnchor(grouped, nodeMap['@type-binding.alias']);
    typeByContextManagerEntry(grouped, nodeMap['@_context-manager']);

    const bareRead = nodeMap['@reference.read.identifier'];
    if (bareRead !== undefined && isPythonTypeAnnotation(bareRead)) continue;

    const attribute = nodeMap['@reference.read.member'];
    if (attribute !== undefined) {
      const kinds = pythonAttributeAccessKinds(attribute);
      for (const kind of kinds) {
        const reference = { ...grouped };
        delete reference['@reference.read.member'];
        const tag = `@reference.${kind}.member`;
        reference[tag] = nodeToCapture(tag, attribute);
        synthesizeReceiverChainCapture(
          reference,
          nodeMap['@reference.receiver'],
          undefined,
          pythonSubscriptSelectsElement,
        );
        out.push(reference);
      }
      continue;
    }

    recordPythonSubtypeCallShape(grouped, nodeMap, resultCalls, filePath, subtypeLineMapper);

    const assignedNode = nodeMap['@declaration.variable'];
    if (assignedNode !== undefined) {
      const assignment = synthesizePythonCallResultAssignment(
        assignedNode,
        filePath,
        subtypeLineMapper,
      );
      if (assignment !== undefined) out.push(assignment);
    }

    const declarationNode = nodeMap['@declaration.function'] ?? nodeMap['@declaration.class'];
    const declarationName = grouped['@declaration.name']?.text;
    if (
      declarationNode !== undefined &&
      declarationName !== undefined &&
      isPythonGlobalDeclaration(declarationNode, declarationName)
    ) {
      grouped['@declaration.global'] = syntheticCapture(
        '@declaration.global',
        declarationNode,
        declarationName,
      );
    }

    if (grouped['@import.statement'] !== undefined) {
      // `@import.statement` is captured directly ON the `import_statement` /
      // `import_from_statement` node (query: `(import_statement) @import.statement`
      // and `(import_from_statement) @import.statement`), so the captured node IS
      // the one the old findNodeAtRange re-derived. `splitImportStatement`
      // dispatches on those two types; a captured node of any other type would
      // have made the old range+type lookup return null -> the defensive raw
      // fallback, which the type guard below reproduces exactly.
      const stmtNode = nodeMap['@import.statement']!;
      if (stmtNode.type === 'import_from_statement' || stmtNode.type === 'import_statement') {
        for (const piece of splitImportStatement(stmtNode)) out.push(piece);
      } else {
        // Defensive fallback: emit the raw match.
        // Structural receiver chain for a call whose receiver is itself an
        // expression, so resolution can type it by folding over structure
        // instead of re-parsing the receiver's source text. Self-gating: a
        // non-call match, an absent receiver, or a chain with no nameable base
        // all leave `grouped` untouched.
        synthesizeReceiverChainCapture(
          grouped,
          nodeMap['@reference.receiver'],
          undefined,
          pythonSubscriptSelectsElement,
        );
        out.push(grouped);
      }
      continue;
    }

    const classNode = nodeMap['@scope.class'];
    if (classNode !== undefined) {
      recordPythonUnionClass(filePath, classNode, subtypeLineMapper);
      if (notebookSegments === undefined) recordPythonCleanupDeclaration(filePath, classNode);
      out.push(grouped, ...synthesizePythonInstanceFieldCaptures(classNode, filePath));
      continue;
    }

    if (grouped['@scope.function'] !== undefined) {
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(
        grouped,
        nodeMap['@reference.receiver'],
        undefined,
        pythonSubscriptSelectsElement,
      );
      out.push(grouped);
      // `@scope.function` is captured directly on the `function_definition`
      // node (query: `(function_definition) @scope.function`), so it IS the
      // node the old findNodeAtRange re-derived at that range.
      const scopeNode = nodeMap['@scope.function']!;
      const fnNode = scopeNode.type === 'function_definition' ? scopeNode : null;
      if (fnNode !== null) {
        recordPythonModuleAccessor(filePath, fnNode, subtypeLineMapper);
        if (notebookSegments === undefined) recordPythonCleanupDeclaration(filePath, fnNode);
        if (captureLifetimes) {
          const lifetime = pythonResourceLifetime(fnNode);
          if (lifetime) recordPythonResourceLifetime(filePath, lifetime);
        }
        const parameterNames = computePythonArityMetadata(fnNode).parameterNames;
        if (parameterNames.length > 0) {
          grouped['@scope.lexical-names'] = syntheticCapture(
            '@scope.lexical-names',
            fnNode,
            JSON.stringify(parameterNames),
          );
        }
        const synth = synthesizeReceiverTypeBinding(fnNode);
        if (synth !== null) out.push(synth);
        const entryResult = synthesizeEntryReceiverResult(fnNode);
        if (entryResult !== null) out.push(entryResult);
        out.push(...synthesizeConstructorFieldTypeBindings(fnNode));
        for (const depRef of synthesizeDependsReferences(fnNode)) {
          out.push(depRef);
          const callee = depRef['@reference.call.free'];
          if (callee) {
            dependsCalleeSites.add(`${callee.range.startLine}:${callee.range.startCol}`);
          }
        }
      }
      continue;
    }

    if (grouped['@declaration.function'] !== undefined) {
      // Synthesize arity captures on the declaration match so the
      // central scope-extractor picks them up alongside @declaration.name.
      // The anchor range is the function_definition itself — we resolve
      // the node and pipe it through the arity helper.
      const anchorCap = grouped['@declaration.function']!;
      // `@declaration.function` is captured directly on the `function_definition`
      // node (query: `(function_definition name: (identifier) @declaration.name)
      // @declaration.function`), so use the captured node, not a root re-walk.
      const anchorNode = nodeMap['@declaration.function']!;
      const fnNode = anchorNode.type === 'function_definition' ? anchorNode : null;
      if (fnNode !== null) {
        const method = pythonFunctionDefinitionLabel(fnNode, 'Function') === 'Method';
        recordInvocationDeclaration(filePath, fnNode, method, subtypeLineMapper);
        if (method) {
          delete grouped['@declaration.function'];
          grouped['@declaration.method'] = methodDeclarationCapture(anchorCap, fnNode);
          recordPythonSubtypeMethodShape(filePath, fnNode, subtypeLineMapper);
        }
        const arity = computePythonArityMetadata(fnNode);
        if (arity.parameterCount !== undefined) {
          grouped['@declaration.parameter-count'] = syntheticCapture(
            '@declaration.parameter-count',
            fnNode,
            String(arity.parameterCount),
          );
        }
        if (arity.requiredParameterCount !== undefined) {
          grouped['@declaration.required-parameter-count'] = syntheticCapture(
            '@declaration.required-parameter-count',
            fnNode,
            String(arity.requiredParameterCount),
          );
        }
        if (arity.parameterTypes !== undefined) {
          // Serialize as JSON so the consumer can round-trip without
          // inventing a quoting convention for type names that may
          // contain commas (`Dict[str, int]`).
          grouped['@declaration.parameter-types'] = syntheticCapture(
            '@declaration.parameter-types',
            fnNode,
            JSON.stringify(arity.parameterTypes),
          );
        }
      }
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(
        grouped,
        nodeMap['@reference.receiver'],
        undefined,
        pythonSubscriptSelectsElement,
      );
      out.push(grouped);
      continue;
    }

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    synthesizeReceiverChainCapture(
      grouped,
      nodeMap['@reference.receiver'],
      undefined,
      pythonSubscriptSelectsElement,
    );
    out.push(grouped);
  }

  out.push(...synthesizePythonInheritanceReferences(tree.rootNode));
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, PYTHON_CALLABLE_CAPTURE_OPTIONS));

  const references =
    dependsCalleeSites.size === 0
      ? out
      : out.filter((match) => {
          const value = match['@reference.read.identifier'] ?? match['@reference.value-ref'];
          return (
            value === undefined ||
            !dependsCalleeSites.has(`${value.range.startLine}:${value.range.startCol}`)
          );
        });
  const lexicalCaptures = spanReusedWithTargets(
    confineBranchRebindings(
      applyPythonLexicalBindings(
        references,
        tree.rootNode,
        filePath,
        notebookSegments === undefined ? undefined : (range) => remapRange(range, notebookSegments),
      ),
      tree.rootNode,
      parameterBranchArms,
    ),
    tree.rootNode,
  );
  if (notebookSegments !== undefined) {
    return lexicalCaptures.map((match) => remapCaptureMatch(match, notebookSegments));
  }
  return lexicalCaptures;
}

/**
 * Anchor a for-loop target's type binding on the loop header (`for l in xs`)
 * instead of the whole `for_statement` (#4483). A binding that reuses a
 * parameter's name owns it from the end of its anchor; anchored on the whole
 * loop, the body still read the parameter. A target that rebinds a parameter
 * is typed only in the loop body: the loop may run zero times, so it
 * continues untyped after it (`confineBranchRebindings`). The header still
 * holds the target, so the target's name claim keeps matching the fact.
 */
function narrowForTargetAnchor(grouped: Record<string, Capture>, alias: SyntaxNode | undefined) {
  if (alias?.type !== 'for_statement') return;
  const left = alias.childForFieldName('left');
  const right = alias.childForFieldName('right');
  if (left === null || right === null) return;
  grouped['@type-binding.alias'] = {
    name: '@type-binding.alias',
    range: {
      startLine: alias.startPosition.row + 1,
      startCol: alias.startPosition.column,
      endLine: right.endPosition.row + 1,
      endCol: right.endPosition.column,
    },
    text: `for ${left.text} in ${right.text}`,
  };
}

/** Anchors of a local's type binding; parameters, returns and receivers are not rebindings. */
const LOCAL_BINDING_TAGS = [
  '@type-binding.constructor',
  '@type-binding.alias',
  '@type-binding.annotation',
] as const;
const NON_LOCAL_BINDING_TAGS = [
  '@type-binding.parameter',
  '@type-binding.return',
  '@type-binding.self',
  '@type-binding.cls',
  '@type-binding.uncertain-receiver',
  '@type-binding.instance-field',
] as const;

/** Finds the branches around the declaration that binds a name. */
type BranchArmLookup = (declaration: SyntaxNode, name: string) => BranchArm[];

/** Find a local's write and the branches that contain it. */
function branchRebinding(match: CaptureMatch, root: SyntaxNode, armsAround: BranchArmLookup) {
  const tag = LOCAL_BINDING_TAGS.find((candidate) => match[candidate] !== undefined);
  const name = match['@type-binding.name']?.text;
  const anchor = tag === undefined ? undefined : match[tag];
  if (
    anchor === undefined ||
    name === undefined ||
    NON_LOCAL_BINDING_TAGS.some((candidate) => match[candidate] !== undefined)
  )
    return undefined;
  const { range } = anchor;
  const declaration = root.descendantForPosition(
    { row: range.startLine - 1, column: range.startCol },
    { row: range.endLine - 1, column: range.endCol },
  );
  const splits = armsAround(declaration, name);
  if (splits.length === 0) return undefined;
  return { declaration, splits, tag };
}

function pythonSettledArms(boundTypes: ReadonlyMap<number, ReadonlySet<string>>) {
  const typeKeys = new Map<number, string | undefined>();
  const boundType = (declaration: SyntaxNode): string | undefined => {
    if (typeKeys.has(declaration.id)) return typeKeys.get(declaration.id);
    const bound = boundTypes.get(declaration.id);
    const key = bound === undefined ? undefined : [...bound].sort(compareCodeUnits).join('\n');
    typeKeys.set(declaration.id, key);
    return key;
  };
  // The same text binds the same type in every arm only while no name it
  // reads is rebound in the branch: `p = u` after `u = A()` in one arm and
  // `u = B()` in the other binds two types. `parameterBranchArms` sets
  // `rebinds` with every `settledBy`; with no such check, nothing settles.
  return ({ settledBy, rebinds }: BranchArm): boolean => {
    if (settledBy === undefined || rebinds === undefined) return false;
    const first = settledBy[0] && boundType(settledBy[0]);
    if (first === undefined || !settledBy.every((node) => boundType(node) === first)) return false;
    return !first
      .split('\n')
      .flatMap((entry) => entry.slice(entry.indexOf('=') + 1).match(TYPE_NAME_PATTERN) ?? [])
      .some((name) => rebinds(name));
  };
}

/** The match's type binding alone, without the other facts it carries. */
function typeBindingOnly(match: CaptureMatch): CaptureMatch {
  const binding: Record<string, Capture> = {};
  for (const [key, capture] of Object.entries(match))
    if (key.startsWith('@type-binding.') || key.startsWith('@type.') || key.startsWith('@binding.'))
      binding[key] = capture;
  return binding;
}

function pythonResume(match: CaptureMatch, out: CaptureMatch[]) {
  const binding = typeBindingOnly(match);
  /** The binding again from the end of `from` to the end of `until`. */
  return (from: SyntaxNode, typed: boolean, until: SyntaxNode | undefined): void => {
    out.push({
      ...binding,
      '@type-binding.resume': nodeToCapture('@type-binding.resume', from),
      ...(typed
        ? {}
        : { '@type-binding.untyped': syntheticCapture('@type-binding.untyped', from, '') }),
      ...(until === undefined
        ? {}
        : { '@type-binding.extent': nodeToCapture('@type-binding.extent', until) }),
    });
  };
}

// Undefined stops this binding. A boolean describes whether the next arm
// still receives this declaration's concrete type.
function pythonTryContinuation(
  split: BranchArm,
  body: NonNullable<BranchArm['tryBody']>,
  outer: SyntaxNode | undefined,
  typed: boolean,
  resume: ReturnType<typeof pythonResume>,
): boolean | undefined {
  if (!typed) {
    resume(split.arm, false, outer);
    return false;
  }
  // A later binding in the body leaves the value a completed body ends with.
  if (!body.lastWrite) return undefined;
  // A handler can follow any part of the body; the `else` only all of it.
  if (body.handlers !== undefined) resume(split.arm, false, body.handlers);
  if (body.orElse !== undefined && body.handlers !== undefined)
    resume(body.handlers, true, body.orElse);
  if (body.final !== undefined)
    resume(body.orElse ?? body.handlers ?? split.arm, false, body.final);
  // The `else` or `finally` rebinds the name: its declarations decide past the `try`.
  if (body.after === undefined) return undefined;
  const after = body.after === 'typed';
  resume(split.join, after, outer);
  return after;
}

function pythonJumpContinuation(
  split: BranchArm,
  resume: ReturnType<typeof pythonResume>,
  awaited: boolean,
): boolean {
  // A jump took the rebinding past this join. A `try` body's handlers and
  // `finally` still follow it: something before the jump can raise.
  if (split.escapes) {
    if (split.tryBody !== undefined) resume(split.arm, false, split.join);
    // One out of a handler or the `else` still runs the `finally`.
    else if (split.final !== undefined) resume(split.join, false, split.final);
    return true;
  }
  // The loop runs its body again with this value: the body before the
  // rebinding (and a `while` condition) reads either value. The first pass
  // still reads the parameter, and `page = await page.next()` rarely changes
  // its class, so an awaited rebinding keeps the parameter's type there.
  if (split.loopsFrom !== undefined && !awaited) resume(split.loopsFrom, false, split.arm);
  return false;
}

function pythonBranchContinuations(
  splits: readonly BranchArm[],
  declaration: SyntaxNode,
  settles: (arm: BranchArm) => boolean,
  resume: ReturnType<typeof pythonResume>,
  awaited: boolean,
): void {
  // Whether the value reaching the current join is still this declaration's.
  let typed = true;
  for (const [index, split] of splits.entries()) {
    const outer = splits[index + 1]?.arm;
    if (pythonJumpContinuation(split, resume, awaited)) continue;
    // A jump landed here: from now on the name is one of several values.
    if (split.landed) typed = false;
    const body = split.tryBody;
    if (body !== undefined) {
      const result = pythonTryContinuation(split, body, outer, typed, resume);
      if (result === undefined) break;
      typed = result;
      continue;
    }
    const settled = split.definite === true || settles(split);
    // The last arm's assignment carries the settled type past the join; it
    // is the latest declaration there, so the name's claim agrees.
    if (settled && split.settledBy && split.settledBy.at(-1)?.id !== declaration.id) break;
    typed = settled;
    resume(split.join, settled, outer);
  }
}

/**
 * Confine the type fact of a rebinding to the branch arm that holds it (#4483;
 * see `branch-arms.ts`). `armsAround` picks the rebindings to confine. The fact
 * owns the name to the end of its arm (`@type-binding.extent`), so later
 * sibling arms keep the earlier binding. After the statement that joins the arms
 * (`@type-binding.resume`) the arm may not have run, so the name continues
 * with no type (`@type-binding.untyped`): neither the earlier binding's nor the
 * arm's. Only when every arm of a branch that always runs one, and reaches
 * the join, ends by assigning the name the same way does the type continue
 * past the join. An arm that jumps out continues only where the jump lands,
 * and untyped in the handlers and `finally` of each `try` body it leaves and
 * in the `finally` of each handler or `else` it leaves.
 * A `try` body's handlers and `finally` read the name untyped; its `else`,
 * and the code past the `try` when no handler finishes normally, keep the
 * type. A loop body that runs again with the rebinding's value reads the
 * name untyped from where each iteration starts (`loopsFrom`), except when
 * the rebinding is awaited.
 */
function confineBranchRebindings(
  matches: readonly CaptureMatch[],
  root: SyntaxNode,
  armsAround: BranchArmLookup,
): readonly CaptureMatch[] {
  const rebindings = new Map<CaptureMatch, { declaration: SyntaxNode; splits: BranchArm[] }>();
  // What each rebinding declaration's matches bind, to compare settling arms.
  const boundTypes = new Map<number, Set<string>>();
  for (const match of matches) {
    const rebinding = branchRebinding(match, root, armsAround);
    if (rebinding === undefined) continue;
    const { declaration, tag } = rebinding;
    rebindings.set(match, rebinding);
    let bound = boundTypes.get(declaration.id);
    if (bound === undefined) {
      bound = new Set();
      boundTypes.set(declaration.id, bound);
    }
    bound.add(`${tag}=${match['@type-binding.type']?.text ?? ''}`);
  }
  if (rebindings.size === 0) return matches;
  const settles = pythonSettledArms(boundTypes);

  const out: CaptureMatch[] = [];
  for (const match of matches) {
    const rebinding = rebindings.get(match);
    if (rebinding === undefined) {
      out.push(match);
      continue;
    }
    const { declaration, splits } = rebinding;
    if (splits[0]?.skipped) continue;
    out.push({
      ...match,
      '@type-binding.extent': nodeToCapture('@type-binding.extent', splits[0].arm),
    });
    const resume = pythonResume(match, out);
    const awaited = match['@_awaited-call'] !== undefined;
    pythonBranchContinuations(splits, declaration, settles, resume, awaited);
  }
  return out;
}

/**
 * Let each binding of a reused `with` target own the name from its own end on,
 * within the branch arm that holds it. A scope keeps one type per name, so
 * without these spans `with A() as s: ...` followed by `with B() as s: ...`
 * types only the calls after the last one. The scope's own type stays, for a
 * nested function that reads the name later.
 */
function spanReusedWithTargets(
  matches: readonly CaptureMatch[],
  root: SyntaxNode,
): readonly CaptureMatch[] {
  const bindingsByName = new Map<string, CaptureMatch[]>();
  for (const match of matches) {
    const name = match['@type-binding.name']?.text;
    const scope = match['@binding.scope']?.text;
    if (name === undefined || scope === undefined) continue;
    const key = `${scope}\n${name}`;
    const bindings = bindingsByName.get(key);
    if (bindings === undefined) bindingsByName.set(key, [match]);
    else bindings.push(match);
  }
  const extent = nodeToCapture('@type-binding.extent', root);
  const reused = [...bindingsByName.values()].filter(isReusedWithTarget).flat();
  if (reused.length === 0) return matches;
  const spans = confineBranchRebindings(reused, root, bindingBranchArms).map((match) => ({
    '@type-binding.extent': extent,
    ...typeBindingOnly(match),
  }));
  return [...matches, ...spans];
}

/** A declared type outranks every write, and a parameter's rebindings already
 * have their spans (`confineBranchRebindings`). */
function isReusedWithTarget(bindings: readonly CaptureMatch[]): boolean {
  return (
    bindings.length > 1 &&
    bindings.some((match) => match['@_context-manager'] !== undefined) &&
    bindings.every(isUnconfinedInferredBinding)
  );
}

function isUnconfinedInferredBinding(match: CaptureMatch): boolean {
  return (
    (match['@type-binding.constructor'] ?? match['@type-binding.alias']) !== undefined &&
    match['@type-binding.extent'] === undefined &&
    match['@type-binding.resume'] === undefined &&
    NON_LOCAL_BINDING_TAGS.every((tag) => match[tag] === undefined)
  );
}

/** The names a written type reads (`models.User`, `list[User]`, `"User"`). */
const TYPE_NAME_PATTERN = /[\p{L}_][\p{L}\p{N}_]*/gu;

function resolveNotebookCaptureSource(
  sourceText: string,
  cachedTree: ReturnType<ReturnType<typeof getPythonParser>['parse']> | undefined,
  sourceMeta?: {
    sourceKind?: 'full-file' | 'pre-extracted-script';
    notebookSegments?: readonly NotebookLineSegment[];
  },
): {
  parseText: string;
  tree: ReturnType<ReturnType<typeof getPythonParser>['parse']> | undefined;
  notebookSegments?: readonly NotebookLineSegment[];
} | null {
  if (sourceMeta?.notebookSegments) {
    return {
      parseText: sourceText,
      tree: cachedTree,
      notebookSegments: sourceMeta.notebookSegments,
    };
  }
  const extracted = extractNotebookPython(sourceText);
  if (extracted === null) {
    if (sourceMeta?.sourceKind === 'pre-extracted-script') {
      return { parseText: sourceText, tree: cachedTree };
    }
    return null;
  }
  return {
    parseText: extracted.pythonSource,
    tree: sourceMeta?.sourceKind === 'pre-extracted-script' ? cachedTree : undefined,
    notebookSegments: extracted.segments,
  };
}

function remapRange(range: Range, segments: readonly NotebookLineSegment[]): Range {
  return {
    ...range,
    startLine: mapExtractLine(range.startLine - 1, segments) + 1,
    endLine: mapExtractLine(range.endLine - 1, segments) + 1,
  };
}

function remapCaptureMatch(
  match: CaptureMatch,
  segments: readonly NotebookLineSegment[],
): CaptureMatch {
  const next: Record<string, Capture> = {};
  for (const [key, cap] of Object.entries(match)) {
    next[key] = { ...cap, range: remapRange(cap.range, segments) };
  }
  return next;
}

/**
 * Record fixed positional argument counts for inferred method results
 * and missing-member subtype dispatch, and the keywords of a member call for
 * union argument binding. Ordinary reference arity stays unchanged: count-only
 * metadata cannot model Python keyword binding or definition order. A call that
 * unpacks `*` or `**` arguments is recorded for neither.
 */
function recordPythonSubtypeCallShape(
  grouped: Record<string, Capture>,
  nodeMap: Readonly<Record<string, SyntaxNode>>,
  resultCalls: ReadonlySet<number>,
  filePath: string,
  mapLine?: (line: number) => number,
): void {
  const callTag = (['@reference.call.free', '@reference.call.member'] as const).find(
    (tag) => grouped[tag] !== undefined,
  );
  if (callTag === undefined) return;

  // Decorator references use the same call tags but are anchored on a
  // `decorator`, not a `call`, so they intentionally retain their old shape.
  const callNode = nodeMap[callTag];
  if (callNode === undefined || callNode.type !== 'call') return;

  const argumentList = callNode.childForFieldName('arguments');
  if (argumentList === null || argumentList.type !== 'argument_list') return;

  const args = argumentList.namedChildren.filter(
    (child): child is SyntaxNode => child !== null && child.type !== 'comment',
  );
  recordInvocationArguments(filePath, callNode, nodeMap['@reference.name'], args, mapLine);
  if (args.some((arg) => arg.type === 'list_splat' || arg.type === 'dictionary_splat')) return;
  const selector = callTag === '@reference.call.member' ? nodeMap['@reference.name'] : undefined;
  if (selector && resultCalls.has(callNode.id)) {
    recordPythonChainedArguments(filePath, selector, mapLine);
  }
  if (args.some((arg) => arg.type === 'keyword_argument')) {
    if (!selector) return;
    const shape = pythonCallShapeOf(callNode);
    if (shape) recordPythonKeywordCall(filePath, selector, shape, mapLine);
    return;
  }
  recordPythonSimplePositionalCall(filePath, callNode, args.length, mapLine, selector);
}

/** A call receiver, an assigned value, or the expression in a return statement. */
function resultExpression(context: SyntaxNode): SyntaxNode | null {
  switch (context.type) {
    case 'call': {
      const callee = context.childForFieldName('function');
      return callee?.type === 'attribute' ? callee.childForFieldName('object') : null;
    }
    case 'assignment':
      return context.childForFieldName('left')?.type === 'identifier'
        ? context.childForFieldName('right')
        : null;
    default:
      return context.firstNamedChild;
  }
}

/** Each `.parent` lookup walks from the root. Collect producer calls from their consumers
 * once so a chain uses linear time even when it contains thousands of member calls. */
function resultProducingMembers(root: SyntaxNode): ReadonlySet<number> {
  const calls = new Set<number>();
  for (const context of root.descendantsOfType(['call', 'assignment', 'return_statement'])) {
    const value = resultExpression(context);
    if (!value) continue;
    const call = unwrapTransparentReceiver(value);
    if (call.type !== 'call' || call.childForFieldName('function')?.type !== 'attribute') continue;
    if (context.type !== 'return_statement' || isPythonDelegatedCall(call)) calls.add(call.id);
  }
  return calls;
}

/**
 * Synthesize `@reference.inherits` captures from Python class superclass
 * lists so the registry-primary scope-resolution path emits EXTENDS edges
 * (mirrors C#'s `synthesizeCsharpInheritanceReferences` / C++'s
 * `emitCppInheritanceCaptures` / TypeScript's `synthesizeTsInheritanceReferences`).
 * Without this, Python inheritance edges came only from the legacy
 * heritage-capture leg (removed in #942), which is dropped for registry-primary
 * languages in the worker pipeline (issue #1951).
 *
 * Scope matches the legacy Python heritage leg (config-driven since #1940):
 * every direct base in the `superclasses` `argument_list`, resolved to its bare
 * simple name. Three base shapes that the previous synth DROPPED — and so
 * silently omitted in production while the legacy heritage leg captured them
 * — are now handled (#1951):
 *
 *   - `class C(pkg.Base)`     → `attribute`  (trailing `.attribute` id → `Base`)
 *   - `class C(pkg.sub.Base)` → nested `attribute` (recurse → `Base`)
 *   - `class C(Generic[T])`   → `subscript`  (`.value` id → `Generic`)
 *
 * The bare-name text MUST agree with `normalizeSupertypeName` (the legacy leg's
 * reduction in heritage-extractors/supertype-alternation.ts) so both legs emit
 * the same edge under the CI scope-parity gate: `pkg.Base` → `Base`,
 * `Generic[T]` → `Generic`, `pkg.Container[str]` → `Container`. Verified by a
 * real tree-sitter-python parse. The simple `identifier` base keeps its exact
 * prior capture (the base node itself).
 *
 * Tuple/multi bases (`class C(A, pkg.B, Gen[T])`) already iterate here — each
 * `argument_list` named child is one base. Python has no interfaces, so every
 * base resolves to a Class and the central `preEmitInheritanceEdges` pass emits
 * EXTENDS; the EXTENDS-vs-IMPLEMENTS split is decided downstream from the
 * resolved target's symbol kind, so all bases are emitted with the same
 * `inherits` kind here.
 */
function synthesizePythonInheritanceReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (node.type !== 'class_definition') return;
    const superclasses = node.childForFieldName('superclasses');
    if (superclasses === null || superclasses.type !== 'argument_list') return;
    for (let i = 0; i < superclasses.namedChildCount; i++) {
      const base = superclasses.namedChild(i);
      if (base === null) continue;
      const nameNode = pythonBaseLookupNameNode(base);
      if (nameNode === null) continue;
      out.push({
        '@reference.inherits': nodeToCapture('@reference.inherits', base),
        '@reference.name': nodeToCapture('@reference.name', nameNode),
      });
    }
  });
  return out;
}

/**
 * Reduce a Python superclass base node to the bare simple-identifier node whose
 * `.text` is the lookup name `findClassBindingInScope` resolves. Mirrors the
 * TypeScript `terminalTsTypeNameNode` / C++ `extractBaseLookupName` reference
 * patterns, and its returned node's `.text` is contractually equal to
 * `normalizeSupertypeName(base)` for every shape (real-parse verified):
 *
 *   - `identifier`  (`Base`)            → the node itself
 *   - `attribute`   (`pkg.Base`,
 *                    `pkg.sub.Base`)    → trailing `attribute:` identifier → `Base`
 *   - `subscript`   (`Generic[T]`,
 *                    `pkg.Container[T]`)→ `value:` (recurse, strips `[...]` and
 *                                          any qualifier) → `Generic` / `Container`
 *
 * Returns null for any other shape (no leaf identifier reachable), so it never
 * emits a spurious edge.
 */
function pythonBaseLookupNameNode(base: SyntaxNode): SyntaxNode | null {
  switch (base.type) {
    case 'identifier':
      return base;
    case 'attribute': {
      // `pkg.Base` / `pkg.sub.Base`: the `attribute:` field is the trailing
      // simple-identifier segment (`Base`); recurse so chained dotted paths
      // still resolve to the final identifier.
      const attr = base.childForFieldName('attribute');
      return attr === null ? null : pythonBaseLookupNameNode(attr);
    }
    case 'subscript': {
      // `Generic[T]` / `pkg.Container[str]`: the `value:` field is the
      // subscripted base (identifier or attribute); recurse to strip the
      // `[...]` slice and any qualifier, reaching the bare base name.
      const value = base.childForFieldName('value');
      return value === null ? null : pythonBaseLookupNameNode(value);
    }
    default:
      return null;
  }
}

function scopeExtractionError(stage: string, filePath: string, err: unknown): Error {
  const reason = err instanceof Error ? err.message : String(err);
  return new Error(
    `[python] tree-sitter ${stage} failed for ${filePath}: ${reason}; skipping scope extraction for this file`,
  );
}
