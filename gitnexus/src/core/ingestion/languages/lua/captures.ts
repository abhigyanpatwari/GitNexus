/**
 * Lua scope-capture emitter (RFC #909 Ring 3).
 *
 * Minimal grouping: parse (or reuse the worker's cached AST) → run the scope
 * query → group each match's captures into a CaptureMatch keyed by `@name`.
 * No Ruby-style decomposition, no YARD, and no static type inference. Lua
 * require imports are collected structurally so positional local/RHS pairing
 * remains correct for multi-assignment and parenthesis-free forms. Lua
 * callable-value-flow facts are synthesized
 * through the shared provider contract below.
 *
 * Side effect: also runs the heritage + method-owner queries against the same
 * AST and stashes the pairs into the capture-side-channel map, so the main-
 * thread `emitLuaHeritageEdges` hook can emit EXTENDS + HAS_METHOD edges
 * WITHOUT re-reading or re-parsing the file (#1983 no-main-thread-re-parse).
 *
 * The central ScopeExtractor partitions the capture output by prefix
 * (@scope.* / @declaration.* / @import.* / @reference.*) and builds the scope
 * tree, declarations, imports, and reference sites that finalize turns into
 * CALLS + IMPORTS edges.
 */
import Parser from 'tree-sitter';
import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture } from '../../utils/ast-helpers.js';
import { getLuaParser, getLuaScopeQuery, getHeritageQuery, getMethodOwnerQuery } from './query.js';
import { stripLuaString } from './interpret.js';
import {
  setLuaHeritageFacts,
  clearLuaHeritageFactsForFile,
  type LuaExtendsPair,
  type LuaMethodOwnerPair,
  type LuaReturnedField,
  type LuaCallableAlias,
} from './capture-side-channel.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';

const LUA_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set([
    'function_definition_statement',
    'local_function_definition_statement',
    'function_definition',
  ]),
  callNodeTypes: new Set(['call']),
  parameterListNodeTypes: new Set(['parameter_list', 'argument_list']),
  parameterNodeTypes: new Set(['identifier', 'vararg_expression']),
  bindingNodeTypes: new Set(['local_variable_declaration']),
  assignmentNodeTypes: new Set(['variable_assignment']),
  identifierNodeTypes: new Set(['identifier']),
  functionScopedValueBindings: true,
  extractAssignment: (node: Parser.SyntaxNode) => {
    if (node.type !== 'local_variable_declaration' && node.type !== 'variable_assignment') {
      return undefined;
    }
    const destinations =
      node.namedChildren.find((child) => child.type === 'variable_list')?.namedChildren ?? [];
    const sources =
      node.namedChildren.find((child) => child.type === 'expression_list')?.namedChildren ?? [];
    if (destinations.length === 0 || sources.length === 0) return [];
    return destinations.slice(0, sources.length).flatMap((destination, index) => {
      const source = sources[index];
      const simpleDestination =
        destination.type === 'variable' &&
        destination.childForFieldName('name')?.type === 'identifier' &&
        destination.childForFieldName('table') === null &&
        destination.childForFieldName('field') === null;
      const simpleSource =
        source?.type === 'variable' &&
        source.childForFieldName('name')?.type === 'identifier' &&
        source.childForFieldName('table') === null &&
        source.childForFieldName('field') === null;
      return simpleDestination && simpleSource && source !== undefined
        ? [{ destination, source }]
        : [];
    });
  },
} as const;

function unwrapLuaParenthesized(
  node: Parser.SyntaxNode | null | undefined,
): Parser.SyntaxNode | null {
  let current: Parser.SyntaxNode | null = node ?? null;
  while (current?.type === 'parenthesized_expression') {
    current = current.namedChildren[0] ?? null;
  }
  return current;
}

function isMiddleclassCall(node: Parser.SyntaxNode | undefined): boolean {
  if (node?.type !== 'call') return false;
  const fn = node.childForFieldName('function');
  return fn?.type === 'variable' && fn.childForFieldName('name')?.text === 'middleclass';
}

function isRequireCall(node: Parser.SyntaxNode): boolean {
  if (node.type !== 'call') return false;
  const fn = node.childForFieldName('function');
  return fn?.type === 'variable' && fn.childForFieldName('name')?.text === 'require';
}

function requireStringNode(call: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
  const args = call.childForFieldName('arguments');
  if (args === null) return undefined;
  const first = args.namedChildren[0];
  if (first?.type === 'string') return first;
  if (first?.type === 'expression_list' && first.namedChildren[0]?.type === 'string') {
    return first.namedChildren[0];
  }
  return undefined;
}

function importCapture(
  statement: Parser.SyntaxNode,
  source: Parser.SyntaxNode,
  localName?: Parser.SyntaxNode,
): CaptureMatch {
  const match: Record<string, Capture> = {
    '@import.statement': nodeToCapture('@import.statement', statement),
    '@import.source': nodeToCapture('@import.source', source),
  };
  if (localName !== undefined) {
    match['@import.localName'] = nodeToCapture('@import.localName', localName);
  }
  return match;
}

function collectLuaImportCaptures(root: Parser.SyntaxNode): readonly CaptureMatch[] {
  const out: CaptureMatch[] = [];

  const visit = (node: Parser.SyntaxNode, suppressed: ReadonlySet<Parser.SyntaxNode>): void => {
    if (node.type === 'local_variable_declaration') {
      const variables =
        node.namedChildren.find((child) => child.type === 'variable_list')?.namedChildren ?? [];
      const expressions =
        node.namedChildren.find((child) => child.type === 'expression_list')?.namedChildren ?? [];
      const names = variables
        .map((variable) => variable.childForFieldName('name'))
        .filter((name): name is Parser.SyntaxNode => name?.type === 'identifier');

      // Pair by source position. Never reuse an RHS for multiple LHS names.
      const pairedRequires = new Set<Parser.SyntaxNode>();
      for (let i = 0; i < Math.min(names.length, expressions.length); i++) {
        const expression = unwrapLuaParenthesized(expressions[i]);
        if (expression === null || !isRequireCall(expression)) continue;
        const source = requireStringNode(expression);
        if (source !== undefined) {
          pairedRequires.add(expression);
          out.push(importCapture(node, source, names[i]));
        }
      }

      // Keep walking all initializer descendants. Direct require calls are
      // suppressed because they already have their positional local binding;
      // nested calls (function bodies, wrappers, and other expressions) still
      // need their own IMPORTS edge.
      for (const child of node.namedChildren) visit(child, pairedRequires);
      return;
    }

    if (isRequireCall(node)) {
      if (suppressed.has(node)) {
        for (const child of node.namedChildren) visit(child, suppressed);
        return;
      }
      const source = requireStringNode(node);
      if (source !== undefined) {
        out.push(importCapture(node, source));
      }
    }

    for (const child of node.namedChildren) visit(child, suppressed);
  };

  visit(root, new Set());
  return out;
}

/**
 * Capture callable local bindings by source/destination position.
 *
 * A tree-sitter query that independently matches `variable_list` and a
 * function-valued `expression_list` cross-pairs Lua multi-assignment:
 * `local value, callback = 1, function() end` must name only `callback` as a
 * closure. Keep the positional pairing in the same structural walk used by
 * import capture collection.
 */
function collectLuaCallableBindingCaptures(root: Parser.SyntaxNode): readonly CaptureMatch[] {
  const out: CaptureMatch[] = [];
  const visit = (node: Parser.SyntaxNode, inFunction: boolean): void => {
    const nextInFunction =
      inFunction ||
      node.type === 'function_definition_statement' ||
      node.type === 'local_function_definition_statement' ||
      node.type === 'function_definition';
    if (node.type === 'local_variable_declaration') {
      const variables =
        node.namedChildren.find((child) => child.type === 'variable_list')?.namedChildren ?? [];
      const sources =
        node.namedChildren.find((child) => child.type === 'expression_list')?.namedChildren ?? [];
      for (let index = 0; index < variables.length; index++) {
        const destination = variables[index];
        const source = sources[index];
        const name = destination?.childForFieldName('name');
        if (
          destination?.type !== 'variable' ||
          destination.childForFieldName('table') !== null ||
          destination.childForFieldName('field') !== null ||
          name?.type !== 'identifier'
        ) {
          continue;
        }
        if (source?.type === 'function_definition') {
          out.push({
            '@declaration.function': nodeToCapture('@declaration.function', node),
            '@declaration.name': nodeToCapture('@declaration.name', name),
          });
        } else if (source?.type === 'variable') {
          out.push({
            '@declaration.variable': nodeToCapture('@declaration.variable', node),
            '@declaration.name': nodeToCapture('@declaration.name', name),
          });
        } else if (inFunction) {
          // Record other function-local bindings so inner scopes shadow outer
          // module-level callable aliases (e.g. `local fn = 1; fn()`).
          const unwrapped = unwrapLuaParenthesized(source);
          if (unwrapped !== null && (isRequireCall(unwrapped) || isMiddleclassCall(unwrapped))) {
            continue;
          }
          out.push({
            '@declaration.variable': nodeToCapture('@declaration.variable', name),
            '@declaration.name': nodeToCapture('@declaration.name', name),
          });
        }
      }
    }
    for (const child of node.namedChildren) visit(child, nextInFunction);
  };
  visit(root, false);
  return out;
}

function collectLuaMiddleclassCaptures(root: Parser.SyntaxNode): readonly CaptureMatch[] {
  const out: CaptureMatch[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'local_variable_declaration') {
      const variables =
        node.namedChildren.find((child) => child.type === 'variable_list')?.namedChildren ?? [];
      const sources =
        node.namedChildren.find((child) => child.type === 'expression_list')?.namedChildren ?? [];
      const count = Math.min(variables.length, sources.length);
      for (let index = 0; index < count; index++) {
        const destination = variables[index];
        const source = sources[index];
        const name = destination?.childForFieldName('name');
        if (
          destination?.type !== 'variable' ||
          destination.childForFieldName('table') !== null ||
          destination.childForFieldName('field') !== null ||
          name?.type !== 'identifier' ||
          !isMiddleclassCall(source)
        ) {
          continue;
        }
        out.push({
          '@declaration.class': nodeToCapture('@declaration.class', node),
          '@declaration.name': nodeToCapture('@declaration.name', name),
        });
      }
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(root);
  return out;
}

function collectLuaModuleReturns(root: Parser.SyntaxNode): readonly Parser.SyntaxNode[] {
  const returns: Parser.SyntaxNode[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    for (const child of node.namedChildren) {
      if (LUA_CALLABLE_CAPTURE_OPTIONS.functionNodeTypes.has(child.type)) continue;
      if (child.type === 'return_statement') {
        returns.push(child);
        continue;
      }
      visit(child);
    }
  };
  visit(root);
  return returns;
}

function collectLuaReturnedNames(root: Parser.SyntaxNode): readonly string[] {
  const returnedNames: string[] = [];
  for (const node of collectLuaModuleReturns(root)) {
    const expressionList = node.namedChildren.find((child) => child.type === 'expression_list');
    const first = unwrapLuaParenthesized(expressionList?.namedChildren[0]);
    const name = first?.childForFieldName('name');
    if (name?.type === 'identifier') returnedNames.push(name.text);
  }
  return returnedNames;
}

function collectLuaReturnedFields(root: Parser.SyntaxNode): readonly LuaReturnedField[] {
  const returnedFields: LuaReturnedField[] = [];
  for (const node of collectLuaModuleReturns(root)) {
    const expressionList = node.namedChildren.find((child) => child.type === 'expression_list');
    const table = unwrapLuaParenthesized(expressionList?.namedChildren[0]);
    if (table?.type !== 'table') continue;
    const fields = table.namedChildren.find((child) => child.type === 'field_list');
    for (const field of fields?.namedChildren ?? []) {
      if (field.type !== 'field') continue;
      const key = field.childForFieldName('key');
      const value = unwrapLuaParenthesized(field.childForFieldName('value'));
      if ((key?.type !== 'identifier' && key?.type !== 'string') || value?.type !== 'variable')
        continue;
      const localName = value.childForFieldName('name');
      if (localName?.type !== 'identifier') continue;
      returnedFields.push({ exportName: stripLuaString(key.text), localName: localName.text });
    }
  }
  return returnedFields;
}

function collectLuaAssignmentMethodCaptures(root: Parser.SyntaxNode): {
  readonly captures: readonly CaptureMatch[];
  readonly methodOwners: readonly LuaMethodOwnerPair[];
} {
  const captures: CaptureMatch[] = [];
  const methodOwners: LuaMethodOwnerPair[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'variable_assignment') {
      const variables =
        node.namedChildren.find((child) => child.type === 'variable_list')?.namedChildren ?? [];
      const values =
        node.namedChildren.find((child) => child.type === 'expression_list')?.namedChildren ?? [];
      for (let index = 0; index < Math.min(variables.length, values.length); index++) {
        const variable = variables[index];
        const value = values[index];
        const owner = variable?.childForFieldName('table');
        const method = variable?.childForFieldName('field');
        if (
          variable?.type !== 'variable' ||
          owner?.type !== 'identifier' ||
          (method?.type !== 'identifier' && method?.type !== 'string') ||
          value?.type !== 'function_definition'
        ) {
          continue;
        }
        let enclosing = node.parent;
        let nestedInFunction = false;
        while (enclosing !== null) {
          if (
            enclosing.type === 'function_definition_statement' ||
            enclosing.type === 'local_function_definition_statement' ||
            enclosing.type === 'function_definition'
          ) {
            nestedInFunction = true;
            break;
          }
          enclosing = enclosing.parent;
        }
        if (nestedInFunction) {
          continue;
        }
        const methodName = method.type === 'string' ? stripLuaString(method.text) : method.text;
        const match: Record<string, Capture> = {
          '@declaration.method': nodeToCapture('@declaration.method', value),
          '@declaration.name': {
            ...nodeToCapture('@declaration.name', method),
            text: methodName,
          },
        };
        addLuaArityCaptures(match, value);
        captures.push(match);
        methodOwners.push({
          owner: owner.text,
          method: methodName,
          defRow: value.startPosition.row,
          defCol: value.startPosition.column,
          defEndRow: value.endPosition.row,
        });
      }
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(root);
  return { captures, methodOwners };
}

function collectLuaCallableAliases(root: Parser.SyntaxNode): readonly LuaCallableAlias[] {
  const candidates = new Map<string, string>();
  const invalidated = new Set<string>();
  const visit = (node: Parser.SyntaxNode, inFunction: boolean): void => {
    if (!inFunction) {
      if (node.type === 'local_function_definition_statement') {
        const name = node.childForFieldName('name');
        if (name?.type === 'identifier') {
          invalidated.add(name.text);
        }
      } else if (node.type === 'function_definition_statement') {
        const name = node.childForFieldName('name');
        if (name?.type === 'identifier' && candidates.has(name.text)) {
          invalidated.add(name.text);
        }
      }
    }
    const nextInFunction =
      inFunction ||
      node.type === 'function_definition_statement' ||
      node.type === 'local_function_definition_statement' ||
      node.type === 'function_definition';
    if (node.type === 'local_variable_declaration' || node.type === 'variable_assignment') {
      const destinations =
        node.namedChildren.find((child) => child.type === 'variable_list')?.namedChildren ?? [];
      const sources =
        node.namedChildren.find((child) => child.type === 'expression_list')?.namedChildren ?? [];
      for (let index = 0; index < destinations.length; index++) {
        const destination = destinations[index];
        const destinationName =
          destination?.type === 'variable' &&
          destination.childForFieldName('name')?.type === 'identifier' &&
          destination.childForFieldName('table') === null &&
          destination.childForFieldName('field') === null
            ? destination.childForFieldName('name')?.text
            : undefined;
        if (destinationName === undefined) continue;
        if (nextInFunction) {
          // Non-local assignment inside a function can mutate a module-level
          // binding; fail closed for that destination.
          if (node.type === 'variable_assignment') {
            invalidated.add(destinationName);
          }
          continue;
        }
        const source = sources[index];
        const sourceIsStaticMember =
          source?.type === 'variable' &&
          source.childForFieldName('table')?.type === 'identifier' &&
          (source.childForFieldName('field')?.type === 'identifier' ||
            source.childForFieldName('method')?.type === 'identifier');
        const sourceIsSimple =
          source?.type === 'variable' &&
          source.childForFieldName('name')?.type === 'identifier' &&
          source.childForFieldName('table') === null &&
          source.childForFieldName('field') === null;
        if (source !== undefined && (sourceIsStaticMember || sourceIsSimple)) {
          if (candidates.has(destinationName)) {
            invalidated.add(destinationName);
          } else {
            candidates.set(destinationName, source.text);
          }
        } else {
          // Any non-alias write (e.g. `answer = nil`, `local answer = factory()`)
          // invalidates this destination so overwritten aliases stay dropped.
          invalidated.add(destinationName);
        }
      }
    }
    for (const child of node.namedChildren) visit(child, nextInFunction);
  };
  visit(root, false);
  const aliases: LuaCallableAlias[] = [];
  for (const [destination, source] of candidates) {
    if (!invalidated.has(destination)) {
      aliases.push({ destination, source });
    }
  }
  return aliases;
}

function addLuaArityCaptures(
  match: Record<string, Capture>,
  functionNode: Parser.SyntaxNode,
): void {
  const parameters = functionNode.childForFieldName('parameters');
  if (
    parameters === null ||
    !LUA_CALLABLE_CAPTURE_OPTIONS.parameterListNodeTypes.has(parameters.type)
  )
    return;
  const hasVararg = parameters.namedChildren.some((child) => child.type === 'vararg_expression');
  const fixedCount = parameters.namedChildren.filter(
    (child) => child.type !== 'vararg_expression',
  ).length;
  match['@declaration.parameter-count'] = {
    ...nodeToCapture('@declaration.parameter-count', parameters),
    text: hasVararg ? '' : String(fixedCount),
  };
  match['@declaration.required-parameter-count'] = {
    ...nodeToCapture('@declaration.required-parameter-count', parameters),
    text: String(fixedCount),
  };
  match['@declaration.parameter-types'] = {
    ...nodeToCapture('@declaration.parameter-types', parameters),
    text: JSON.stringify(hasVararg ? ['params'] : []),
  };
}

export function emitLuaScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  let tree: Parser.Tree;
  if (cachedTree !== undefined && cachedTree !== null) {
    tree = cachedTree as Parser.Tree;
  } else {
    tree = parseSourceSafe(getLuaParser(), sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
  }

  const out: CaptureMatch[] = [];
  for (const match of getLuaScopeQuery().matches(tree.rootNode)) {
    const grouped: Record<string, Capture> = {};
    for (const c of match.captures) {
      const tag = '@' + c.name;
      // Skip tree-sitter predicate captures (e.g. @_req used by #eq?).
      if (tag.startsWith('@_')) continue;
      if (grouped[tag] === undefined) grouped[tag] = nodeToCapture(tag, c.node);
    }
    if (Object.keys(grouped).length === 0) continue;
    // middleclass `class("Name", ...)` / `class([[Name]])`: strip the string
    // delimiters so the Class node is named `BattleSkill`, not `"BattleSkill"`.
    // tree-sitter-lua's string node has no content child, so .text carries them.
    const nameCap = grouped['@declaration.name'];
    if (grouped['@declaration.class'] !== undefined && nameCap !== undefined) {
      const stripped = stripLuaString(nameCap.text);
      if (stripped !== nameCap.text) {
        grouped['@declaration.name'] = { ...nameCap, text: stripped };
      }
    }
    const declarationNode = match.captures.find(
      (capture) => capture.name === 'declaration.function' || capture.name === 'declaration.method',
    )?.node;
    if (declarationNode !== undefined) addLuaArityCaptures(grouped, declarationNode);
    out.push(grouped);
  }

  out.push(...collectLuaMiddleclassCaptures(tree.rootNode));
  out.push(...collectLuaCallableBindingCaptures(tree.rootNode));

  // Imports are collected structurally instead of through the generic query:
  // the AST lists preserve positional local/RHS pairing and support all Lua
  // string-call forms without producing a cross-product of captures.
  out.push(...collectLuaImportCaptures(tree.rootNode));
  const assignmentMethods = collectLuaAssignmentMethodCaptures(tree.rootNode);
  out.push(...assignmentMethods.captures);
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, LUA_CALLABLE_CAPTURE_OPTIONS));

  // Heritage pairs (middleclass EXTENDS + HAS_METHOD) — collected here in the
  // worker where the AST is live, snapshotted onto ParsedFile.captureSideChannel
  // by `collectLuaCaptureSideChannel`, consumed by `emitLuaHeritageEdges`.
  const extendsPairs: LuaExtendsPair[] = [];
  for (const m of getHeritageQuery().matches(tree.rootNode)) {
    const caps: Record<string, Parser.SyntaxNode> = {};
    for (const c of m.captures) caps[c.name] = c.node;
    const child = stripLuaString(caps['child.name']?.text ?? '');
    const parent =
      caps['parent.name']?.text ??
      (caps['parent.module'] !== undefined && caps['parent.field'] !== undefined
        ? `${caps['parent.module'].text}.${caps['parent.field'].text}`
        : undefined);
    if (child.length > 0 && parent !== undefined) {
      extendsPairs.push({ child, parent });
    }
  }
  const methodOwners: LuaMethodOwnerPair[] = [...assignmentMethods.methodOwners];
  for (const m of getMethodOwnerQuery().matches(tree.rootNode)) {
    const caps: Record<string, Parser.SyntaxNode> = {};
    for (const c of m.captures) caps[c.name] = c.node;
    const owner = caps['method.owner']?.text;
    const method = caps['method.name']?.text;
    const defNode = caps['method.def'];
    if (owner === undefined || method === undefined || defNode === undefined) continue;
    let enclosing = defNode.parent;
    let nestedInFunction = false;
    while (enclosing !== null) {
      if (
        enclosing.type === 'function_definition_statement' ||
        enclosing.type === 'local_function_definition_statement' ||
        enclosing.type === 'function_definition'
      ) {
        nestedInFunction = true;
        break;
      }
      enclosing = enclosing.parent;
    }
    if (nestedInFunction) continue;
    methodOwners.push({
      owner,
      method: stripLuaString(method),
      defRow: defNode.startPosition.row,
      defCol: defNode.startPosition.column,
      defEndRow: defNode.endPosition.row,
    });
  }
  const classNames = new Set(
    out
      .filter((match) => match['@declaration.class'] !== undefined)
      .map((match) => match['@declaration.name']?.text)
      .filter((name): name is string => name !== undefined),
  );
  const rawReturnedNames = collectLuaReturnedNames(tree.rootNode);
  const methodOwnerNames = new Set(methodOwners.map((pair) => pair.owner));
  const returnedValues = rawReturnedNames.filter((name) => methodOwnerNames.has(name));
  const returnedNames = rawReturnedNames.filter((name) => classNames.has(name));
  const returnedFields = collectLuaReturnedFields(tree.rootNode);
  const callableAliases = collectLuaCallableAliases(tree.rootNode);
  if (
    extendsPairs.length > 0 ||
    methodOwners.length > 0 ||
    returnedNames.length > 0 ||
    returnedValues.length > 0 ||
    returnedFields.length > 0 ||
    callableAliases.length > 0
  ) {
    setLuaHeritageFacts(filePath, {
      kind: 'lua',
      extendsPairs,
      methodOwners,
      returnedNames,
      returnedValues,
      returnedFields,
      callableAliases,
    });
  } else {
    // Re-capture produced no heritage — drop any prior facts for this file so
    // reanalysis of a file that lost its middleclass class does not emit stale
    // EXTENDS / HAS_METHOD edges from the previous pass.
    clearLuaHeritageFactsForFile(filePath);
  }

  return out;
}
