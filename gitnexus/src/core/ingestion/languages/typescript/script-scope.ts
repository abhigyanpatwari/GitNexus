import type { Range } from 'gitnexus-shared';
import { hasEsmSyntax } from '../../ts-js-export-marker.js';
import { treeParseContext } from '../../file-parse-context.js';
import { LOOP_TYPES } from './property-assignment-loop.js';
import {
  FUNCTION_NODE_TYPES,
  sourceRangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { fixedNodeModuleFormat } from './cjs-export-assignment.js';
import { mayCallDirectEval } from './default-factory.js';
import { canonicalTypeScriptName } from './identifiers.js';
import type { ReturnedCallables } from './returned-callables.js';
import { unwrapWriteTarget } from './write-paths.js';

export function strictBody(body: SyntaxNode | null): boolean {
  if (!body) return false;
  for (let statement = body.firstNamedChild; statement; statement = statement.nextNamedSibling) {
    if (
      statement.type === 'comment' ||
      statement.type === 'html_comment' ||
      statement.type === 'hash_bang_line'
    )
      continue;
    if (statement.type !== 'expression_statement') break;
    const directive = statement.firstNamedChild;
    if (directive?.type !== 'string') break;
    if (directive.text === '"use strict"' || directive.text === "'use strict'") return true;
  }
  return false;
}

export function isDirectEval(call: SyntaxNode): boolean {
  const ref = unwrapWriteTarget(call.childForFieldName('function'));
  return (
    ref?.type === 'identifier' &&
    canonicalTypeScriptName(ref.text) === 'eval' &&
    mayCallDirectEval(ref)
  );
}

/** Only the initializer runs once. If it contains the eval, the remaining
 * expressions of the initializer can already see the injected binding. */
function loopEvalStart(loop: SyntaxNode, call: SyntaxNode) {
  const initializer = loop.childForFieldName('initializer');
  if (initializer && initializer.endIndex >= call.endIndex) return;
  return initializer?.endPosition ?? loop.startPosition;
}

/** A loop can revisit an earlier call after a block has assigned its outer
 * binding. The initializer of a classic for loop still sees the prior value. */
export function blockFunctionAssignment(node: SyntaxNode) {
  let start = node.endPosition;
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (FUNCTION_NODE_TYPES.has(parent.type) || parent.type === 'generator_function') break;
    if (LOOP_TYPES.has(parent.type)) start = loopEvalStart(parent, node) ?? start;
  }
  return { startLine: start.row + 1, startCol: start.column };
}

function evalScope(call: SyntaxNode) {
  if (!isDirectEval(call)) return;
  let owner: SyntaxNode | undefined;
  let start: SyntaxNode['startPosition'] | undefined;
  for (let node = call.parent; node; node = node.parent) {
    if (node.type === 'class_body') return;
    if (!owner && LOOP_TYPES.has(node.type)) start = loopEvalStart(node, call) ?? start;
    if (!FUNCTION_NODE_TYPES.has(node.type) && node.type !== 'generator_function') continue;
    if (strictBody(node.childForFieldName('body'))) return;
    owner ??= node;
  }
  if (!owner) return;
  // A later iteration can observe the binding before the call's source position.
  const evalAt = start
    ? {
        startLine: start.row + 1,
        endLine: start.row + 1,
        startCol: start.column,
        endCol: start.column,
      }
    : syntheticCapture('@reference.call.free', call, '').range;
  return { owner, evalAt };
}

export function beforeEval(at: Range, call: Range) {
  return at.endLine < call.endLine || (at.endLine === call.endLine && at.endCol < call.endCol);
}

export function isSloppyScript(root: SyntaxNode, source: string, file: string) {
  return (
    fixedNodeModuleFormat(file) !== 'esm' &&
    treeParseContext(root.tree) !== 'module' &&
    !strictBody(root) &&
    !hasEsmSyntax(root, source)
  );
}

/** Record uncertain name lookups in the lexical pass. Modules and strict
 * functions cannot introduce new local bindings through direct eval. */
export function scriptScopeCapture(
  facts: ReturnedCallables | undefined,
  root: SyntaxNode,
  source: string,
  file: string,
) {
  if (!facts || !/\bwith\s*[(/]|\beval\b|\\u/u.test(source) || !isSloppyScript(root, source, file))
    return;
  return (node: SyntaxNode, aliases?: Readonly<Record<string, string>>) => {
    if (node.type === 'variable_declarator') {
      if (!aliases || node.parent?.childForFieldName('kind')?.type !== 'let') return;
      const key = sourceRangeKey(syntheticCapture('@type-binding.alias', node, '').range);
      if (!aliases[key]) return;
      facts.mutableAliases ??= {};
      facts.mutableAliases[key] = true;
      return;
    }
    const direct = node.type === 'call_expression' ? evalScope(node) : undefined;
    const scope = node.type === 'call_expression' ? direct?.owner : node.childForFieldName('body');
    if (!scope) return;
    const range = syntheticCapture('@scope.block', scope, '').range;
    const key = sourceRangeKey(range);
    facts.dynamicScopes ??= {};
    // The first visited eval can itself have a direct eval in its arguments.
    const prior = facts.dynamicScopes[key]?.evalAt;
    if (!direct || !prior || beforeEval(direct.evalAt, prior))
      facts.dynamicScopes[key] = direct ? { ...range, evalAt: direct.evalAt } : range;
  };
}
