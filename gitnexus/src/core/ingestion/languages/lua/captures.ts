/**
 * Lua scope-capture emitter (`emitLuaScopeCaptures`) and callable-flow capture
 * configuration (`LUA_CALLABLE_CAPTURE_OPTIONS`).
 *
 * Produces all `@scope.*`, `@declaration.*`, `@import.*`, `@type-binding.*`,
 * `@reference.*`, `@call-result-assignment.*`, and `@callable-flow.*` captures
 * consumed by `scope-extractor.ts` and populates `LuaFileSideChannel`.
 */

import type Parser from 'tree-sitter';
import type { Capture, CaptureMatch, NameClaim, Range, SourcePosition } from 'gitnexus-shared';
import { selectedCallKey } from '../../scope-resolution/passes/provider-call-outcome.js';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  synthesizeCallableFlowCaptures,
  type CallableFlowCaptureOptions,
} from '../../utils/callable-flow-captures.js';
import { encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import {
  assignmentLists,
  climbLuaDocAnchor,
  dottedTablePath,
  expressionListValues,
  extractLuaMixedChain,
  extractLuaStaticDirectImport,
  extractLuaStaticPcallRequire,
  getLuaCallArguments,
  isLuaPcallOrXpcallCall,
  isLuaStaticImportCall,
  leafFieldOrMethodName,
  leafFieldOrMethodNode,
  luaNodeRange,
  matchPositionalAssignmentLhs,
  matchPositionalAssignmentRhs,
  nodePosKey,
  variableListNames,
} from './ast-utils.js';
import { parseLeadingLuaLsAnnotations, type LuaLsIdentifierSpan } from './luals.js';
import { getLuaScopeQuery, parseLuaTree } from './query.js';
import { recordLuaCaptureSideChannel, type LuaFileSideChannel } from './side-channel.js';
import {
  analyzeLuaFileOwners,
  resolveLuaMethodOwner,
  type LuaFileOwnerAnalysis,
} from './table-owners.js';

const NON_CALLABLE_LITERAL_RHS_TYPES = new Set([
  'table_constructor',
  'number',
  'string',
  'true',
  'false',
  'nil',
]);

const EMPTY_LUALS_ANNOTATIONS = {
  classes: [] as readonly [],
  fields: [] as readonly [],
  params: [] as readonly [],
  returns: [] as readonly [],
  types: [] as readonly {
    readonly rawTypes: readonly string[];
    readonly typeRefs: readonly LuaLsIdentifierSpan[];
  }[],
  comments: [] as readonly SyntaxNode[],
};

function rangeCapture(name: string, range: Range, text: string): Capture {
  return { name, range, text };
}

function posOf(row0: number, col0: number): SourcePosition {
  return { startLine: row0 + 1, startCol: col0 };
}

function luaCallableFlowFunctionName(node: SyntaxNode): string | undefined {
  if (node.type === 'function_declaration') {
    const nameNode = node.childForFieldName('name');
    if (!nameNode) return undefined;
    return leafFieldOrMethodName(nameNode) ?? undefined;
  }
  if (node.type === 'function_definition') {
    if (node.parent?.type === 'field') {
      const fName = node.parent.childForFieldName('name');
      return fName?.type === 'identifier' ? fName.text : undefined;
    }
    const lhs = matchPositionalAssignmentLhs(node);
    if (!lhs) return undefined;
    return leafFieldOrMethodName(lhs) ?? undefined;
  }
  return undefined;
}

function luaExtractAssignment(
  node: SyntaxNode,
): readonly { readonly destination: SyntaxNode; readonly source: SyntaxNode }[] {
  if (node.type === 'variable_declaration') {
    const assign = node.namedChildren.find((c) => c.type === 'assignment_statement');
    if (!assign) return [];
    return extractPositionalPairs(assign);
  }
  if (node.type === 'assignment_statement') {
    // Avoid duplicate emission when wrapped inside `variable_declaration`.
    if (node.parent?.type === 'variable_declaration') return [];
    return extractPositionalPairs(node);
  }
  return [];
}

function extractPositionalPairs(
  assign: SyntaxNode,
): readonly { readonly destination: SyntaxNode; readonly source: SyntaxNode }[] {
  const { varList, exprList } = assignmentLists(assign);
  const lhsList = variableListNames(varList);
  const rhsList = expressionListValues(exprList);
  const pairs: { readonly destination: SyntaxNode; readonly source: SyntaxNode }[] = [];
  const count = Math.min(lhsList.length, rhsList.length);
  for (let i = 0; i < count; i++) {
    const destination = lhsList[i];
    const source = rhsList[i];
    if (NON_CALLABLE_LITERAL_RHS_TYPES.has(source.type)) continue;
    if (source.type === 'function_call' && isLuaStaticImportCall(source)) continue;
    pairs.push({ destination, source });
  }
  return pairs;
}

export const LUA_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set(['function_declaration', 'function_definition']),
  callNodeTypes: new Set(['function_call']),
  parameterListNodeTypes: new Set(['parameters', 'arguments']),
  parameterNodeTypes: new Set(['identifier']),
  bindingNodeTypes: new Set(['variable_declaration']),
  assignmentNodeTypes: new Set(['assignment_statement']),
  identifierNodeTypes: new Set(['identifier']),
  isCallNode: (node) => !isLuaPcallOrXpcallCall(node) && !isLuaStaticImportCall(node),
  functionName: luaCallableFlowFunctionName,
  memberPointerParts: (node) => {
    if (node.type === 'dot_index_expression') {
      const receiver = node.childForFieldName('table');
      const member = node.childForFieldName('field');
      return receiver && member ? { receiver, member, operator: '.' } : undefined;
    }
    if (node.type === 'method_index_expression') {
      const receiver = node.childForFieldName('table');
      const member = node.childForFieldName('method');
      return receiver && member ? { receiver, member, operator: ':' } : undefined;
    }
    return undefined;
  },
  extractAssignment: luaExtractAssignment,
} as const satisfies CallableFlowCaptureOptions;

function isRequireLhsBinding(lhsId: SyntaxNode): boolean {
  const match = matchPositionalAssignmentRhs(lhsId);
  if (!match) return false;
  const { rhs, lhsIndex, assignNode } = match;
  if (rhs) {
    if (rhs.type === 'function_call' && extractLuaStaticDirectImport(rhs)?.fnName === 'require') {
      return true;
    }
    if (rhs.type === 'dot_index_expression') {
      const tbl = rhs.childForFieldName('table');
      if (
        tbl?.type === 'function_call' &&
        extractLuaStaticDirectImport(tbl)?.fnName === 'require'
      ) {
        return true;
      }
    }
  }
  if (lhsIndex === 1) {
    const exprList = assignNode.namedChildren.find((c) => c.type === 'expression_list');
    const firstRhs = expressionListValues(exprList)[0];
    if (firstRhs?.type === 'function_call' && extractLuaStaticPcallRequire(firstRhs) !== null) {
      return true;
    }
  }
  return false;
}

/** Collect direct `variable_declaration` local `NameClaim`s belonging to `blockOrChunk`. */
function collectLocalVarClaimsForBlock(
  container: SyntaxNode,
  out: NameClaim[],
  ownerNameNodeIds: ReadonlySet<number>,
): void {
  for (const stmt of container.namedChildren) {
    if (stmt.type !== 'variable_declaration') continue;
    const assign = stmt.namedChildren.find((c) => c.type === 'assignment_statement');
    const varList = assign
      ? assignmentLists(assign).varList
      : (stmt.namedChildren.find((c) => c.type === 'variable_list') ?? null);
    const rhsList = assign ? expressionListValues(assignmentLists(assign).exprList) : [];
    const lhsList = variableListNames(varList);
    const stmtRange = luaNodeRange(stmt);
    const stmtEnd = posOf(stmt.endPosition.row, stmt.endPosition.column);

    for (let i = 0; i < lhsList.length; i++) {
      const lhs = lhsList[i];
      if (lhs.type !== 'identifier') continue;
      if (ownerNameNodeIds.has(lhs.id) || isRequireLhsBinding(lhs)) continue;
      const rhs = rhsList[i];
      const isFnRhs = rhs?.type === 'function_definition';
      out.push({
        name: lhs.text,
        range: isFnRhs ? stmtRange : luaNodeRange(lhs),
        kind: 'binding',
        purpose: 'value',
        availableFrom: stmtEnd,
        inactive: 'outer',
      });
    }
  }
}

function collectFunctionParamClaims(fnNode: SyntaxNode, out: NameClaim[]): void {
  const params = fnNode.childForFieldName('parameters');
  if (!params) return;
  for (const child of params.namedChildren) {
    if (child.type === 'identifier') {
      out.push({
        name: child.text,
        range: luaNodeRange(child),
        kind: 'binding',
        isParameter: true,
        purpose: 'value',
      });
    }
  }
}

function collectForBinderClaims(forNode: SyntaxNode, out: NameClaim[]): void {
  const clause = forNode.childForFieldName('clause');
  const body = forNode.childForFieldName('body');
  if (!clause) return;
  const bodyStart = body
    ? posOf(body.startPosition.row, body.startPosition.column)
    : posOf(clause.endPosition.row, clause.endPosition.column);

  const binders: SyntaxNode[] = [];
  if (clause.type === 'for_numeric_clause') {
    const name = clause.childForFieldName('name');
    if (name?.type === 'identifier') binders.push(name);
  } else if (clause.type === 'for_generic_clause') {
    const varList = clause.namedChildren.find((c) => c.type === 'variable_list');
    for (const n of variableListNames(varList)) {
      if (n.type === 'identifier') binders.push(n);
    }
  }

  for (const binder of binders) {
    out.push({
      name: binder.text,
      range: luaNodeRange(binder),
      kind: 'binding',
      purpose: 'value',
      availableSpans: [
        posOf(binder.startPosition.row, binder.startPosition.column),
        posOf(binder.endPosition.row, binder.endPosition.column),
        bodyStart,
      ],
      inactive: 'outer',
    });
  }
}

function findDirectKeywordChild(node: SyntaxNode, keyword: string): SyntaxNode | null {
  for (let i = 0; i < node.childCount; i++) {
    const ch = node.child(i);
    if (ch && !ch.isNamed && ch.type === keyword && ch.startIndex < ch.endIndex) {
      return ch;
    }
  }
  return null;
}

function spanBetween(startNode: SyntaxNode, endNode: SyntaxNode): Range {
  return {
    startLine: startNode.startPosition.row + 1,
    startCol: startNode.startPosition.column,
    endLine: endNode.endPosition.row + 1,
    endCol: endNode.endPosition.column,
  };
}

function scopeRangeKey(range: Range): string {
  return `${range.startLine}:${range.startCol}-${range.endLine}:${range.endCol}`;
}

function emitScopeMatch(
  tag: '@scope.module' | '@scope.function' | '@scope.block',
  anchor: SyntaxNode,
  claims: readonly NameClaim[],
  out: CaptureMatch[],
  emittedNonModuleScopeRanges?: Set<string>,
  overrideRange?: Range,
): void {
  const range = overrideRange ?? luaNodeRange(anchor);
  if (tag !== '@scope.module' && emittedNonModuleScopeRanges) {
    const key = scopeRangeKey(range);
    if (emittedNonModuleScopeRanges.has(key)) return;
    emittedNonModuleScopeRanges.add(key);
  }
  // Key-order invariant: `@scope.name-claims` MUST come AFTER `@scope.*` anchor.
  const match: Record<string, Capture> = {
    [tag]: rangeCapture(tag, range, ''),
  };
  if (claims.length > 0) {
    match['@scope.name-claims'] = rangeCapture('@scope.name-claims', range, JSON.stringify(claims));
  }
  out.push(match);
}

function emitTypeReferences(refs: readonly LuaLsIdentifierSpan[], out: CaptureMatch[]): void {
  for (const ref of refs) {
    out.push({
      '@reference.type': rangeCapture('@reference.type', ref.range, ref.name),
      '@reference.name': rangeCapture('@reference.name', ref.range, ref.name),
    });
  }
}

function synthesizeLuaReceiverChainCapture(
  receiverNode: SyntaxNode,
  callAnchor: SyntaxNode,
): Capture | undefined {
  const chain = extractLuaMixedChain(receiverNode);
  if (!chain || chain.steps.length === 0) return undefined;
  const encoded = encodeReceiverChain(chain.base, chain.steps);
  if (!encoded) return undefined;
  return syntheticCapture('@reference.receiver-chain', callAnchor, encoded);
}

/** Peel trailing `bracket_index_expression` / `parenthesized_expression` to find a chained producer `function_call`. */
function peelChainedProducerCall(receiverNode: SyntaxNode): SyntaxNode | null {
  let cur: SyntaxNode | null = receiverNode;
  while (cur) {
    if (cur.type === 'parenthesized_expression') {
      cur = cur.namedChildren[0] ?? null;
      continue;
    }
    if (cur.type === 'bracket_index_expression') {
      cur = cur.childForFieldName('table');
      continue;
    }
    if (cur.type === 'function_call') {
      return cur;
    }
    return null;
  }
  return null;
}

function extractProducerCallName(callNode: SyntaxNode): string | null {
  const callee = callNode.childForFieldName('name');
  if (!callee) return null;
  return leafFieldOrMethodName(callee);
}

/** Check whether an identifier `name` is lexically bound as a parameter or local variable visible at `siteNode`. */
function isVisibleValueBindingName(siteNode: SyntaxNode, name: string): boolean {
  let cur: SyntaxNode | null = siteNode.parent;
  while (cur) {
    if (cur.type === 'function_declaration' || cur.type === 'function_definition') {
      const params = cur.childForFieldName('parameters');
      if (params) {
        for (const p of params.namedChildren) {
          if (p.type === 'identifier' && p.text === name) return true;
        }
      }
      const body = cur.childForFieldName('body');
      if (body && hasPriorLocalValueDecl(body, siteNode, name)) return true;
    } else if (cur.type === 'block' || cur.type === 'chunk') {
      if (hasPriorLocalValueDecl(cur, siteNode, name)) return true;
    } else if (cur.type === 'for_statement') {
      const clause = cur.childForFieldName('clause');
      if (clause?.type === 'for_numeric_clause') {
        if (clause.childForFieldName('name')?.text === name) return true;
      } else if (clause?.type === 'for_generic_clause') {
        const varList = clause.namedChildren.find((c) => c.type === 'variable_list');
        if (variableListNames(varList).some((n) => n.text === name)) return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

function hasPriorLocalValueDecl(
  container: SyntaxNode,
  beforeNode: SyntaxNode,
  name: string,
): boolean {
  for (const child of container.namedChildren) {
    if (child.startIndex >= beforeNode.startIndex) break;
    if (child.type !== 'variable_declaration') continue;
    const assign = child.namedChildren.find((c) => c.type === 'assignment_statement');
    const varList = assign
      ? assignmentLists(assign).varList
      : (child.namedChildren.find((c) => c.type === 'variable_list') ?? null);
    const rhsList = assign ? expressionListValues(assignmentLists(assign).exprList) : [];
    const lhsList = variableListNames(varList);
    for (let i = 0; i < lhsList.length; i++) {
      if (lhsList[i].type === 'identifier' && lhsList[i].text === name) {
        if (rhsList[i]?.type === 'function_definition') return false;
        return true;
      }
    }
  }
  return false;
}

/** Resolve module-level return statement into `LuaFileSideChannel.moduleReturn`. */
function computeModuleReturn(
  root: SyntaxNode,
  analysis: LuaFileOwnerAnalysis,
): LuaFileSideChannel['moduleReturn'] {
  const ret = analysis.moduleReturnNode;
  if (!ret) return { kind: 'none' };
  const exprList = ret.namedChildren.find((c) => c.type === 'expression_list');
  const vals = expressionListValues(exprList);
  if (vals.length !== 1) return { kind: 'none' };
  const expr = vals[0];

  // Index module-level named declaration positions for `return fn` and `return { k = v }`.
  const topDeclPosByName = new Map<string, string>();
  const topDeclPosByQn = new Map<string, string>();
  for (const owner of analysis.owners) {
    if (!owner.isSyntheticFactory) {
      topDeclPosByQn.set(owner.qualifiedName, nodePosKey(owner.declNode));
      if (!owner.qualifiedName.includes('.')) {
        topDeclPosByName.set(owner.simpleName, nodePosKey(owner.declNode));
      }
    }
  }
  const indexTopCallables = (node: SyntaxNode): void => {
    for (const child of node.namedChildren) {
      if (child.type === 'function_declaration') {
        const nameNode = child.childForFieldName('name');
        if (nameNode?.type === 'identifier') {
          topDeclPosByName.set(nameNode.text, nodePosKey(child));
        } else if (
          nameNode?.type === 'dot_index_expression' ||
          nameNode?.type === 'method_index_expression'
        ) {
          const tbl = dottedTablePath(nameNode.childForFieldName('table'));
          const leaf = leafFieldOrMethodName(nameNode);
          if (tbl && leaf) topDeclPosByQn.set(`${tbl}.${leaf}`, nodePosKey(child));
        }
      } else if (child.type === 'variable_declaration') {
        const assign = child.namedChildren.find((c) => c.type === 'assignment_statement');
        if (assign) {
          const { varList, exprList: rhsEl } = assignmentLists(assign);
          const lhsList = variableListNames(varList);
          const rhsList = expressionListValues(rhsEl);
          for (let i = 0; i < lhsList.length; i++) {
            const lhs = lhsList[i];
            const rhs = rhsList[i];
            if (lhs.type === 'identifier' && rhs?.type === 'function_definition') {
              topDeclPosByName.set(lhs.text, nodePosKey(rhs));
            } else if (lhs.type === 'identifier' && !analysis.ownerNameNodeIds.has(lhs.id)) {
              if (!topDeclPosByName.has(lhs.text)) {
                topDeclPosByName.set(lhs.text, nodePosKey(lhs));
              }
            }
          }
        }
      } else if (child.type === 'assignment_statement') {
        const { varList, exprList: rhsEl } = assignmentLists(child);
        const lhsList = variableListNames(varList);
        const rhsList = expressionListValues(rhsEl);
        for (let i = 0; i < lhsList.length; i++) {
          const lhs = lhsList[i];
          const rhs = rhsList[i];
          if (rhs?.type === 'function_definition') {
            const qn = dottedTablePath(lhs);
            if (qn) {
              if (lhs.type === 'identifier') topDeclPosByName.set(qn, nodePosKey(rhs));
              else topDeclPosByQn.set(qn, nodePosKey(rhs));
            }
          }
        }
      }
    }
  };
  indexTopCallables(root);

  // Case 1: `return M` (owned Class table)
  const path = dottedTablePath(expr);
  if (path && analysis.ownerByQualifiedName.has(path)) {
    return { kind: 'table', tableName: path };
  }

  // Case 2: `return { New = New, helper = M.helper, ... }`
  if (expr.type === 'table_constructor') {
    const entries: { readonly key: string; readonly targetPos: string }[] = [];
    for (const field of expr.namedChildren) {
      if (field.type !== 'field') continue;
      const fname = field.childForFieldName('name');
      const fval = field.childForFieldName('value');
      if (fname?.type !== 'identifier' || !fval) continue;
      let targetPos: string | undefined;
      if (fval.type === 'identifier') {
        targetPos = topDeclPosByName.get(fval.text);
      } else if (fval.type === 'dot_index_expression') {
        const qn = dottedTablePath(fval);
        if (qn) targetPos = topDeclPosByQn.get(qn);
      } else if (fval.type === 'function_definition') {
        targetPos = nodePosKey(fval);
      }
      if (targetPos) {
        entries.push({ key: fname.text, targetPos });
      }
    }
    return { kind: 'literal', entries };
  }

  // Case 3: `return singleFn` or `return function() ... end`
  if (expr.type === 'identifier') {
    const targetPos = topDeclPosByName.get(expr.text);
    if (targetPos) return { kind: 'callable', targetPos };
  } else if (expr.type === 'function_definition') {
    return { kind: 'callable', targetPos: nodePosKey(expr) };
  }

  return { kind: 'none' };
}

export function emitLuaScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: Parser.Tree,
): readonly CaptureMatch[] {
  const query = getLuaScopeQuery();
  if (!query) return [];
  const tree = cachedTree ?? parseLuaTree(sourceText);
  if (!tree) return [];

  const root = tree.rootNode;
  const analysis = analyzeLuaFileOwners(root);
  const matches: CaptureMatch[] = [];
  const detachedOwners: {
    readonly defPos: string;
    readonly ownerQualifiedName: string;
    readonly simpleName: string;
  }[] = [];
  const chainedProducers: {
    readonly outerKey: string;
    readonly producerName: string;
    readonly producerRange: Range;
  }[] = [];

  // Track static import calls already handled as part of an LHS binding so we don't also emit side-effect.
  const handledImportCalls = new Set<number>();
  const emittedNonModuleScopeRanges = new Set<string>();
  const ownerNameNodeIds = analysis.ownerNameNodeIds;
  const ownedInlineMemberIds = analysis.ownedInlineMemberIds;
  const luaLsCommentEndRows = analysis.luaLsCommentEndRows;

  const leadingLuaLs = (node: SyntaxNode) => {
    if (luaLsCommentEndRows.size === 0) return EMPTY_LUALS_ANNOTATIONS;
    const row = node.startPosition.row;
    if (!luaLsCommentEndRows.has(row - 1) && !luaLsCommentEndRows.has(row)) {
      return EMPTY_LUALS_ANNOTATIONS;
    }
    return parseLeadingLuaLsAnnotations(node);
  };

  // 1. Emit @scope.module + module-level NameClaims.
  const moduleClaims: NameClaim[] = [];
  collectLocalVarClaimsForBlock(root, moduleClaims, ownerNameNodeIds);
  emitScopeMatch('@scope.module', root, moduleClaims, matches);

  // 2. Emit Class scopes, Class declarations, inheritance, detached properties, and LuaLS field bindings.
  for (const owner of analysis.owners) {
    const ownerRange = luaNodeRange(owner.declNode);
    const ownerRangeKey = scopeRangeKey(ownerRange);
    if (!emittedNonModuleScopeRanges.has(ownerRangeKey)) {
      emittedNonModuleScopeRanges.add(ownerRangeKey);
      matches.push({ '@scope.class': rangeCapture('@scope.class', ownerRange, '') });
    }

    const classDecl: Record<string, Capture> = {
      '@declaration.class': nodeToCapture('@declaration.class', owner.declNode),
      '@declaration.name': rangeCapture('@declaration.name', owner.nameRange, owner.simpleName),
      '@declaration.qualified_name': syntheticCapture(
        '@declaration.qualified_name',
        owner.declNode,
        owner.qualifiedName,
      ),
      '@declaration.is-exported': syntheticCapture(
        '@declaration.is-exported',
        owner.declNode,
        !owner.isLocal && !owner.isSyntheticFactory ? 'true' : 'false',
      ),
    };
    if (!owner.isLocal && !owner.isSyntheticFactory && !owner.qualifiedName.includes('.')) {
      classDecl['@declaration.global'] = syntheticCapture(
        '@declaration.global',
        owner.declNode,
        'true',
      );
    }
    if (owner.isSyntheticFactory) {
      classDecl['@declaration.is-synthetic'] = syntheticCapture(
        '@declaration.is-synthetic',
        owner.declNode,
        'true',
      );
      // Narrower leaf inserted AFTER @declaration.class.
      classDecl['@declaration.binding-name'] = rangeCapture(
        '@declaration.binding-name',
        owner.nameRange,
        owner.qualifiedName,
      );
    } else if (owner.parentQualifiedName !== undefined) {
      classDecl['@declaration.binding-name'] = rangeCapture(
        '@declaration.binding-name',
        owner.nameRange,
        '',
      );
      detachedOwners.push({
        defPos: nodePosKey(owner.declNode),
        ownerQualifiedName: owner.parentQualifiedName,
        simpleName: owner.simpleName,
      });
    }
    matches.push(classDecl);

    // Lexical type-binding for synthetic factory `self -> M$New$self` (hoisted to enclosing Function scope via autoHostedId).
    if (owner.isSyntheticFactory) {
      matches.push({
        '@type-binding.annotation': nodeToCapture('@type-binding.annotation', owner.declNode),
        '@type-binding.name': rangeCapture('@type-binding.name', owner.nameRange, owner.simpleName),
        '@type-binding.type': syntheticCapture(
          '@type-binding.type',
          owner.declNode,
          owner.qualifiedName,
        ),
      });
    }

    // Inheritance references anchored on `owner.declNode` (inside Class scope!).
    for (const inh of owner.inheritance) {
      matches.push({
        '@reference.inherits': nodeToCapture('@reference.inherits', owner.declNode),
        '@reference.name': rangeCapture('@reference.name', inh.baseRange, inh.baseName),
      });
    }

    // Detached properties (code-anchored `M.X`/`self.x` or comment-only `---@field`).
    for (const prop of owner.detachedProps) {
      const propMatch: Record<string, Capture> = {
        '@declaration.property': nodeToCapture('@declaration.property', prop.node),
        '@declaration.name': rangeCapture('@declaration.name', prop.nameRange, prop.name),
        '@declaration.qualified_name': syntheticCapture(
          '@declaration.qualified_name',
          prop.node,
          `${owner.qualifiedName}.${prop.name}`,
        ),
        // Narrower leaf AFTER @declaration.property -> skips bare lexical binding.
        '@declaration.binding-name': rangeCapture('@declaration.binding-name', prop.nameRange, ''),
      };
      matches.push(propMatch);
      detachedOwners.push({
        defPos: nodePosKey(prop.node),
        ownerQualifiedName: owner.qualifiedName,
        simpleName: prop.name,
      });

      if (prop.declaredType) {
        matches.push({
          '@type-binding.field': nodeToCapture('@type-binding.field', owner.declNode),
          '@type-binding.name': syntheticCapture('@type-binding.name', owner.declNode, prop.name),
          '@type-binding.type': syntheticCapture(
            '@type-binding.type',
            owner.declNode,
            prop.declaredType,
          ),
        });
      }
      emitTypeReferences(prop.luaLsTypeRefs, matches);
    }

    // Inline LuaLS `---@field` type bindings on owned tables.
    for (const [fname, ftag] of owner.inlineLuaLsFields) {
      matches.push({
        '@type-binding.field': nodeToCapture('@type-binding.field', owner.declNode),
        '@type-binding.name': syntheticCapture('@type-binding.name', owner.declNode, fname),
        '@type-binding.type': syntheticCapture('@type-binding.type', owner.declNode, ftag.rawType),
      });
      emitTypeReferences(ftag.typeRefs, matches);
    }

    // Inline table fields with per-field `---@type`.
    if (owner.tableCtorNode) {
      for (const field of owner.tableCtorNode.namedChildren) {
        if (field.type !== 'field') continue;
        const fname = field.childForFieldName('name');
        const fval = field.childForFieldName('value');
        if (fname?.type !== 'identifier' || fval?.type === 'function_definition') continue;
        const fAnn = leadingLuaLs(field);
        const rawType = fAnn.types[0]?.rawTypes[0];
        if (rawType && !owner.inlineLuaLsFields.has(fname.text)) {
          matches.push({
            '@type-binding.field': nodeToCapture('@type-binding.field', owner.declNode),
            '@type-binding.name': syntheticCapture(
              '@type-binding.name',
              owner.declNode,
              fname.text,
            ),
            '@type-binding.type': syntheticCapture('@type-binding.type', owner.declNode, rawType),
          });
          emitTypeReferences(fAnn.types[0].typeRefs, matches);
        }
      }
    }
  }

  // Helper to emit LuaLS @param/@return annotations for a callable.
  const emitCallableLuaLs = (fnNode: SyntaxNode): string | undefined => {
    const anchor = climbLuaDocAnchor(fnNode);
    const luals = leadingLuaLs(anchor);
    const paramsNode = fnNode.childForFieldName('parameters');
    const paramNodeByName = new Map<string, SyntaxNode>();
    if (paramsNode) {
      for (const child of paramsNode.namedChildren) {
        if (child.type === 'identifier') paramNodeByName.set(child.text, child);
      }
    }
    for (const p of luals.params) {
      const target = paramNodeByName.get(p.name) ?? fnNode;
      matches.push({
        '@type-binding.parameter': nodeToCapture('@type-binding.parameter', target),
        '@type-binding.name': syntheticCapture('@type-binding.name', target, p.name),
        '@type-binding.type': syntheticCapture('@type-binding.type', target, p.rawType),
      });
      emitTypeReferences(p.typeRefs, matches);
    }
    for (const r of luals.returns) {
      emitTypeReferences(r.typeRefs, matches);
    }
    return luals.returns[0]?.rawType ?? analysis.factoryReturnByCallable.get(fnNode.id);
  };

  // Helper to emit import binding & call-result assignment for an assignment_statement.
  const processAssignmentImportsAndBindings = (assignNode: SyntaxNode, isLocal: boolean): void => {
    const { varList, exprList } = assignmentLists(assignNode);
    const lhsList = variableListNames(varList);
    const rhsList = expressionListValues(exprList);
    const enclosingStmt =
      isLocal && assignNode.parent?.type === 'variable_declaration'
        ? assignNode.parent
        : assignNode;
    const luals = leadingLuaLs(enclosingStmt);
    const typeTag = luals.types[0];

    // Special case: `local ok, m = pcall(require, "mod")` or `ok, m = pcall(require, "mod")`
    if (
      lhsList.length >= 2 &&
      lhsList[1].type === 'identifier' &&
      rhsList[0]?.type === 'function_call'
    ) {
      const pcallReq = extractLuaStaticPcallRequire(rhsList[0]);
      if (pcallReq) {
        const targetId = lhsList[1];
        const impMatch: Record<string, Capture> = {
          '@import.statement': nodeToCapture('@import.statement', targetId),
          '@import.name': nodeToCapture('@import.name', targetId),
          '@import.source': syntheticCapture('@import.source', targetId, pcallReq.specifier),
        };
        if (!isLocal) {
          impMatch['@_global'] = syntheticCapture('@_global', targetId, 'true');
        }
        matches.push(impMatch);
        // Do NOT add `rhsList[0]` (`pcall(...)`) to `handledImportCalls` so outer `pcall` keeps `@reference.call.free`!
      }
    }

    for (let i = 0; i < lhsList.length; i++) {
      const lhs = lhsList[i];
      const rhs = rhsList[i];

      if (lhs.type === 'identifier') {
        // 1. Direct namespace require: `local m = require("a.b")` / `m = require("a.b")`
        if (rhs?.type === 'function_call') {
          const directImp = extractLuaStaticDirectImport(rhs);
          if (directImp?.fnName === 'require') {
            handledImportCalls.add(rhs.id);
            const impMatch: Record<string, Capture> = {
              '@import.statement': nodeToCapture('@import.statement', lhs),
              '@import.name': nodeToCapture('@import.name', lhs),
              '@import.source': syntheticCapture('@import.source', lhs, directImp.specifier),
            };
            if (!isLocal) {
              impMatch['@_global'] = syntheticCapture('@_global', lhs, 'true');
            }
            matches.push(impMatch);
            continue;
          }
        }

        // 2. Member require: `local f = require("a.b").f` / `g = require("a.b").f`
        if (rhs?.type === 'dot_index_expression') {
          const tbl = rhs.childForFieldName('table');
          const memberNode = rhs.childForFieldName('field');
          if (tbl?.type === 'function_call' && memberNode?.type === 'identifier') {
            const directImp = extractLuaStaticDirectImport(tbl);
            if (directImp?.fnName === 'require') {
              handledImportCalls.add(tbl.id);
              const impMatch: Record<string, Capture> = {
                '@import.statement': nodeToCapture('@import.statement', enclosingStmt),
                '@import.name': nodeToCapture('@import.name', lhs),
                '@import.source': syntheticCapture('@import.source', tbl, directImp.specifier),
                '@_kind': syntheticCapture('@_kind', enclosingStmt, 'member'),
                '@_member': nodeToCapture('@_member', memberNode),
              };
              if (!isLocal) {
                impMatch['@_global'] = syntheticCapture('@_global', enclosingStmt, 'true');
              }
              matches.push(impMatch);
              continue;
            }
          }
        }

        // 3. `---@type` annotation on variable (or direct alias to an owned table class `local c = Child`)
        const rawType =
          typeTag?.rawTypes[i] ?? (lhsList.length === 1 ? typeTag?.rawTypes[0] : undefined);
        if (rawType && !ownerNameNodeIds.has(lhs.id) && rhs?.type !== 'function_definition') {
          matches.push({
            '@type-binding.annotation': nodeToCapture('@type-binding.annotation', lhs),
            '@type-binding.name': nodeToCapture('@type-binding.name', lhs),
            '@type-binding.type': syntheticCapture('@type-binding.type', lhs, rawType),
          });
        } else if (!rawType && rhs && !ownerNameNodeIds.has(lhs.id)) {
          const rhsOwnerPath = dottedTablePath(rhs);
          if (rhsOwnerPath && analysis.ownerByQualifiedName.has(rhsOwnerPath)) {
            matches.push({
              '@type-binding.annotation': nodeToCapture('@type-binding.annotation', lhs),
              '@type-binding.name': nodeToCapture('@type-binding.name', lhs),
              '@type-binding.type': syntheticCapture('@type-binding.type', lhs, rhsOwnerPath),
            });
          }
        }

        // 4. Untyped call-result assignment (`local job = mod.New()` / `local x = mod.GetAll()[1]`)
        if (!rawType && rhs && !ownerNameNodeIds.has(lhs.id)) {
          if (rhs.type === 'function_call' && !isLuaStaticImportCall(rhs)) {
            const fnName = rhs.childForFieldName('name');
            const isSetMeta = fnName?.type === 'identifier' && fnName.text === 'setmetatable';
            const isPcallReq = extractLuaStaticPcallRequire(rhs) !== null;
            if (!isSetMeta && !isPcallReq) {
              matches.push({
                '@call-result-assignment.lhs': nodeToCapture('@call-result-assignment.lhs', lhs),
                '@call-result-assignment.call': nodeToCapture('@call-result-assignment.call', rhs),
              });
            }
          } else if (rhs.type === 'bracket_index_expression') {
            const producer = peelChainedProducerCall(rhs);
            if (producer && !isLuaStaticImportCall(producer)) {
              matches.push({
                '@call-result-assignment.lhs': nodeToCapture('@call-result-assignment.lhs', lhs),
                '@call-result-assignment.call': nodeToCapture(
                  '@call-result-assignment.call',
                  producer,
                ),
                '@call-result-assignment.element': syntheticCapture(
                  '@call-result-assignment.element',
                  rhs,
                  'index',
                ),
              });
            }
          }
        }
      }
    }

    if (typeTag) {
      emitTypeReferences(typeTag.typeRefs, matches);
    }
  };

  // 3. Single-pass TreeCursor DFS for scopes, callables, variables, inline properties, imports, and calls.
  // Avoids materializing SyntaxNode wrappers for giant literal data tables.
  const hasOwnedInlineMembers = ownedInlineMemberIds.size > 0;
  let hasCallableFlowActivity = false;

  const visitNode = (node: SyntaxNode): void => {
    switch (node.type) {
      case 'function_declaration': {
        hasCallableFlowActivity = true;
        const claims: NameClaim[] = [];
        collectFunctionParamClaims(node, claims);
        const body = node.childForFieldName('body');
        if (body) collectLocalVarClaimsForBlock(body, claims, ownerNameNodeIds);
        emitScopeMatch('@scope.function', node, claims, matches, emittedNonModuleScopeRanges);

        const returnType = emitCallableLuaLs(node);
        const nameNode = node.childForFieldName('name');
        const isLocal = node.firstChild?.type === 'local';

        if (nameNode?.type === 'identifier') {
          const decl: Record<string, Capture> = {
            '@declaration.function': nodeToCapture('@declaration.function', node),
            '@declaration.name': nodeToCapture('@declaration.name', nameNode),
            '@declaration.is-exported': syntheticCapture(
              '@declaration.is-exported',
              node,
              isLocal ? 'false' : 'true',
            ),
          };
          if (!isLocal) {
            decl['@declaration.global'] = syntheticCapture('@declaration.global', node, 'true');
          }
          if (returnType) {
            decl['@declaration.return-type'] = syntheticCapture(
              '@declaration.return-type',
              node,
              returnType,
            );
          }
          matches.push(decl);
        } else if (
          nameNode?.type === 'dot_index_expression' ||
          nameNode?.type === 'method_index_expression'
        ) {
          const leafNode = leafFieldOrMethodNode(nameNode);
          const owner = resolveLuaMethodOwner(node);
          const ownerQn =
            owner?.qualifiedName ?? dottedTablePath(nameNode.childForFieldName('table'));
          if (leafNode && ownerQn) {
            const decl: Record<string, Capture> = {
              '@declaration.method': nodeToCapture('@declaration.method', node),
              '@declaration.name': nodeToCapture('@declaration.name', leafNode),
              '@declaration.qualified_name': syntheticCapture(
                '@declaration.qualified_name',
                node,
                `${ownerQn}.${leafNode.text}`,
              ),
              // Narrower leaf AFTER @declaration.method.
              '@declaration.binding-name': syntheticCapture(
                '@declaration.binding-name',
                leafNode,
                '',
              ),
            };
            if (returnType) {
              decl['@declaration.return-type'] = syntheticCapture(
                '@declaration.return-type',
                node,
                returnType,
              );
            }
            matches.push(decl);
            detachedOwners.push({
              defPos: nodePosKey(node),
              ownerQualifiedName: ownerQn,
              simpleName: leafNode.text,
            });
            if (nameNode.type === 'method_index_expression') {
              matches.push({
                '@type-binding.self': nodeToCapture('@type-binding.self', node),
                '@type-binding.name': syntheticCapture('@type-binding.name', node, 'self'),
                '@type-binding.type': syntheticCapture('@type-binding.type', node, ownerQn),
              });
            }
          }
        }
        break;
      }

      case 'function_definition': {
        hasCallableFlowActivity = true;
        const claims: NameClaim[] = [];
        collectFunctionParamClaims(node, claims);
        const body = node.childForFieldName('body');
        if (body) collectLocalVarClaimsForBlock(body, claims, ownerNameNodeIds);
        emitScopeMatch('@scope.function', node, claims, matches, emittedNonModuleScopeRanges);

        const returnType = emitCallableLuaLs(node);
        if (node.parent?.type === 'field') {
          if (ownedInlineMemberIds.has(node.id)) {
            const fname = node.parent.childForFieldName('name');
            if (fname?.type === 'identifier') {
              const decl: Record<string, Capture> = {
                '@declaration.method': nodeToCapture('@declaration.method', node),
                '@declaration.name': nodeToCapture('@declaration.name', fname),
              };
              if (returnType) {
                decl['@declaration.return-type'] = syntheticCapture(
                  '@declaration.return-type',
                  node,
                  returnType,
                );
              }
              matches.push(decl);
            }
          }
        } else {
          const lhs = matchPositionalAssignmentLhs(node);
          if (lhs?.type === 'identifier') {
            const assign = lhs.parent?.parent;
            const isLocal = assign?.parent?.type === 'variable_declaration';
            const decl: Record<string, Capture> = {
              '@declaration.function': nodeToCapture('@declaration.function', node),
              '@declaration.name': nodeToCapture('@declaration.name', lhs),
              '@declaration.is-exported': syntheticCapture(
                '@declaration.is-exported',
                node,
                isLocal ? 'false' : 'true',
              ),
            };
            if (!isLocal) {
              decl['@declaration.global'] = syntheticCapture('@declaration.global', node, 'true');
            }
            if (returnType) {
              decl['@declaration.return-type'] = syntheticCapture(
                '@declaration.return-type',
                node,
                returnType,
              );
            }
            matches.push(decl);
          } else if (lhs?.type === 'dot_index_expression') {
            const leafNode = lhs.childForFieldName('field');
            const owner = resolveLuaMethodOwner(node);
            const ownerQn = owner?.qualifiedName ?? dottedTablePath(lhs.childForFieldName('table'));
            if (leafNode && ownerQn) {
              const decl: Record<string, Capture> = {
                '@declaration.method': nodeToCapture('@declaration.method', node),
                '@declaration.name': nodeToCapture('@declaration.name', leafNode),
                '@declaration.qualified_name': syntheticCapture(
                  '@declaration.qualified_name',
                  node,
                  `${ownerQn}.${leafNode.text}`,
                ),
                '@declaration.binding-name': syntheticCapture(
                  '@declaration.binding-name',
                  leafNode,
                  '',
                ),
              };
              if (returnType) {
                decl['@declaration.return-type'] = syntheticCapture(
                  '@declaration.return-type',
                  node,
                  returnType,
                );
              }
              matches.push(decl);
              detachedOwners.push({
                defPos: nodePosKey(node),
                ownerQualifiedName: ownerQn,
                simpleName: leafNode.text,
              });
            }
          }
        }
        break;
      }

      case 'do_statement': {
        const claims: NameClaim[] = [];
        const body = node.childForFieldName('body');
        if (body) collectLocalVarClaimsForBlock(body, claims, ownerNameNodeIds);
        emitScopeMatch('@scope.block', node, claims, matches, emittedNonModuleScopeRanges);
        break;
      }

      case 'if_statement':
      case 'elseif_statement': {
        const cons = node.childForFieldName('consequence');
        if (cons && cons.type === 'block') {
          const thenTok = findDirectKeywordChild(node, 'then');
          const range =
            thenTok && thenTok.startIndex < cons.startIndex
              ? spanBetween(thenTok, cons)
              : luaNodeRange(cons);
          const claims: NameClaim[] = [];
          collectLocalVarClaimsForBlock(cons, claims, ownerNameNodeIds);
          emitScopeMatch('@scope.block', cons, claims, matches, emittedNonModuleScopeRanges, range);
        }
        break;
      }

      case 'else_statement': {
        const body = node.childForFieldName('body');
        if (body && body.type === 'block') {
          const range =
            node.startIndex < body.startIndex ? spanBetween(node, body) : luaNodeRange(body);
          const claims: NameClaim[] = [];
          collectLocalVarClaimsForBlock(body, claims, ownerNameNodeIds);
          emitScopeMatch('@scope.block', node, claims, matches, emittedNonModuleScopeRanges, range);
        }
        break;
      }

      case 'for_statement': {
        const claims: NameClaim[] = [];
        collectForBinderClaims(node, claims);
        const body = node.childForFieldName('body');
        if (body) collectLocalVarClaimsForBlock(body, claims, ownerNameNodeIds);
        emitScopeMatch('@scope.block', node, claims, matches, emittedNonModuleScopeRanges);
        break;
      }

      case 'repeat_statement': {
        const claims: NameClaim[] = [];
        const body = node.childForFieldName('body');
        if (body) collectLocalVarClaimsForBlock(body, claims, ownerNameNodeIds);
        emitScopeMatch('@scope.block', node, claims, matches, emittedNonModuleScopeRanges);
        break;
      }

      case 'while_statement': {
        // Block scope covers `do ... end` (excluding `while <cond>` so the condition stays in
        // outer scope while strictly containing any single-statement child scope in `body`).
        const body = node.childForFieldName('body');
        if (body && body.type === 'block') {
          const doTok = findDirectKeywordChild(node, 'do');
          const range =
            doTok && doTok.startIndex < body.startIndex
              ? spanBetween(doTok, node)
              : luaNodeRange(body);
          const claims: NameClaim[] = [];
          collectLocalVarClaimsForBlock(body, claims, ownerNameNodeIds);
          emitScopeMatch('@scope.block', body, claims, matches, emittedNonModuleScopeRanges, range);
        }
        break;
      }

      case 'field': {
        if (ownedInlineMemberIds.has(node.id)) {
          const fname = node.childForFieldName('name');
          const fval = node.childForFieldName('value');
          if (fname?.type === 'identifier' && fval?.type !== 'function_definition') {
            matches.push({
              '@declaration.property': nodeToCapture('@declaration.property', node),
              '@declaration.name': nodeToCapture('@declaration.name', fname),
            });
          }
        }
        break;
      }

      case 'variable_declaration': {
        const assign = node.namedChildren.find((c) => c.type === 'assignment_statement');
        const varList = assign
          ? assignmentLists(assign).varList
          : (node.namedChildren.find((c) => c.type === 'variable_list') ?? null);
        const rhsList = assign ? expressionListValues(assignmentLists(assign).exprList) : [];
        if (rhsList.some((r) => !NON_CALLABLE_LITERAL_RHS_TYPES.has(r.type))) {
          hasCallableFlowActivity = true;
        }
        const lhsList = variableListNames(varList);

        for (let i = 0; i < lhsList.length; i++) {
          const lhs = lhsList[i];
          if (lhs.type !== 'identifier') continue;
          const rhs = rhsList[i];
          if (rhs?.type === 'function_definition') continue;
          if (ownerNameNodeIds.has(lhs.id) || isRequireLhsBinding(lhs)) continue;
          matches.push({
            '@declaration.variable': nodeToCapture('@declaration.variable', lhs),
            '@declaration.name': nodeToCapture('@declaration.name', lhs),
          });
        }

        if (assign) {
          processAssignmentImportsAndBindings(assign, true);
        } else {
          // Declaration without initializer: `---@type T\nlocal x`
          const luals = leadingLuaLs(node);
          const typeTag = luals.types[0];
          if (typeTag) {
            for (let i = 0; i < lhsList.length; i++) {
              const lhs = lhsList[i];
              const rawType =
                typeTag.rawTypes[i] ?? (lhsList.length === 1 ? typeTag.rawTypes[0] : undefined);
              if (lhs.type === 'identifier' && rawType) {
                matches.push({
                  '@type-binding.annotation': nodeToCapture('@type-binding.annotation', lhs),
                  '@type-binding.name': nodeToCapture('@type-binding.name', lhs),
                  '@type-binding.type': syntheticCapture('@type-binding.type', lhs, rawType),
                });
              }
            }
            emitTypeReferences(typeTag.typeRefs, matches);
          }
        }
        break;
      }

      case 'assignment_statement': {
        const rhsList = expressionListValues(assignmentLists(node).exprList);
        if (rhsList.some((r) => !NON_CALLABLE_LITERAL_RHS_TYPES.has(r.type))) {
          hasCallableFlowActivity = true;
        }
        processAssignmentImportsAndBindings(node, false);
        break;
      }

      case 'function_call': {
        hasCallableFlowActivity = true;
        const directImp = extractLuaStaticDirectImport(node);
        if (directImp) {
          if (!handledImportCalls.has(node.id)) {
            handledImportCalls.add(node.id);
            matches.push({
              '@import.statement': nodeToCapture('@import.statement', node),
              '@import.source': syntheticCapture('@import.source', node, directImp.specifier),
              '@_kind': syntheticCapture('@_kind', node, 'side-effect'),
            });
          }
          // Static require/dofile/loadfile emits NO @reference.call.free.
          break;
        }

        const callee = node.childForFieldName('name');
        if (callee?.type === 'identifier') {
          matches.push({
            '@reference.call.free': nodeToCapture('@reference.call.free', node),
            '@reference.name': nodeToCapture('@reference.name', callee),
          });

          // Special indirect-call handling for `pcall(fn, ...)` / `xpcall(fn, err, ...)` (excluding `pcall(require, "...")`).
          if (isLuaPcallOrXpcallCall(node)) {
            const args = getLuaCallArguments(node);
            const isXpcall = callee.text === 'xpcall';
            const arg0 = args[0];
            const fwdArgs = isXpcall ? args.slice(2) : args.slice(1);
            const emitPcallCallee = (calleeArg: SyntaxNode, argCount: number): void => {
              if (calleeArg.type === 'identifier') {
                matches.push({
                  '@reference.call.free': nodeToCapture('@reference.call.free', calleeArg),
                  '@reference.name': nodeToCapture('@reference.name', calleeArg),
                });
                matches.push({
                  '@callable-flow.invoke': nodeToCapture('@callable-flow.invoke', calleeArg),
                  '@callable-flow.callee': nodeToCapture('@callable-flow.callee', calleeArg),
                  '@callable-flow.callee-kind': syntheticCapture(
                    '@callable-flow.callee-kind',
                    calleeArg,
                    'binding',
                  ),
                  '@callable-flow.invocation-kind': syntheticCapture(
                    '@callable-flow.invocation-kind',
                    calleeArg,
                    'indirect',
                  ),
                  '@callable-flow.arity': syntheticCapture(
                    '@callable-flow.arity',
                    calleeArg,
                    String(argCount),
                  ),
                });
              } else if (calleeArg.type === 'dot_index_expression') {
                const tbl = calleeArg.childForFieldName('table');
                const fld = calleeArg.childForFieldName('field');
                if (tbl && fld) {
                  const chainCap = synthesizeLuaReceiverChainCapture(tbl, calleeArg);
                  matches.push({
                    '@reference.call.member': nodeToCapture('@reference.call.member', calleeArg),
                    '@reference.name': nodeToCapture('@reference.name', fld),
                    '@reference.receiver': nodeToCapture('@reference.receiver', tbl),
                    ...(chainCap ? { '@reference.receiver-chain': chainCap } : {}),
                  });
                }
              }
            };

            if (arg0) {
              emitPcallCallee(arg0, fwdArgs.length);
              const arg0IsDirectName =
                arg0.type === 'identifier' && !isVisibleValueBindingName(arg0, arg0.text);
              if (arg0.type === 'identifier' || arg0.type === 'dot_index_expression') {
                for (let idx = 0; idx < fwdArgs.length; idx++) {
                  const fwd = fwdArgs[idx];
                  if (fwd.type === 'identifier') {
                    const sourceKind = isVisibleValueBindingName(fwd, fwd.text)
                      ? 'binding'
                      : 'callable-designator';
                    const argMatch: Record<string, Capture> = {
                      '@callable-flow.argument': nodeToCapture('@callable-flow.argument', arg0),
                      '@callable-flow.source': nodeToCapture('@callable-flow.source', fwd),
                      '@callable-flow.source-kind': syntheticCapture(
                        '@callable-flow.source-kind',
                        fwd,
                        sourceKind,
                      ),
                      '@callable-flow.parameter-index': syntheticCapture(
                        '@callable-flow.parameter-index',
                        fwd,
                        String(idx),
                      ),
                    };
                    if (arg0IsDirectName) {
                      argMatch['@callable-flow.direct-callee-name'] = syntheticCapture(
                        '@callable-flow.direct-callee-name',
                        arg0,
                        arg0.text,
                      );
                    }
                    matches.push(argMatch);
                  } else if (fwd.type === 'dot_index_expression') {
                    const qn = dottedTablePath(fwd);
                    const leaf = fwd.childForFieldName('field');
                    if (qn && leaf) {
                      const argMatch: Record<string, Capture> = {
                        '@callable-flow.argument': nodeToCapture('@callable-flow.argument', arg0),
                        '@callable-flow.source': nodeToCapture('@callable-flow.source', leaf),
                        '@callable-flow.source-kind': syntheticCapture(
                          '@callable-flow.source-kind',
                          leaf,
                          'callable-designator',
                        ),
                        '@callable-flow.source-qualified-name': syntheticCapture(
                          '@callable-flow.source-qualified-name',
                          fwd,
                          qn,
                        ),
                        '@callable-flow.parameter-index': syntheticCapture(
                          '@callable-flow.parameter-index',
                          fwd,
                          String(idx),
                        ),
                      };
                      if (arg0IsDirectName) {
                        argMatch['@callable-flow.direct-callee-name'] = syntheticCapture(
                          '@callable-flow.direct-callee-name',
                          arg0,
                          arg0.text,
                        );
                      }
                      matches.push(argMatch);
                    }
                  }
                }
              }
            }
            if (isXpcall && args[1]) {
              emitPcallCallee(args[1], 1);
            }
          }
        } else if (
          callee?.type === 'dot_index_expression' ||
          callee?.type === 'method_index_expression'
        ) {
          const leafNode = leafFieldOrMethodNode(callee);
          const tableNode = callee.childForFieldName('table');
          if (leafNode && tableNode) {
            const chainCap = synthesizeLuaReceiverChainCapture(tableNode, node);
            const callMatch: Record<string, Capture> = {
              '@reference.call.member': nodeToCapture('@reference.call.member', node),
              '@reference.name': nodeToCapture('@reference.name', leafNode),
              '@reference.receiver': nodeToCapture('@reference.receiver', tableNode),
            };
            if (chainCap) {
              callMatch['@reference.receiver-chain'] = chainCap;
            }
            matches.push(callMatch);

            // Record chained producer for `mod.New():Tick()` and `mod.GetAll()[1]:save()`.
            const producer = peelChainedProducerCall(tableNode);
            if (producer) {
              const producerName = extractProducerCallName(producer);
              if (producerName) {
                chainedProducers.push({
                  outerKey: selectedCallKey(filePath, luaNodeRange(node)),
                  producerName,
                  producerRange: luaNodeRange(producer),
                });
              }
            }
          }
        }
        break;
      }
    }
  };

  const cursor = root.walk();
  const typeStack: string[] = [];
  let depth = 0;
  let reachedRoot = false;
  while (!reachedRoot) {
    const curType = cursor.nodeType;
    typeStack[depth] = curType;

    if (cursor.nodeIsNamed) {
      switch (curType) {
        case 'function_declaration':
        case 'function_definition':
        case 'do_statement':
        case 'if_statement':
        case 'elseif_statement':
        case 'else_statement':
        case 'for_statement':
        case 'repeat_statement':
        case 'while_statement':
        case 'variable_declaration':
        case 'function_call':
          visitNode(cursor.currentNode);
          break;
        case 'assignment_statement':
          if (depth === 0 || typeStack[depth - 1] !== 'variable_declaration') {
            visitNode(cursor.currentNode);
          }
          break;
        case 'field':
          if (hasOwnedInlineMembers) {
            visitNode(cursor.currentNode);
          }
          break;
      }
    }

    const shouldDescend =
      cursor.nodeIsNamed &&
      curType !== 'comment' &&
      curType !== 'string' &&
      curType !== 'number' &&
      curType !== 'identifier' &&
      curType !== 'true' &&
      curType !== 'false' &&
      curType !== 'nil';

    if (shouldDescend && cursor.gotoFirstChild()) {
      depth++;
      continue;
    }
    if (cursor.gotoNextSibling()) {
      continue;
    }
    while (true) {
      if (!cursor.gotoParent()) {
        reachedRoot = true;
        break;
      }
      depth--;
      if (cursor.gotoNextSibling()) {
        break;
      }
    }
  }

  // 4. Synthesize generic callable value-flow captures (skipped on pure literal data modules).
  if (hasCallableFlowActivity) {
    const flowCaptures = synthesizeCallableFlowCaptures(root, LUA_CALLABLE_CAPTURE_OPTIONS);
    for (const m of flowCaptures) matches.push(m);
  }

  // 5. Record JSON-plain side-channel for this file.
  const sideChannel: LuaFileSideChannel = {
    kind: 'lua',
    moduleReturn: computeModuleReturn(root, analysis),
    detachedOwners,
    chainedProducers,
  };
  recordLuaCaptureSideChannel(filePath, sideChannel);

  return matches;
}
