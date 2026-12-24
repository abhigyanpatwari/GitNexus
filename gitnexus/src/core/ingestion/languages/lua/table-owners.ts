/**
 * Lua table-owner discovery and semantic-graph extraction (`extractLuaSemanticGraph`).
 *
 * Discovers Lua class-like table owners (module tables `local M = {}` / `M = {}`,
 * nested tables `A.B = {}`, comment-only `---@class Foo`, and synthetic factory
 * `self` tables `M$New$self`) along with their detached properties (`M.X = ...`,
 * `self.x = ...`, and `---@field`), inheritance relations, and inline member maps.
 *
 * Results are cached per `Parser.Tree` root node via WeakMap so parse-worker,
 * extractors, owner hooks, and scope captures share one consistent analysis pass.
 */

import type Parser from 'tree-sitter';
import { EdgeConfidence, SupportedLanguages, type Range } from 'gitnexus-shared';
import { generateId } from '../../../../lib/utils.js';
import type { FieldVisibility } from '../../field-types.js';
import type {
  ProviderSemanticGraph,
  ProviderSemanticNode,
  ProviderSemanticRelationship,
  ProviderSemanticSymbol,
} from '../../language-provider.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  assignmentLists,
  dottedRootIdentifier,
  dottedTablePath,
  enclosingCallableChainKey,
  expressionListValues,
  findEnclosingCallable,
  getLuaCallArguments,
  leafFieldOrMethodName,
  luaNodeRange,
  matchPositionalAssignmentLhs,
  variableListNames,
} from './ast-utils.js';
import {
  parseLeadingLuaLsAnnotations,
  parseLuaLsComment,
  type LuaLsClassTag,
  type LuaLsFieldTag,
  type LuaLsIdentifierSpan,
} from './luals.js';

export interface LuaDetachedProperty {
  readonly name: string;
  /** LHS `dot_index_expression` for code assignments or `comment` node for pure comment-only `---@field`. */
  readonly node: SyntaxNode;
  readonly nameRange: Range;
  readonly declaredType?: string;
  readonly visibility?: FieldVisibility;
  readonly fromLuaLS: boolean;
  /** True when a code-anchored property also has a merged `---@field` LuaLS annotation (refused in rename). */
  readonly hasMergedLuaLsField: boolean;
  readonly luaLsTypeRefs: readonly LuaLsIdentifierSpan[];
}

export interface LuaInheritanceSpec {
  readonly baseName: string;
  readonly baseRange: Range;
  readonly fromLuaLS: boolean;
}

export interface LuaTableOwner {
  readonly scopeKey: string; // 'chunk' | enclosing callable chain e.g. 'M$New'
  readonly simpleName: string; // 'M' | 'B' | 'self'
  readonly qualifiedName: string; // 'M' | 'A.B' | 'M$New$self' (suffix '$2' on duplicate in same fn)
  readonly parentQualifiedName?: string; // 'A' for nested 'A.B'
  readonly isSyntheticFactory: boolean;
  readonly isLocal: boolean;
  readonly fromLuaLS: boolean;
  /** True when a code-declared table has a paired `---@class` annotation (refused in rename). */
  readonly hasPairedLuaLsClass: boolean;
  /** Declaration anchor (0-based in extractSemanticGraph, 1-based in scope captures). */
  readonly declNode: SyntaxNode;
  /** Identifier leaf node for code declarations; undefined for comment-only `---@class`. */
  readonly nameNode?: SyntaxNode;
  /** Exact 1-based name range (identifier leaf or comment sub-span). */
  readonly nameRange: Range;
  readonly tableCtorNode?: SyntaxNode;
  readonly enclosingCallable?: SyntaxNode;
  readonly detachedProps: readonly LuaDetachedProperty[];
  /** Inline `field` names merged with a `---@field` LuaLS annotation (for `LuaFieldExtractor` + rename safety). */
  readonly inlineLuaLsFields: ReadonlyMap<string, LuaLsFieldTag>;
  readonly inheritance: readonly LuaInheritanceSpec[];
}

export interface LuaFileOwnerAnalysis {
  readonly owners: readonly LuaTableOwner[];
  readonly ownerByTableCtor: ReadonlyMap<number, LuaTableOwner>;
  readonly ownerByQualifiedName: ReadonlyMap<string, LuaTableOwner>;
  /** Maps enclosing callable node id -> returned factory/class type name (when inferred from `return self` or `return setmetatable(..., M)`). */
  readonly factoryReturnByCallable: ReadonlyMap<number, string>;
  /** Maps enclosing callable node id -> local variable name (`self`, etc.) -> synthetic factory owner. */
  readonly factoryOwnerByCallableAndVar: ReadonlyMap<number, ReadonlyMap<string, LuaTableOwner>>;
  /** Maps detached factory method node id -> its exact lexically-bound synthetic factory owner. */
  readonly factoryOwnerByDetachedMethodNodeId: ReadonlyMap<number, LuaTableOwner>;
  /** Maps `---@class` comment node id -> paired `LuaTableOwner` (or comment-only owner). */
  readonly classCommentHandled: ReadonlySet<number>;
  /** Maps `---@field` comment node id -> handled (either merged or detached). */
  readonly fieldCommentHandled: ReadonlySet<number>;
  /** Direct `field` and inline `field.value` (`function_definition`) node ids belonging to owned tables. */
  readonly ownedInlineMemberIds: ReadonlySet<number>;
  /** Identifier `nameNode.id`s of synthesized code-declared table owners. */
  readonly ownerNameNodeIds: ReadonlySet<number>;
  /** 0-based `endPosition.row` values for all `---` comments in the file (O(1) LuaLS pre-filter). */
  readonly luaLsCommentEndRows: ReadonlySet<number>;
  /** Module-level return statement, if any. */
  readonly moduleReturnNode: SyntaxNode | null;
}

const analysisCache = new WeakMap<SyntaxNode['tree'], LuaFileOwnerAnalysis>();

const EMPTY_LUALS_BLOCK = {
  classes: [] as readonly LuaLsClassTag[],
  fields: [] as readonly LuaLsFieldTag[],
  params: [] as readonly [],
  returns: [] as readonly [],
  types: [] as readonly {
    readonly rawTypes: readonly string[];
    readonly typeRefs: readonly LuaLsIdentifierSpan[];
  }[],
  comments: [] as readonly SyntaxNode[],
};

interface CandidateTable {
  readonly scopeKey: string;
  readonly simpleName: string;
  qualifiedName: string;
  /** Stable Pass-1 lookup key (`qualifiedName` for module tables, `#factory:<nameNode.id>` for factory locals). */
  readonly lookupKey: string;
  readonly parentQualifiedName?: string;
  readonly isSyntheticFactory: boolean;
  readonly isLocal: boolean;
  readonly declNode: SyntaxNode;
  readonly nameNode: SyntaxNode;
  readonly tableCtorNode: SyntaxNode;
  readonly enclosingCallable?: SyntaxNode;
  readonly setmetatableBase?: { readonly name: string; readonly range: Range };
  readonly pairedClassTag?: LuaLsClassTag;
  readonly pairedFieldTags: LuaLsFieldTag[];
  readonly inlineFieldNames: Set<string>;
  readonly hasInlineMethods: boolean;
  qualifiedAsOwner: boolean;
}

/** Extract `{ __index = Base }` or direct `Base` metatable base from `setmetatable(t, mt)`. */
function extractMetatableBase(
  mtArg: SyntaxNode | undefined,
  selfTableName: string,
): { readonly name: string; readonly range: Range } | null {
  if (!mtArg) return null;
  if (mtArg.type === 'identifier') {
    if (mtArg.text === selfTableName) return null;
    return { name: mtArg.text, range: luaNodeRange(mtArg) };
  }
  if (mtArg.type === 'dot_index_expression') {
    const p = dottedTablePath(mtArg);
    if (!p || p === selfTableName) return null;
    return { name: p, range: luaNodeRange(mtArg) };
  }
  if (mtArg.type === 'table_constructor') {
    for (const child of mtArg.namedChildren) {
      if (child.type !== 'field') continue;
      const fname = child.childForFieldName('name');
      const fval = child.childForFieldName('value');
      if (fname?.type === 'identifier' && fname.text === '__index' && fval) {
        const p = dottedTablePath(fval);
        if (p && p !== selfTableName) {
          return { name: p, range: luaNodeRange(fval) };
        }
      }
    }
  }
  return null;
}

/** Check if an expression is a `table_constructor` or `setmetatable({ ... }, mt)`. */
function unwrapTableInit(
  rhs: SyntaxNode | null | undefined,
  selfName: string,
): {
  readonly tableCtor: SyntaxNode;
  readonly setmetatableBase?: { readonly name: string; readonly range: Range };
} | null {
  if (!rhs) return null;
  if (rhs.type === 'table_constructor') {
    return { tableCtor: rhs };
  }
  if (rhs.type === 'function_call') {
    const fnName = rhs.childForFieldName('name');
    if (fnName?.type === 'identifier' && fnName.text === 'setmetatable') {
      const args = getLuaCallArguments(rhs);
      if (args.length >= 2 && args[0].type === 'table_constructor') {
        const base = extractMetatableBase(args[1], selfName);
        return { tableCtor: args[0], ...(base ? { setmetatableBase: base } : {}) };
      }
    }
  }
  return null;
}

function collectInlineTableFacts(tableCtor: SyntaxNode): {
  inlineFieldNames: Set<string>;
  hasInlineMethods: boolean;
} {
  const inlineFieldNames = new Set<string>();
  let hasInlineMethods = false;
  for (const child of tableCtor.namedChildren) {
    if (child.type !== 'field') continue;
    const fname = child.childForFieldName('name');
    const fval = child.childForFieldName('value');
    if (fname?.type === 'identifier') {
      inlineFieldNames.add(fname.text);
      if (fval?.type === 'function_definition') {
        hasInlineMethods = true;
      }
    }
  }
  return { inlineFieldNames, hasInlineMethods };
}

/** Find the top-level `return_statement` of a `chunk`, if any. */
function findModuleReturnStatement(root: SyntaxNode): SyntaxNode | null {
  for (let i = root.namedChildCount - 1; i >= 0; i--) {
    const child = root.namedChild(i);
    if (child?.type === 'return_statement') return child;
  }
  return null;
}

/**
 * Analyze a Lua syntax tree for all table owners, synthetic factory classes,
 * detached properties, and inheritance relationships.
 */
export function analyzeLuaFileOwners(root: SyntaxNode): LuaFileOwnerAnalysis {
  const tree = root.tree;
  const cached = analysisCache.get(tree);
  if (cached) return cached;

  const moduleReturnNode = findModuleReturnStatement(root);
  let moduleReturnedTableName: string | null = null;
  if (moduleReturnNode) {
    const exprList = moduleReturnNode.namedChildren.find((c) => c.type === 'expression_list');
    const vals = expressionListValues(exprList);
    if (vals.length === 1) {
      moduleReturnedTableName = dottedTablePath(vals[0]);
    }
  }

  // Track which root names at module level are declared `local`.
  const moduleLocalRoots = new Set<string>();
  const candidatesByQn = new Map<string, CandidateTable>();
  const candidatesList: CandidateTable[] = [];
  const detachedMethodFactoryCand = new Map<number, CandidateTable>();
  const classCommentHandled = new Set<number>();
  const fieldCommentHandled = new Set<number>();
  const luaLsCommentEndRows = new Set<number>();
  const luaLsDirectiveComments: SyntaxNode[] = [];

  const leadingLuaLs = (node: SyntaxNode) => {
    if (luaLsCommentEndRows.size === 0) return EMPTY_LUALS_BLOCK;
    const row = node.startPosition.row;
    if (!luaLsCommentEndRows.has(row - 1) && !luaLsCommentEndRows.has(row)) {
      return EMPTY_LUALS_BLOCK;
    }
    return parseLeadingLuaLsAnnotations(node);
  };

  // Track detached methods, detached properties, and inheritance clues (keyed by candidate `lookupKey`).
  const ownersWithDetachedMethods = new Set<string>();
  const ownersWithDetachedProps = new Set<string>();
  const ownersWithMetatable = new Set<string>();
  const inheritanceByOwnerQn = new Map<string, LuaInheritanceSpec[]>();
  const detachedPropSites = new Map<
    string,
    {
      readonly name: string;
      readonly node: SyntaxNode;
      readonly nameRange: Range;
      readonly declaredType?: string;
      readonly typeRefs: readonly LuaLsIdentifierSpan[];
    }[]
  >();
  // Factory-callable `return <var>` (specific declaration node ID in scope) and `return setmetatable(..., M)` tracking.
  const returnedFactoryDeclIds = new Set<number>();
  const callableReturnedMetatableClass = new Map<number, string>();

  const addInheritance = (ownerQn: string, spec: LuaInheritanceSpec): void => {
    if (spec.baseName === ownerQn) return;
    let list = inheritanceByOwnerQn.get(ownerQn);
    if (!list) {
      list = [];
      inheritanceByOwnerQn.set(ownerQn, list);
    }
    if (!list.some((x) => x.baseName === spec.baseName && x.fromLuaLS === spec.fromLuaLS)) {
      list.push(spec);
    }
  };

  const addDetachedPropSite = (
    ownerQn: string,
    prop: {
      readonly name: string;
      readonly node: SyntaxNode;
      readonly nameRange: Range;
      readonly declaredType?: string;
      readonly typeRefs: readonly LuaLsIdentifierSpan[];
    },
  ): void => {
    let list = detachedPropSites.get(ownerQn);
    if (!list) {
      list = [];
      detachedPropSites.set(ownerQn, list);
    }
    list.push(prop);
    ownersWithDetachedProps.add(ownerQn);
  };

  // Pass 1: single-pass TreeCursor DFS over the AST to discover table candidates,
  // local roots, returns, methods, properties, metatables, and LuaLS comments without
  // materializing SyntaxNode wrappers or calling `.parent` on giant data tables.
  const cursor = root.walk();
  const callableStack: SyntaxNode[] = [];
  const callableDepths: number[] = [];
  const factoryLexicalFrames: {
    readonly depth: number;
    readonly callableId: number;
    readonly locals: Map<string, CandidateTable | null>;
  }[] = [];
  const typeStack: string[] = [];
  let depth = 0;

  const pushCallableFrame = (fnNode: SyntaxNode, atDepth: number): void => {
    callableStack.push(fnNode);
    callableDepths.push(atDepth);
    factoryLexicalFrames.push({ depth: atDepth, callableId: fnNode.id, locals: new Map() });
  };

  const popScopes = (targetDepth: number): void => {
    while (callableDepths.length > 0 && callableDepths[callableDepths.length - 1] >= targetDepth) {
      callableDepths.pop();
      callableStack.pop();
    }
    while (
      factoryLexicalFrames.length > 0 &&
      factoryLexicalFrames[factoryLexicalFrames.length - 1].depth >= targetDepth
    ) {
      factoryLexicalFrames.pop();
    }
  };

  const bindFactoryLocal = (
    callableId: number,
    name: string,
    cand: CandidateTable | null,
  ): void => {
    for (let idx = factoryLexicalFrames.length - 1; idx >= 0; idx--) {
      const frame = factoryLexicalFrames[idx];
      if (frame.callableId === callableId) {
        frame.locals.set(name, cand);
        return;
      }
    }
  };

  const lookupActiveFactoryCandidate = (
    callableId: number,
    name: string,
  ): CandidateTable | undefined => {
    for (let idx = factoryLexicalFrames.length - 1; idx >= 0; idx--) {
      const frame = factoryLexicalFrames[idx];
      if (frame.callableId !== callableId) break;
      if (frame.locals.has(name)) {
        return frame.locals.get(name) ?? undefined;
      }
    }
    return undefined;
  };

  let reachedRoot = false;
  while (!reachedRoot) {
    const curType = cursor.nodeType;
    typeStack[depth] = curType;

    if (cursor.nodeIsNamed) {
      if (curType === 'block' && callableStack.length > 0) {
        factoryLexicalFrames.push({
          depth,
          callableId: callableStack[callableStack.length - 1].id,
          locals: new Map(),
        });
      } else if (curType === 'comment') {
        const txt = cursor.nodeText;
        if (txt.startsWith('---')) {
          const cNode = cursor.currentNode;
          luaLsCommentEndRows.add(cNode.endPosition.row);
          if (txt.startsWith('---@')) {
            luaLsDirectiveComments.push(cNode);
          }
        }
      } else if (curType === 'variable_declaration') {
        const node = cursor.currentNode;
        const enclosingFn =
          callableStack.length > 0 ? callableStack[callableStack.length - 1] : null;
        const isMod = enclosingFn === null;
        const assign = node.namedChildren.find((c) => c.type === 'assignment_statement');
        if (assign) {
          const { varList, exprList } = assignmentLists(assign);
          const lhsList = variableListNames(varList);
          const rhsList = expressionListValues(exprList);
          const luals = leadingLuaLs(node);
          for (let i = 0; i < lhsList.length; i++) {
            const lhs = lhsList[i];
            if (lhs.type !== 'identifier') continue;
            if (isMod) moduleLocalRoots.add(lhs.text);
            const rhs = rhsList[i];
            const init = unwrapTableInit(rhs, lhs.text);
            if (!init) {
              // Shadow any outer factory local table with the same name in this lexical block.
              if (enclosingFn) bindFactoryLocal(enclosingFn.id, lhs.text, null);
              continue;
            }
            const { inlineFieldNames, hasInlineMethods } = collectInlineTableFacts(init.tableCtor);
            if (!enclosingFn) {
              const qn = lhs.text;
              if (!candidatesByQn.has(qn)) {
                const pairedClass =
                  luals.classes.find((c) => c.name === qn) ??
                  (lhsList.length === 1 ? luals.classes[0] : undefined);
                if (pairedClass) classCommentHandled.add(pairedClass.commentNode.id);
                const pairedFields = pairedClass || lhsList.length === 1 ? [...luals.fields] : [];
                for (const f of pairedFields) fieldCommentHandled.add(f.commentNode.id);
                const declNode = lhsList.length === 1 ? node : init.tableCtor;
                const cand: CandidateTable = {
                  scopeKey: 'chunk',
                  simpleName: lhs.text,
                  qualifiedName: qn,
                  lookupKey: qn,
                  isSyntheticFactory: false,
                  isLocal: true,
                  declNode,
                  nameNode: lhs,
                  tableCtorNode: init.tableCtor,
                  setmetatableBase: init.setmetatableBase,
                  pairedClassTag: pairedClass,
                  pairedFieldTags: pairedFields,
                  inlineFieldNames,
                  hasInlineMethods,
                  qualifiedAsOwner: Boolean(
                    hasInlineMethods ||
                    pairedClass ||
                    init.setmetatableBase ||
                    moduleReturnedTableName === qn,
                  ),
                };
                candidatesByQn.set(qn, cand);
                candidatesList.push(cand);
                if (init.setmetatableBase) {
                  ownersWithMetatable.add(qn);
                  addInheritance(qn, {
                    baseName: init.setmetatableBase.name,
                    baseRange: init.setmetatableBase.range,
                    fromLuaLS: false,
                  });
                }
              }
            } else {
              // Potential factory local table (`local self = { ... }` inside `function M.New()`).
              const chainKey = enclosingCallableChainKey(node);
              const baseQn = `${chainKey}$${lhs.text}`;
              const lookupKey = `#factory:${lhs.id}`;
              const pairedClass = luals.classes.find(
                (c) => c.name === lhs.text || c.name === baseQn,
              );
              if (pairedClass) classCommentHandled.add(pairedClass.commentNode.id);
              const pairedFields = pairedClass ? [...luals.fields] : [];
              for (const f of pairedFields) fieldCommentHandled.add(f.commentNode.id);
              const declNode = lhsList.length === 1 ? node : init.tableCtor;
              const cand: CandidateTable = {
                scopeKey: chainKey,
                simpleName: lhs.text,
                qualifiedName: baseQn,
                lookupKey,
                isSyntheticFactory: true,
                isLocal: true,
                declNode,
                nameNode: lhs,
                tableCtorNode: init.tableCtor,
                enclosingCallable: enclosingFn,
                setmetatableBase: init.setmetatableBase,
                pairedClassTag: pairedClass,
                pairedFieldTags: pairedFields,
                inlineFieldNames,
                hasInlineMethods,
                qualifiedAsOwner: Boolean(hasInlineMethods || pairedClass),
              };
              bindFactoryLocal(enclosingFn.id, lhs.text, cand);
              candidatesList.push(cand);
              if (init.setmetatableBase) {
                addInheritance(lookupKey, {
                  baseName: init.setmetatableBase.name,
                  baseRange: init.setmetatableBase.range,
                  fromLuaLS: false,
                });
              }
            }
          }
        } else {
          const varList = node.namedChildren.find((c) => c.type === 'variable_list');
          for (const lhs of variableListNames(varList)) {
            if (lhs.type !== 'identifier') continue;
            if (isMod) moduleLocalRoots.add(lhs.text);
            else if (enclosingFn) bindFactoryLocal(enclosingFn.id, lhs.text, null);
          }
        }
      } else if (
        curType === 'assignment_statement' &&
        (depth === 0 || typeStack[depth - 1] !== 'variable_declaration')
      ) {
        const node = cursor.currentNode;
        const { varList, exprList } = assignmentLists(node);
        const lhsList = variableListNames(varList);
        const rhsList = expressionListValues(exprList);
        const luals = leadingLuaLs(node);
        const enclosingFn =
          callableStack.length > 0 ? callableStack[callableStack.length - 1] : null;

        for (let i = 0; i < lhsList.length; i++) {
          const lhs = lhsList[i];
          const rhs = rhsList[i];

          // 1. Check `C.__index = B` inheritance
          if (
            lhs.type === 'dot_index_expression' &&
            lhs.childForFieldName('field')?.text === '__index'
          ) {
            const targetOwner = dottedTablePath(lhs.childForFieldName('table'));
            if (targetOwner) {
              ownersWithMetatable.add(targetOwner);
              if (rhs) {
                const basePath = dottedTablePath(rhs);
                if (basePath && basePath !== targetOwner) {
                  addInheritance(targetOwner, {
                    baseName: basePath,
                    baseRange: luaNodeRange(rhs),
                    fromLuaLS: false,
                  });
                }
              }
            }
            continue;
          }

          // 2. Check table initialization `M = {}` or `A.B = {}` at module level
          const path = dottedTablePath(lhs);
          if (path && !enclosingFn) {
            const init = unwrapTableInit(rhs, path);
            if (init && !candidatesByQn.has(path)) {
              const { inlineFieldNames, hasInlineMethods } = collectInlineTableFacts(
                init.tableCtor,
              );
              const rootId = dottedRootIdentifier(lhs);
              const isDotted = lhs.type === 'dot_index_expression';
              const parentQualifiedName = isDotted
                ? (dottedTablePath(lhs.childForFieldName('table')) ?? undefined)
                : undefined;
              const simpleName = isDotted
                ? (lhs.childForFieldName('field')?.text ?? path)
                : lhs.text;
              const nameNode = isDotted ? (lhs.childForFieldName('field') ?? lhs) : lhs;
              const isLocal = rootId ? moduleLocalRoots.has(rootId.text) : false;
              const pairedClass =
                luals.classes.find((c) => c.name === path || c.name === simpleName) ??
                (lhsList.length === 1 ? luals.classes[0] : undefined);
              if (pairedClass) classCommentHandled.add(pairedClass.commentNode.id);
              const pairedFields = pairedClass || lhsList.length === 1 ? [...luals.fields] : [];
              for (const f of pairedFields) fieldCommentHandled.add(f.commentNode.id);
              const declNode = lhsList.length === 1 ? node : init.tableCtor;
              const cand: CandidateTable = {
                scopeKey: 'chunk',
                simpleName,
                qualifiedName: path,
                lookupKey: path,
                parentQualifiedName,
                isSyntheticFactory: false,
                isLocal,
                declNode,
                nameNode,
                tableCtorNode: init.tableCtor,
                setmetatableBase: init.setmetatableBase,
                pairedClassTag: pairedClass,
                pairedFieldTags: pairedFields,
                inlineFieldNames,
                hasInlineMethods,
                qualifiedAsOwner: Boolean(
                  hasInlineMethods ||
                  pairedClass ||
                  init.setmetatableBase ||
                  moduleReturnedTableName === path,
                ),
              };
              candidatesByQn.set(path, cand);
              candidatesList.push(cand);
              if (init.setmetatableBase) {
                ownersWithMetatable.add(path);
                addInheritance(path, {
                  baseName: init.setmetatableBase.name,
                  baseRange: init.setmetatableBase.range,
                  fromLuaLS: false,
                });
              }
              continue;
            }
          }

          // 3. Detached method assignment `M.f = function() end` or `A.B.f = function() end` or `self.f = function() end`
          if (lhs.type === 'dot_index_expression' && rhs?.type === 'function_definition') {
            const tablePath = dottedTablePath(lhs.childForFieldName('table'));
            if (tablePath) {
              if (enclosingFn) {
                const fac = lookupActiveFactoryCandidate(enclosingFn.id, tablePath);
                if (fac) {
                  fac.qualifiedAsOwner = true;
                  ownersWithDetachedMethods.add(fac.lookupKey);
                  detachedMethodFactoryCand.set(rhs.id, fac);
                }
              } else {
                ownersWithDetachedMethods.add(tablePath);
              }
            }
            continue;
          }

          // 4. Detached property assignment `M.X = 1` / `A.B.X = 1` / `self.x = 1`
          if (lhs.type === 'dot_index_expression' && rhs?.type !== 'function_definition') {
            const fieldNode = lhs.childForFieldName('field');
            const tableNode = lhs.childForFieldName('table');
            const tablePath = dottedTablePath(tableNode);
            if (fieldNode && tablePath && !fieldNode.text.startsWith('__')) {
              const declaredType = luals.types[0]?.rawTypes[i] ?? luals.types[0]?.rawTypes[0];
              const typeRefs = luals.types[0]?.typeRefs ?? [];
              if (enclosingFn) {
                // Inside a function: check factory local table first, else colon method's `self` owner!
                const fac = lookupActiveFactoryCandidate(enclosingFn.id, tablePath);
                if (fac) {
                  addDetachedPropSite(fac.lookupKey, {
                    name: fieldNode.text,
                    node: lhs,
                    nameRange: luaNodeRange(fieldNode),
                    declaredType,
                    typeRefs,
                  });
                } else if (tablePath === 'self') {
                  const colonOwner = enclosingColonMethodOwnerPath(enclosingFn);
                  if (colonOwner) {
                    addDetachedPropSite(colonOwner, {
                      name: fieldNode.text,
                      node: lhs,
                      nameRange: luaNodeRange(fieldNode),
                      declaredType,
                      typeRefs,
                    });
                  }
                }
              } else {
                addDetachedPropSite(tablePath, {
                  name: fieldNode.text,
                  node: lhs,
                  nameRange: luaNodeRange(fieldNode),
                  declaredType,
                  typeRefs,
                });
              }
            }
          }
        }
      } else if (curType === 'function_declaration') {
        const node = cursor.currentNode;
        const enclosingFn =
          callableStack.length > 0 ? callableStack[callableStack.length - 1] : null;
        const nameNode = node.childForFieldName('name');
        if (
          nameNode?.type === 'dot_index_expression' ||
          nameNode?.type === 'method_index_expression'
        ) {
          const tablePath = dottedTablePath(nameNode.childForFieldName('table'));
          if (tablePath) {
            if (enclosingFn) {
              const fac = lookupActiveFactoryCandidate(enclosingFn.id, tablePath);
              if (fac) {
                fac.qualifiedAsOwner = true;
                ownersWithDetachedMethods.add(fac.lookupKey);
                detachedMethodFactoryCand.set(node.id, fac);
              }
            } else {
              ownersWithDetachedMethods.add(tablePath);
            }
          }
        }
        pushCallableFrame(node, depth);
      } else if (curType === 'function_definition') {
        pushCallableFrame(cursor.currentNode, depth);
      } else if (curType === 'function_call') {
        let isSetMetatable = false;
        if (cursor.gotoFirstChild()) {
          if (cursor.nodeType === 'identifier' && cursor.nodeText === 'setmetatable') {
            isSetMetatable = true;
          }
          cursor.gotoParent();
        }
        if (isSetMetatable) {
          const node = cursor.currentNode;
          const args = getLuaCallArguments(node);
          if (args.length >= 2) {
            const targetPath = dottedTablePath(args[0]);
            if (targetPath) {
              const enclosingFn =
                callableStack.length > 0 ? callableStack[callableStack.length - 1] : null;
              const fac = enclosingFn
                ? lookupActiveFactoryCandidate(enclosingFn.id, targetPath)
                : undefined;
              const ownerKey = fac ? fac.lookupKey : targetPath;
              ownersWithMetatable.add(ownerKey);
              const base = extractMetatableBase(args[1], targetPath);
              if (base) {
                addInheritance(ownerKey, {
                  baseName: base.name,
                  baseRange: base.range,
                  fromLuaLS: false,
                });
              }
            }
          }
        }
      } else if (curType === 'return_statement' && callableStack.length > 0) {
        const node = cursor.currentNode;
        const enclosingFn = callableStack[callableStack.length - 1];
        const exprList = node.namedChildren.find((c) => c.type === 'expression_list');
        const vals = expressionListValues(exprList);
        if (vals.length >= 1) {
          const first = vals[0];
          if (first.type === 'identifier') {
            const fac = lookupActiveFactoryCandidate(enclosingFn.id, first.text);
            if (fac) {
              returnedFactoryDeclIds.add(fac.nameNode.id);
            }
          } else if (first.type === 'function_call') {
            const fnName = first.childForFieldName('name');
            if (fnName?.type === 'identifier' && fnName.text === 'setmetatable') {
              const args = getLuaCallArguments(first);
              if (args.length >= 2) {
                const base = extractMetatableBase(args[1], '');
                if (base) callableReturnedMetatableClass.set(enclosingFn.id, base.name);
                if (args[0].type === 'identifier') {
                  const fac = lookupActiveFactoryCandidate(enclosingFn.id, args[0].text);
                  if (fac) {
                    returnedFactoryDeclIds.add(fac.nameNode.id);
                  }
                }
              }
            }
          }
        }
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
      popScopes(depth);
      continue;
    }
    while (true) {
      if (!cursor.gotoParent()) {
        reachedRoot = true;
        break;
      }
      depth--;
      popScopes(depth);
      if (cursor.gotoNextSibling()) {
        break;
      }
    }
  }

  // Pass 2: finalize which candidates qualify as LuaTableOwners.
  // First mark candidates with detached methods, detached props, metatables, or returned factory tables.
  for (const cand of candidatesList) {
    if (cand.isSyntheticFactory && cand.enclosingCallable) {
      const isReturned = returnedFactoryDeclIds.has(cand.nameNode.id);
      const hasOwnMembers =
        cand.hasInlineMethods ||
        cand.inlineFieldNames.size > 0 ||
        ownersWithDetachedMethods.has(cand.lookupKey) ||
        ownersWithDetachedProps.has(cand.lookupKey);
      if (
        isReturned &&
        (hasOwnMembers || cand.setmetatableBase || ownersWithMetatable.has(cand.lookupKey))
      ) {
        cand.qualifiedAsOwner = true;
      } else if (ownersWithDetachedMethods.has(cand.lookupKey) || cand.hasInlineMethods) {
        cand.qualifiedAsOwner = true;
      }
    } else {
      if (
        ownersWithDetachedMethods.has(cand.lookupKey) ||
        ownersWithDetachedProps.has(cand.lookupKey) ||
        ownersWithMetatable.has(cand.lookupKey)
      ) {
        cand.qualifiedAsOwner = true;
      }
    }
  }

  // Disambiguate qualified synthetic factory names (`$2`, ...) ONLY among candidates that actually qualify.
  const qualifiedFactoryCounts = new Map<number, Map<string, number>>();
  for (const cand of candidatesList) {
    if (!cand.qualifiedAsOwner || !cand.isSyntheticFactory || !cand.enclosingCallable) continue;
    let counts = qualifiedFactoryCounts.get(cand.enclosingCallable.id);
    if (!counts) {
      counts = new Map();
      qualifiedFactoryCounts.set(cand.enclosingCallable.id, counts);
    }
    const seenCount = (counts.get(cand.simpleName) ?? 0) + 1;
    counts.set(cand.simpleName, seenCount);
    const suffix = seenCount > 1 ? `$${seenCount}` : '';
    cand.qualifiedName = `${cand.scopeKey}$${cand.simpleName}${suffix}`;
  }

  // Promote parent namespaces of qualified nested classes (`A.B` qualifies `A`).
  let changed = true;
  while (changed) {
    changed = false;
    for (const cand of candidatesList) {
      if (!cand.qualifiedAsOwner || !cand.parentQualifiedName) continue;
      const parent = candidatesByQn.get(cand.parentQualifiedName);
      if (parent && !parent.qualifiedAsOwner) {
        parent.qualifiedAsOwner = true;
        changed = true;
      }
    }
  }

  const owners: LuaTableOwner[] = [];
  const ownerByTableCtor = new Map<number, LuaTableOwner>();
  const ownerByQualifiedName = new Map<string, LuaTableOwner>();
  const factoryOwnerByCallableAndVar = new Map<number, Map<string, LuaTableOwner>>();
  const factoryOwnerByCand = new Map<CandidateTable, LuaTableOwner>();
  const factoryOwnerByDetachedMethodNodeId = new Map<number, LuaTableOwner>();
  const factoryReturnByCallable = new Map<number, string>();

  // Build finalized LuaTableOwner objects for code-declared candidates.
  for (const cand of candidatesList) {
    if (!cand.qualifiedAsOwner) continue;

    // Collect inheritance (code + paired LuaLS ---@class : Base).
    const inh: LuaInheritanceSpec[] = [...(inheritanceByOwnerQn.get(cand.lookupKey) ?? [])];
    if (cand.pairedClassTag) {
      for (const b of cand.pairedClassTag.bases) {
        if (
          b.name !== cand.qualifiedName &&
          !inh.some((x) => x.baseName === b.name && x.fromLuaLS)
        ) {
          inh.push({ baseName: b.name, baseRange: b.range, fromLuaLS: true });
        }
      }
    }

    // Separate paired `---@field` tags: those matching inline fields merge into `inlineLuaLsFields`;
    // the rest merge with detached code sites or become comment-only detached properties.
    const inlineLuaLsFields = new Map<string, LuaLsFieldTag>();
    const luaLsDetachedByName = new Map<string, LuaLsFieldTag>();
    for (const ftag of cand.pairedFieldTags) {
      if (cand.inlineFieldNames.has(ftag.name)) {
        if (!inlineLuaLsFields.has(ftag.name)) inlineLuaLsFields.set(ftag.name, ftag);
      } else if (!luaLsDetachedByName.has(ftag.name)) {
        luaLsDetachedByName.set(ftag.name, ftag);
      }
    }

    // Deduplicate detached properties: exclude inline fields; prefer first code dot_index_expression span,
    // merging LuaLS ---@field metadata if present.
    const detachedProps: LuaDetachedProperty[] = [];
    const seenDetached = new Set<string>();
    for (const site of detachedPropSites.get(cand.lookupKey) ?? []) {
      if (cand.inlineFieldNames.has(site.name)) continue;
      if (seenDetached.has(site.name)) continue;
      seenDetached.add(site.name);
      const mergedTag = luaLsDetachedByName.get(site.name);
      detachedProps.push({
        name: site.name,
        node: site.node,
        nameRange: site.nameRange,
        declaredType: mergedTag?.rawType ?? site.declaredType,
        visibility: mergedTag?.visibility,
        fromLuaLS: false,
        hasMergedLuaLsField: mergedTag !== undefined,
        luaLsTypeRefs: mergedTag?.typeRefs ?? site.typeRefs,
      });
    }
    for (const [fname, ftag] of luaLsDetachedByName) {
      if (seenDetached.has(fname)) continue;
      seenDetached.add(fname);
      detachedProps.push({
        name: fname,
        node: ftag.commentNode,
        nameRange: ftag.nameRange,
        declaredType: ftag.rawType,
        visibility: ftag.visibility,
        fromLuaLS: true,
        hasMergedLuaLsField: false,
        luaLsTypeRefs: ftag.typeRefs,
      });
    }

    const owner: LuaTableOwner = {
      scopeKey: cand.scopeKey,
      simpleName: cand.simpleName,
      qualifiedName: cand.qualifiedName,
      ...(cand.parentQualifiedName ? { parentQualifiedName: cand.parentQualifiedName } : {}),
      isSyntheticFactory: cand.isSyntheticFactory,
      isLocal: cand.isLocal,
      fromLuaLS: false,
      hasPairedLuaLsClass: cand.pairedClassTag !== undefined,
      declNode: cand.declNode,
      nameNode: cand.nameNode,
      nameRange: luaNodeRange(cand.nameNode),
      tableCtorNode: cand.tableCtorNode,
      ...(cand.enclosingCallable ? { enclosingCallable: cand.enclosingCallable } : {}),
      detachedProps,
      inlineLuaLsFields,
      inheritance: inh,
    };

    owners.push(owner);
    ownerByTableCtor.set(cand.tableCtorNode.id, owner);
    ownerByQualifiedName.set(owner.qualifiedName, owner);
    if (cand.isSyntheticFactory && cand.enclosingCallable) {
      factoryOwnerByCand.set(cand, owner);
      let byVar = factoryOwnerByCallableAndVar.get(cand.enclosingCallable.id);
      if (!byVar) {
        byVar = new Map();
        factoryOwnerByCallableAndVar.set(cand.enclosingCallable.id, byVar);
      }
      byVar.set(cand.simpleName, owner);
      if (returnedFactoryDeclIds.has(cand.nameNode.id)) {
        factoryReturnByCallable.set(cand.enclosingCallable.id, owner.qualifiedName);
      }
    }
  }

  for (const [methodNodeId, cand] of detachedMethodFactoryCand) {
    const owner = factoryOwnerByCand.get(cand);
    if (owner) factoryOwnerByDetachedMethodNodeId.set(methodNodeId, owner);
  }

  // Record `return setmetatable({}, M)` factory return types when no synthetic class was created.
  for (const [fnId, baseName] of callableReturnedMetatableClass) {
    if (!factoryReturnByCallable.has(fnId)) {
      factoryReturnByCallable.set(fnId, baseName);
    }
  }

  // Pass 3: standalone (pure comment-only) `---@class` blocks (not paired with a code table).
  if (luaLsDirectiveComments.length > 0) {
    collectStandaloneLuaLsClasses(
      luaLsDirectiveComments,
      classCommentHandled,
      fieldCommentHandled,
      ownerByQualifiedName,
      owners,
    );
  }

  const ownedInlineMemberIds = new Set<number>();
  const ownerNameNodeIds = new Set<number>();
  for (const owner of owners) {
    if (owner.nameNode) ownerNameNodeIds.add(owner.nameNode.id);
    if (owner.tableCtorNode) {
      for (const child of owner.tableCtorNode.namedChildren) {
        if (child.type !== 'field') continue;
        ownedInlineMemberIds.add(child.id);
        const val = child.childForFieldName('value');
        if (val?.type === 'function_definition') {
          ownedInlineMemberIds.add(val.id);
        }
      }
    }
  }

  const analysis: LuaFileOwnerAnalysis = {
    owners,
    ownerByTableCtor,
    ownerByQualifiedName,
    factoryReturnByCallable,
    factoryOwnerByCallableAndVar,
    factoryOwnerByDetachedMethodNodeId,
    classCommentHandled,
    fieldCommentHandled,
    ownedInlineMemberIds,
    ownerNameNodeIds,
    luaLsCommentEndRows,
    moduleReturnNode,
  };
  analysisCache.set(tree, analysis);
  return analysis;
}

function collectStandaloneLuaLsClasses(
  comments: readonly SyntaxNode[],
  classCommentHandled: Set<number>,
  fieldCommentHandled: Set<number>,
  ownerByQualifiedName: Map<string, LuaTableOwner>,
  owners: LuaTableOwner[],
): void {
  let i = 0;
  while (i < comments.length) {
    const c = comments[i];
    if (classCommentHandled.has(c.id)) {
      i++;
      continue;
    }
    const parsed = parseLuaLsComment(c);
    if (parsed?.kind !== 'class') {
      i++;
      continue;
    }
    classCommentHandled.add(c.id);
    const classTag = parsed.tag;
    const fields: LuaLsFieldTag[] = [];
    let expectedRow = c.endPosition.row + 1;
    let j = i + 1;
    while (j < comments.length) {
      const next = comments[j];
      if (next.startPosition.row > expectedRow) break;
      const nextParsed = parseLuaLsComment(next);
      if (nextParsed?.kind === 'class') break;
      if (nextParsed?.kind === 'field' && !fieldCommentHandled.has(next.id)) {
        fieldCommentHandled.add(next.id);
        fields.push(nextParsed.tag);
      }
      expectedRow = next.endPosition.row + 1;
      j++;
    }
    i = j;

    if (ownerByQualifiedName.has(classTag.name)) continue;
    const dotIdx = classTag.name.lastIndexOf('.');
    const simpleName = dotIdx >= 0 ? classTag.name.slice(dotIdx + 1) : classTag.name;
    const parentQualifiedName = dotIdx >= 0 ? classTag.name.slice(0, dotIdx) : undefined;
    const detachedProps: LuaDetachedProperty[] = [];
    const seen = new Set<string>();
    for (const ftag of fields) {
      if (seen.has(ftag.name)) continue;
      seen.add(ftag.name);
      detachedProps.push({
        name: ftag.name,
        node: ftag.commentNode,
        nameRange: ftag.nameRange,
        declaredType: ftag.rawType,
        visibility: ftag.visibility,
        fromLuaLS: true,
        hasMergedLuaLsField: false,
        luaLsTypeRefs: ftag.typeRefs,
      });
    }
    const owner: LuaTableOwner = {
      scopeKey: 'chunk',
      simpleName,
      qualifiedName: classTag.name,
      ...(parentQualifiedName ? { parentQualifiedName } : {}),
      isSyntheticFactory: false,
      isLocal: false,
      fromLuaLS: true,
      hasPairedLuaLsClass: false,
      declNode: classTag.commentNode,
      nameRange: classTag.nameRange,
      detachedProps,
      inlineLuaLsFields: new Map(),
      inheritance: classTag.bases.map((b) => ({
        baseName: b.name,
        baseRange: b.range,
        fromLuaLS: true,
      })),
    };
    owners.push(owner);
    ownerByQualifiedName.set(owner.qualifiedName, owner);
  }
}

/** Return the owning table path (`M` or `A.B`) when `fnNode` is a colon method `function M:m()` or `function self:Tick()`. */
export function enclosingColonMethodOwnerPath(fnNode: SyntaxNode): string | null {
  if (fnNode.type !== 'function_declaration') return null;
  const nameNode = fnNode.childForFieldName('name');
  if (nameNode?.type !== 'method_index_expression') return null;
  return dottedTablePath(nameNode.childForFieldName('table'));
}

export function collectLuaTableOwners(tree: Parser.Tree): readonly LuaTableOwner[] {
  return analyzeLuaFileOwners(tree.rootNode).owners;
}

export function extractLuaSemanticGraph(
  tree: Parser.Tree,
  filePath: string,
  _sourceText: string,
): ProviderSemanticGraph {
  const owners = collectLuaTableOwners(tree);
  const nodes: ProviderSemanticNode[] = [];
  const symbols: ProviderSemanticSymbol[] = [];
  const relationships: ProviderSemanticRelationship[] = [];
  const fileId = generateId('File', filePath);

  for (const owner of owners) {
    const classId = generateId('Class', `${filePath}:${owner.qualifiedName}`);
    const isExported = !owner.isLocal && !owner.isSyntheticFactory;
    nodes.push({
      id: classId,
      label: 'Class',
      properties: {
        name: owner.simpleName,
        filePath,
        startLine: owner.declNode.startPosition.row, // 0-based
        endLine: owner.declNode.endPosition.row,
        startColumn: owner.declNode.startPosition.column,
        language: SupportedLanguages.Lua,
        isExported,
        qualifiedName: owner.qualifiedName,
      },
    });
    symbols.push({
      filePath,
      nodeId: classId,
      type: 'Class',
      name: owner.simpleName,
      qualifiedName: owner.qualifiedName,
    });
    relationships.push({
      id: generateId('DEFINES', `${fileId}->${classId}`),
      sourceId: fileId,
      targetId: classId,
      type: 'DEFINES',
      confidence: EdgeConfidence.fileDefinition,
      reason: '',
    });

    for (const prop of owner.detachedProps) {
      const propQn = `${owner.qualifiedName}.${prop.name}`;
      const propId = generateId('Property', `${filePath}:${propQn}`);
      nodes.push({
        id: propId,
        label: 'Property',
        properties: {
          name: prop.name,
          filePath,
          startLine: prop.node.startPosition.row, // 0-based
          endLine: prop.node.endPosition.row,
          startColumn: prop.node.startPosition.column,
          language: SupportedLanguages.Lua,
          isExported: true,
          ownerId: classId,
          qualifiedName: propQn,
          ...(prop.declaredType ? { declaredType: prop.declaredType } : {}),
          ...(prop.visibility ? { visibility: prop.visibility } : {}),
        },
      });
      symbols.push({
        filePath,
        nodeId: propId,
        type: 'Property',
        name: prop.name,
        qualifiedName: propQn,
        ownerId: classId,
        ...(prop.declaredType ? { declaredType: prop.declaredType } : {}),
      });
      relationships.push({
        id: generateId('HAS_PROPERTY', `${classId}->${propId}`),
        sourceId: classId,
        targetId: propId,
        type: 'HAS_PROPERTY',
        confidence: EdgeConfidence.memberOwnership,
        reason: '',
      });
    }
  }

  return { nodes, symbols, relationships };
}

/** Return the owning `LuaTableOwner` if `tableCtor` is an owned table constructor. */
export function getOwnerForTableConstructor(
  tableCtor: SyntaxNode | null | undefined,
): LuaTableOwner | null {
  if (!tableCtor || tableCtor.type !== 'table_constructor') return null;
  const analysis = analyzeLuaFileOwners(tableCtor.tree.rootNode);
  return analysis.ownerByTableCtor.get(tableCtor.id) ?? null;
}

/** Return the enclosing `table_constructor` if `defNode` is an inline `field` or `field.value` (`function_definition`). */
export function enclosingTableConstructor(defNode: SyntaxNode): SyntaxNode | null {
  if (defNode.type === 'field' && defNode.parent?.type === 'table_constructor') {
    return defNode.parent;
  }
  if (
    defNode.type === 'function_definition' &&
    defNode.parent?.type === 'field' &&
    defNode.parent.parent?.type === 'table_constructor'
  ) {
    return defNode.parent.parent;
  }
  return null;
}

/** True when `defNode` is an inline member (`field` or `field.value` `function_definition`) of an owned table constructor. */
export function isOwnedInlineTableMember(defNode: SyntaxNode): boolean {
  const analysis = analyzeLuaFileOwners(defNode.tree.rootNode);
  return analysis.ownedInlineMemberIds.has(defNode.id);
}

/** Return the qualified name of an owned `table_constructor`, or `undefined`. */
export function ownedTableQualifiedName(
  tableCtor: SyntaxNode | null | undefined,
): string | undefined {
  return getOwnerForTableConstructor(tableCtor)?.qualifiedName;
}

/**
 * Resolve the owning `LuaTableOwner` (or external/same-file hint) for a `Method` or `Property` definition node.
 */
export function resolveLuaOwnerHint(
  defNode: SyntaxNode,
  nodeLabel: 'Method' | 'Property',
): { readonly qualifiedName: string; readonly isLocal: boolean } | null {
  const analysis = analyzeLuaFileOwners(defNode.tree.rootNode);

  // 1. Inline table-constructor member (top-level or factory).
  const tableCtor = enclosingTableConstructor(defNode);
  if (tableCtor) {
    const owner = analysis.ownerByTableCtor.get(tableCtor.id);
    if (owner) {
      return { qualifiedName: owner.qualifiedName, isLocal: owner.isLocal };
    }
    return null;
  }

  if (nodeLabel !== 'Method') return null;

  // 2. Detached `function M.f()` / `function M:f()` / `function self:Tick()`
  let tablePath: string | null = null;
  if (defNode.type === 'function_declaration') {
    const nameNode = defNode.childForFieldName('name');
    if (nameNode?.type === 'dot_index_expression' || nameNode?.type === 'method_index_expression') {
      tablePath = dottedTablePath(nameNode.childForFieldName('table'));
    }
  } else if (defNode.type === 'function_definition') {
    const lhs = matchPositionalAssignmentLhs(defNode);
    if (lhs?.type === 'dot_index_expression') {
      tablePath = dottedTablePath(lhs.childForFieldName('table'));
    }
  }
  if (!tablePath) return null;

  // Check enclosing factory local table first (`function self:Tick()` inside `function M.New()`).
  const directFac = analysis.factoryOwnerByDetachedMethodNodeId.get(defNode.id);
  if (directFac) {
    return { qualifiedName: directFac.qualifiedName, isLocal: true };
  }
  const enclosingFn = findEnclosingCallable(defNode);
  if (enclosingFn) {
    const fac = analysis.factoryOwnerByCallableAndVar.get(enclosingFn.id)?.get(tablePath);
    if (fac) {
      return { qualifiedName: fac.qualifiedName, isLocal: true };
    }
  }

  // Check module-level owner in this file.
  const sameFileOwner = analysis.ownerByQualifiedName.get(tablePath);
  if (sameFileOwner) {
    return { qualifiedName: sameFileOwner.qualifiedName, isLocal: sameFileOwner.isLocal };
  }

  // Could be a cross-file global table method (`GlobalTbl.extra = function() end`).
  return { qualifiedName: tablePath, isLocal: false };
}

/** True when `lhsId` in a `variable_declaration` initializes a synthesized `LuaTableOwner` Class. */
export function isSynthesizedClassTable(lhsId: SyntaxNode): boolean {
  const analysis = analyzeLuaFileOwners(lhsId.tree.rootNode);
  return analysis.ownerNameNodeIds.has(lhsId.id);
}

/** Resolve the owning `LuaTableOwner` for a `function_declaration` / `function_definition` method node. */
export function resolveLuaMethodOwner(fnNode: SyntaxNode): LuaTableOwner | null {
  const analysis = analyzeLuaFileOwners(fnNode.tree.rootNode);
  const tableCtor = enclosingTableConstructor(fnNode);
  if (tableCtor) {
    return analysis.ownerByTableCtor.get(tableCtor.id) ?? null;
  }
  let tablePath: string | null = null;
  if (fnNode.type === 'function_declaration') {
    const nameNode = fnNode.childForFieldName('name');
    if (nameNode?.type === 'dot_index_expression' || nameNode?.type === 'method_index_expression') {
      tablePath = dottedTablePath(nameNode.childForFieldName('table'));
    }
  } else if (fnNode.type === 'function_definition') {
    const lhs = matchPositionalAssignmentLhs(fnNode);
    if (lhs?.type === 'dot_index_expression') {
      tablePath = dottedTablePath(lhs.childForFieldName('table'));
    }
  }
  if (!tablePath) return null;
  const directFac = analysis.factoryOwnerByDetachedMethodNodeId.get(fnNode.id);
  if (directFac) return directFac;
  const enclosingFn = findEnclosingCallable(fnNode);
  if (enclosingFn) {
    const fac = analysis.factoryOwnerByCallableAndVar.get(enclosingFn.id)?.get(tablePath);
    if (fac) return fac;
  }
  return analysis.ownerByQualifiedName.get(tablePath) ?? null;
}

/** Suppress unused-import warning when `leafFieldOrMethodName` is referenced by callers. */
export { leafFieldOrMethodName };
