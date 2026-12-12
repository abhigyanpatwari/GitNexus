/**
 * Sound semantic rename provider for Lua (Workstream E).
 *
 * Bridges Lua AST occurrences, comment-anchored LuaLS annotations, nested/factory
 * `@<row>:<col>` graph identities, module return tables, namespace/alias requires,
 * and dynamic/reflective safety refusals.
 */

import type Parser from 'tree-sitter';
import {
  createOffsetLookup,
  type GraphNode,
  type Range,
  type ReferenceSite,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type {
  RenameIssue,
  RenameOccurrence,
  RenameProvider,
  RenameReplacement,
  RenameSemanticContext,
  RenameSource,
} from '../../rename-provider.js';
import {
  buildGraphNodeLookup,
  qualifiedKey,
} from '../../scope-resolution/graph-bridge/node-lookup.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import { encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { graphRenameFamily, type RenameFamilyPolicy } from '../rename-family.js';
import {
  containsRange,
  createTreeSitterRenameSource,
  innermostRenameScope,
  nodeRange,
  rangeKey,
  walkNamedNodes,
} from '../rename-tree-sitter.js';
import {
  assignmentLists,
  decodeLuaStringLiteral,
  expressionListValues,
  extractLuaMixedChain,
  extractLuaStaticDirectImport,
  extractLuaStaticPcallRequire,
  getLuaCallArguments,
  isLuaStaticImportCall,
  luaNodeRange,
  matchPositionalAssignmentRhs,
  rangePosKey,
} from './ast-utils.js';
import { LUA_LUALS_PRIMITIVE_TYPES } from './luals.js';
import type { LuaFileSideChannel } from './side-channel.js';
import { analyzeLuaFileOwners } from './table-owners.js';

const LUA_KEYWORDS: ReadonlySet<string> = new Set([
  'and',
  'break',
  'do',
  'else',
  'elseif',
  'end',
  'false',
  'for',
  'function',
  'goto',
  'if',
  'in',
  'local',
  'nil',
  'not',
  'or',
  'repeat',
  'return',
  'then',
  'true',
  'until',
  'while',
]);

const LUA_METAMETHODS: ReadonlySet<string> = new Set([
  '__index',
  '__newindex',
  '__call',
  '__tostring',
  '__gc',
  '__add',
  '__sub',
  '__mul',
  '__div',
  '__idiv',
  '__mod',
  '__pow',
  '__unm',
  '__band',
  '__bor',
  '__bxor',
  '__bnot',
  '__shl',
  '__shr',
  '__concat',
  '__len',
  '__eq',
  '__lt',
  '__le',
  '__pairs',
  '__ipairs',
  '__metatable',
  '__mode',
  '__close',
  '__name',
]);

const DYNAMIC_ENV_OR_EVAL_CALLS: ReadonlySet<string> = new Set([
  'setfenv',
  'getfenv',
  'load',
  'loadstring',
]);

const LUA_RENAME_FAMILY_POLICY: RenameFamilyPolicy = {
  matches: (left, right) =>
    Boolean(left.ownerId && right.ownerId) &&
    simpleQualifiedName(left) === simpleQualifiedName(right),
};

function unsupported(message: string, code = 'unsupported_occurrence'): RenameIssue {
  return { code, message, status: 'unsupported' };
}

function rootOf(node: Parser.SyntaxNode): Parser.SyntaxNode {
  let cur = node;
  while (cur.parent) cur = cur.parent;
  return cur;
}

function isLocalVariableDeclLhs(node: Parser.SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent || parent.type !== 'variable_list') return false;
  const gp = parent.parent;
  if (!gp) return false;
  if (gp.type === 'variable_declaration') return true;
  return gp.type === 'assignment_statement' && gp.parent?.type === 'variable_declaration';
}

function isNonLocalAssignmentLhs(node: Parser.SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent || parent.type !== 'variable_list') return false;
  const gp = parent.parent;
  return gp?.type === 'assignment_statement' && gp.parent?.type !== 'variable_declaration';
}

function isGlobalImportAssignmentTarget(node: Parser.SyntaxNode): boolean {
  if (!isNonLocalAssignmentLhs(node)) return false;
  const matched = matchPositionalAssignmentRhs(node);
  if (!matched) return false;
  if (matched.rhs && extractLuaStaticDirectImport(matched.rhs)?.fnName === 'require') {
    return true;
  }
  if (matched.lhsIndex === 1) {
    const { exprList } = assignmentLists(matched.assignNode);
    const rhs0 = expressionListValues(exprList)[0];
    if (rhs0 && extractLuaStaticPcallRequire(rhs0) !== null) return true;
  }
  return false;
}

function luaRenameRole(node: Parser.SyntaxNode): RenameOccurrence['role'] {
  const parent = node.parent;
  if (!parent) return 'name';

  if (
    parent.type === 'label_statement' ||
    parent.type === 'goto_statement' ||
    parent.type === 'attribute'
  ) {
    return 'unrelated';
  }

  // Table field key: unowned table literal keys (`{ foo = 1 }`, `return { New = New }`) are `'unrelated'`.
  if (parent.type === 'field' && parent.childForFieldName('name')?.id === node.id) {
    const tableCtor = parent.parent;
    if (tableCtor?.type === 'table_constructor') {
      const analysis = analyzeLuaFileOwners(rootOf(node));
      if (!analysis.ownerByTableCtor.has(tableCtor.id)) {
        return 'unrelated';
      }
    }
    return 'name';
  }

  // Function parameters and `for` loop binders.
  if (parent.type === 'parameters') return 'binding';
  if (parent.type === 'for_numeric_clause' && parent.childForFieldName('name')?.id === node.id) {
    return 'binding';
  }
  if (parent.type === 'variable_list' && parent.parent?.type === 'for_generic_clause') {
    return 'binding';
  }

  // Member require `.f` in `local f = require("mod").f` / `g = require("mod").f`.
  if (parent.type === 'dot_index_expression' && parent.childForFieldName('field')?.id === node.id) {
    const table = parent.childForFieldName('table');
    if (
      table &&
      extractLuaStaticDirectImport(table)?.fnName === 'require' &&
      parent.parent?.type === 'expression_list' &&
      parent.parent.parent?.type === 'assignment_statement'
    ) {
      return 'imported';
    }
  }

  // Member require LHS `f` / `g` in `local f = require("mod").f` / `g = require("mod").f`.
  if (parent.type === 'variable_list') {
    const matched = matchPositionalAssignmentRhs(node);
    if (matched?.rhs?.type === 'dot_index_expression') {
      const table = matched.rhs.childForFieldName('table');
      if (table && extractLuaStaticDirectImport(table)?.fnName === 'require') {
        return 'alias';
      }
    }
  }

  return 'name';
}

function luaRenameReference(
  node: Parser.SyntaxNode,
  source: RenameSource,
): ReferenceSite | undefined {
  const parent = node.parent;
  if (!parent) return undefined;

  // Never emit a reference for table literal keys (`field.name`).
  if (parent.type === 'field' && parent.childForFieldName('name')?.id === node.id) {
    return undefined;
  }

  // Never emit a reference for a function declaration's own name.
  if (parent.type === 'function_declaration' && parent.childForFieldName('name')?.id === node.id) {
    return undefined;
  }

  // Never emit a reference for static `require`/`dofile`/`loadfile` callee identifiers.
  if (
    parent.type === 'function_call' &&
    parent.childForFieldName('name')?.id === node.id &&
    isLuaStaticImportCall(parent)
  ) {
    return undefined;
  }

  const scope = innermostRenameScope(source.parsed, node);
  if (!scope) return undefined;
  const range = nodeRange(node);

  // Member access: `M.X`, `self.x`, `A.B`, `mod.A.B` (read or non-declaring assignment write).
  if (parent.type === 'dot_index_expression' && parent.childForFieldName('field')?.id === node.id) {
    if (
      parent.parent?.type === 'function_declaration' &&
      parent.parent.childForFieldName('name')?.id === parent.id
    ) {
      return undefined;
    }
    const receiver = parent.childForFieldName('table');
    if (!receiver) return undefined;
    const mixed = extractLuaMixedChain(receiver);
    const receiverChain = mixed ? encodeReceiverChain(mixed.base, mixed.steps) : undefined;
    const kind = isNonLocalAssignmentLhs(parent) ? ('write' as const) : ('read' as const);
    return {
      name: node.text,
      nameRange: range,
      atRange: nodeRange(parent),
      inScope: scope,
      kind,
      explicitReceiver: { name: receiver.text },
      ...(receiverChain ? { receiverChain } : {}),
    };
  }

  // Method index expression (`obj:m`) fallback if not already captured as a call.
  if (
    parent.type === 'method_index_expression' &&
    parent.childForFieldName('method')?.id === node.id
  ) {
    if (
      parent.parent?.type === 'function_declaration' &&
      parent.parent.childForFieldName('name')?.id === parent.id
    ) {
      return undefined;
    }
    const receiver = parent.childForFieldName('table');
    if (!receiver) return undefined;
    const mixed = extractLuaMixedChain(receiver);
    const receiverChain = mixed ? encodeReceiverChain(mixed.base, mixed.steps) : undefined;
    return {
      name: node.text,
      nameRange: range,
      atRange: nodeRange(parent),
      inScope: scope,
      kind: 'read' as const,
      explicitReceiver: { name: receiver.text },
      ...(receiverChain ? { receiverChain } : {}),
    };
  }

  // Local variable declarations (`local x = ...`, `local m = require(...)`) are bindings, not references.
  if (isLocalVariableDeclLhs(node)) return undefined;

  // Global namespace require (`m = require("mod")`) is an import binding, not a write reference.
  if (isGlobalImportAssignmentTarget(node)) return undefined;

  // Non-declaring bare assignment LHS (`x = 2`).
  if (isNonLocalAssignmentLhs(node)) {
    return {
      name: node.text,
      nameRange: range,
      atRange: range,
      inScope: scope,
      kind: 'write' as const,
    };
  }

  // Bare read (`return x`, `M.f` receiver `M`, argument, expression).
  return {
    name: node.text,
    nameRange: range,
    atRange: range,
    inScope: scope,
    kind: 'read' as const,
  };
}

const baseTreeSitterParseSource = createTreeSitterRenameSource({
  isName: (node) => node.type === 'identifier',
  skip: (node) =>
    node.type === 'comment' || node.type === 'string' || node.type === 'hash_bang_line',
  role: luaRenameRole,
  reference: luaRenameReference,
});

function findEnclosingComment(
  range: Range,
  comments: readonly Parser.SyntaxNode[],
): Parser.SyntaxNode | undefined {
  for (const comment of comments) {
    if (containsRange(nodeRange(comment), range)) return comment;
  }
  return undefined;
}

/**
 * Append UTF-16 `RenameOccurrence`s ONLY for pure comment-only `localDefs`
 * (comment-only `---@class` / `---@field` whose `def.nameRange` lies inside a
 * `comment`) and comment-anchored `referenceSites` (`---@class C : B`,
 * `@reference.type` not in `LUA_LUALS_PRIMITIVE_TYPES`).
 */
function appendLuaLsCommentOccurrences(base: RenameSource): RenameSource {
  if (!base.tree) return base;
  const comments: Parser.SyntaxNode[] = [];
  for (const node of walkNamedNodes(base.tree.rootNode)) {
    if (node.type === 'comment') comments.push(node);
  }
  if (comments.length === 0) return base;

  const existingRanges = new Set(base.occurrences.map((o) => rangeKey(o.range)));
  const offsetOf = createOffsetLookup();
  const extra: RenameOccurrence[] = [];

  for (const def of base.parsed.localDefs) {
    if (!def.nameRange) continue;
    const key = rangeKey(def.nameRange);
    if (existingRanges.has(key)) continue;
    const comment = findEnclosingComment(def.nameRange, comments);
    if (!comment) continue;
    const start = offsetOf(base, def.nameRange.startLine, def.nameRange.startCol);
    const end = offsetOf(base, def.nameRange.endLine, def.nameRange.endCol);
    if (start < 0 || end <= start || end > base.content.length) continue;
    const name = simpleQualifiedName(def) ?? base.content.slice(start, end);
    existingRanges.add(key);
    extra.push({
      name,
      range: def.nameRange,
      spans: [{ start, length: end - start }],
      node: comment,
      role: 'name',
      definitionId: def.nodeId,
    });
  }

  for (const site of base.parsed.referenceSites) {
    if (!site.nameRange) continue;
    if (LUA_LUALS_PRIMITIVE_TYPES.has(site.name)) continue;
    const key = rangeKey(site.nameRange);
    if (existingRanges.has(key)) continue;
    const comment = findEnclosingComment(site.nameRange, comments);
    if (!comment) continue;
    const start = offsetOf(base, site.nameRange.startLine, site.nameRange.startCol);
    const end = offsetOf(base, site.nameRange.endLine, site.nameRange.endCol);
    if (start < 0 || end <= start || end > base.content.length) continue;
    existingRanges.add(key);
    extra.push({
      name: site.name,
      range: site.nameRange,
      spans: [{ start, length: end - start }],
      node: comment,
      role: 'name',
      referenceSite: site,
    });
  }

  if (extra.length === 0) return base;
  return {
    ...base,
    occurrences: [...base.occurrences, ...extra],
  };
}

function isLuaLsCommentOccurrence(occurrence: RenameOccurrence): boolean {
  return occurrence.node?.type === 'comment';
}

function matchesLuaGraphIdentity({
  definition,
  node,
  graph,
}: {
  readonly definition: SymbolDefinition;
  readonly node: GraphNode;
  readonly graph: KnowledgeGraph;
}): boolean {
  if (definition.type !== node.label) return false;
  const qn = definition.qualifiedName;
  if (!qn) return definition.nodeId === node.id;

  const lookup = buildGraphNodeLookup(graph);
  if (lookup.get(qualifiedKey(definition.filePath, node.label, qn)) === node.id) {
    return true;
  }

  if (node.id === `${node.label}:${definition.filePath}:${qn}`) {
    return true;
  }

  // Nested local / factory member `@<row>:<col>` parity (0-based row and col).
  const declRange = definition.declarationRange;
  if (declRange) {
    const row = declRange.startLine - 1;
    const col = declRange.startCol;
    if (node.id.endsWith(`@${row}:${col}`)) {
      return (
        node.properties.startLine === row &&
        (node.properties.endLine === undefined || node.properties.endLine === declRange.endLine - 1)
      );
    }
  }

  return false;
}

function checkPairedOrMergedLuaLsAnnotations(
  context: RenameSemanticContext,
  family: readonly SymbolDefinition[],
): RenameIssue | undefined {
  for (const def of family) {
    const source = context.files.get(def.filePath);
    if (!source?.tree) continue;
    const analysis = analyzeLuaFileOwners(source.tree.rootNode);
    const defDeclKey = def.declarationRange ? rangeKey(def.declarationRange) : undefined;
    const defNameKey = def.nameRange ? rangeKey(def.nameRange) : undefined;
    const simple = simpleQualifiedName(def) ?? '';

    if (def.type === 'Class') {
      const owner =
        (def.qualifiedName ? analysis.ownerByQualifiedName.get(def.qualifiedName) : undefined) ??
        analysis.owners.find(
          (o) => defDeclKey !== undefined && rangeKey(luaNodeRange(o.declNode)) === defDeclKey,
        );
      if (owner?.hasPairedLuaLsClass) {
        return unsupported(
          `Cannot safely rename class '${simple}' because it carries a paired ---@class LuaLS comment annotation in ${def.filePath}.`,
        );
      }
    }

    if (def.type === 'Property') {
      for (const owner of analysis.owners) {
        for (const prop of owner.detachedProps) {
          if (
            prop.hasMergedLuaLsField &&
            defNameKey !== undefined &&
            rangeKey(prop.nameRange) === defNameKey
          ) {
            return unsupported(
              `Cannot safely rename property '${simple}' because it carries a merged ---@field LuaLS comment annotation in ${def.filePath}.`,
            );
          }
        }
        if (
          owner.inlineLuaLsFields.has(simple) &&
          owner.tableCtorNode &&
          def.declarationRange &&
          containsRange(luaNodeRange(owner.tableCtorNode), def.declarationRange)
        ) {
          return unsupported(
            `Cannot safely rename property '${simple}' because it carries a merged ---@field LuaLS comment annotation in ${def.filePath}.`,
          );
        }
      }
    }
  }
  return undefined;
}

function checkLiteralModuleReturnExports(
  context: RenameSemanticContext,
  family: readonly SymbolDefinition[],
): RenameIssue | undefined {
  const familyIds = new Set(family.map((d) => d.nodeId));
  for (const def of family) {
    const source = context.files.get(def.filePath);
    const sc = source?.parsed.captureSideChannel as LuaFileSideChannel | undefined;
    if (sc?.kind !== 'lua' || sc.moduleReturn.kind !== 'literal') continue;

    const defNamePos = def.nameRange ? rangePosKey(def.nameRange) : undefined;
    const simple = simpleQualifiedName(def);
    let exportedViaLiteral = false;
    for (const entry of sc.moduleReturn.entries) {
      if (defNamePos && entry.targetPos === defNamePos) {
        exportedViaLiteral = true;
        break;
      }
      // Also check if the literal return entry's value identifier resolves to `def`.
      if (source) {
        for (const site of source.parsed.referenceSites) {
          if (site.nameRange && rangePosKey(site.nameRange) === entry.targetPos) {
            const binding = context.referenceBindings.get(site);
            if (binding?.targetDefIds.some((id) => familyIds.has(id))) {
              exportedViaLiteral = true;
              break;
            }
          }
        }
      }
      if (exportedViaLiteral) break;
    }

    if (!exportedViaLiteral && source?.tree) {
      // Fallback: inspect `return { key = expr }` AST directly in case `targetPos` points to the identifier in `return`.
      const analysis = analyzeLuaFileOwners(source.tree.rootNode);
      const retNode = analysis.moduleReturnNode;
      if (retNode) {
        const retExpr = retNode.namedChildren.find((c) => c.type === 'expression_list')
          ?.namedChildren[0];
        if (retExpr?.type === 'table_constructor') {
          for (const field of retExpr.namedChildren) {
            if (field.type !== 'field') continue;
            const val = field.childForFieldName('value');
            if (val?.type === 'identifier' && val.text === simple) {
              const valKey = rangeKey(nodeRange(val));
              const occ = source.occurrences.find((o) => rangeKey(o.range) === valKey);
              const binding = occ?.referenceSite
                ? context.referenceBindings.get(occ.referenceSite)
                : undefined;
              if (binding?.targetDefIds.some((id) => familyIds.has(id))) {
                exportedViaLiteral = true;
                break;
              }
            }
          }
        }
      }
    }

    if (!exportedViaLiteral) continue;

    // Refuse whenever ANY other file imports or references target (via ImportEdge or referenceBindings).
    for (const scopeId of context.indexes.imports.scopes()) {
      const scope = context.indexes.scopeTree.getScope(scopeId);
      if (!scope || scope.filePath === def.filePath) continue;
      for (const edge of context.indexes.imports.statementsAt(scopeId) ?? []) {
        if (
          (edge.targetDefId !== undefined && familyIds.has(edge.targetDefId)) ||
          edge.targetFile === def.filePath
        ) {
          return unsupported(
            `Cannot safely rename '${simple ?? context.target.qualifiedName ?? ''}' exported via a literal return table when imported by ${scope.filePath}.`,
          );
        }
      }
    }

    for (const [site, binding] of context.referenceBindings) {
      const scope = context.indexes.scopeTree.getScope(site.inScope);
      if (!scope || scope.filePath === def.filePath) continue;
      if (binding.targetDefIds.some((id) => familyIds.has(id))) {
        return unsupported(
          `Cannot safely rename '${simple ?? context.target.qualifiedName ?? ''}' exported via a literal return table when referenced by ${scope.filePath}.`,
        );
      }
    }
  }
  return undefined;
}

function checkLuaRenameSafety(context: RenameSemanticContext): RenameIssue | undefined {
  const oldName = simpleQualifiedName(context.target) ?? '';
  const newName = context.newName;
  const names = new Set([oldName, newName]);

  // 1. Metamethods have implicit runtime dispatch.
  if (LUA_METAMETHODS.has(oldName) || LUA_METAMETHODS.has(newName)) {
    return unsupported(
      'Lua metamethod names have implicit runtime dispatch and cannot be renamed safely.',
      'unsupported_symbol_family',
    );
  }

  // Compute target family for paired/merged LuaLS & literal return checks.
  const familyResult = graphRenameFamily(context, LUA_RENAME_FAMILY_POLICY);
  const family = Array.isArray(familyResult) ? familyResult : [context.target];

  // 2. Paired `---@class` / merged `---@field` comment annotations on any def in target's family.
  const lualsIssue = checkPairedOrMergedLuaLsAnnotations(context, family);
  if (lualsIssue) return lualsIssue;

  // 3. `return { key = target }` exports imported or referenced by another file.
  const literalExportIssue = checkLiteralModuleReturnExports(context, family);
  if (literalExportIssue) return literalExportIssue;

  // 4. Dynamic/reflective constructs (`_G`, `_ENV`, `rawget`, `rawset`, `t["x"]`, `load`, `setfenv`)
  //    and unowned table key collisions when renaming a `Property`.
  const isPropertyRename = context.target.type === 'Property';

  for (const source of context.files.values()) {
    if (!source.tree) continue;
    const analysis = isPropertyRename ? analyzeLuaFileOwners(source.tree.rootNode) : undefined;

    for (const node of walkNamedNodes(source.tree.rootNode)) {
      // `setfenv`, `getfenv`, `load`, `loadstring`
      if (node.type === 'function_call') {
        const callee = node.childForFieldName('name');
        if (callee?.type === 'identifier') {
          if (DYNAMIC_ENV_OR_EVAL_CALLS.has(callee.text)) {
            return unsupported(
              `Dynamic environment or code-loading call '${callee.text}' prevents proving rename safety in ${source.path}:${node.startPosition.row + 1}.`,
            );
          }
          if (callee.text === 'rawget' || callee.text === 'rawset') {
            const args = getLuaCallArguments(node);
            const keyArg = args[1];
            if (!keyArg || keyArg.type !== 'string') {
              return unsupported(
                `Dynamic '${callee.text}' key cannot be proven disjoint from the rename in ${source.path}:${node.startPosition.row + 1}.`,
              );
            }
            const decoded = decodeLuaStringLiteral(keyArg);
            if (decoded === null || names.has(decoded)) {
              return unsupported(
                `'${callee.text}' accesses the selected or destination name in ${source.path}:${node.startPosition.row + 1}.`,
              );
            }
          }
        }
      }

      // Rebinding `_ENV` (`local _ENV = ...` or `_ENV = ...`)
      if (
        node.type === 'identifier' &&
        node.text === '_ENV' &&
        (isLocalVariableDeclLhs(node) || isNonLocalAssignmentLhs(node))
      ) {
        return unsupported(
          `Rebinding '_ENV' prevents proving lexical bindings in ${source.path}:${node.startPosition.row + 1}.`,
        );
      }

      // `_G.name` / `_ENV.name`
      if (node.type === 'dot_index_expression') {
        const table = node.childForFieldName('table');
        const field = node.childForFieldName('field');
        if (
          table?.type === 'identifier' &&
          (table.text === '_G' || table.text === '_ENV') &&
          field &&
          names.has(field.text)
        ) {
          return unsupported(
            `Global environment access '${table.text}.${field.text}' prevents proving rename safety in ${source.path}:${node.startPosition.row + 1}.`,
          );
        }
      }

      // Bracket indexing: `_G["\x66oo"]`, `_G[[[foo]]]`, `_G[k]`, `t["x"]`
      if (node.type === 'bracket_index_expression') {
        const table = node.childForFieldName('table');
        const keyNode = node.childForFieldName('field');
        const isGlobalEnv =
          table?.type === 'identifier' && (table.text === '_G' || table.text === '_ENV');
        if (keyNode?.type === 'string') {
          const decoded = decodeLuaStringLiteral(keyNode);
          if (decoded !== null && names.has(decoded)) {
            return unsupported(
              `Bracket string indexing matches the selected or destination name in ${source.path}:${node.startPosition.row + 1}.`,
            );
          }
        } else if (isGlobalEnv) {
          return unsupported(
            `Dynamic '${table.text}[...]' indexing prevents proving rename safety in ${source.path}:${node.startPosition.row + 1}.`,
          );
        }
      }

      // Property rename colliding with an unowned table literal key `{ x = 1 }`.
      if (isPropertyRename && analysis && node.type === 'field') {
        const tableCtor = node.parent;
        if (
          tableCtor?.type === 'table_constructor' &&
          !analysis.ownerByTableCtor.has(tableCtor.id)
        ) {
          const key = node.childForFieldName('name');
          if (key?.type === 'identifier' && names.has(key.text)) {
            return unsupported(
              `Unowned table literal key '${key.text}' collides with property rename in ${source.path}:${node.startPosition.row + 1}.`,
            );
          }
        }
      }
    }
  }

  return undefined;
}

function resolvesViaNamespaceImport(site: ReferenceSite, context: RenameSemanticContext): boolean {
  // Only bare calls/reads (`f()` / `f`) can invoke a namespace handle directly;
  // member accesses (`mod.f()`) have an `explicitReceiver` and MUST rename `.f`.
  if (site.explicitReceiver !== undefined) return false;
  const binding = context.referenceBindings.get(site);
  if (!binding || binding.targetDefIds.length === 0) return false;
  const targetIds = new Set(binding.targetDefIds);

  let scopeId: string | null = site.inScope;
  while (scopeId !== null) {
    for (const edge of context.indexes.imports.statementsAt(scopeId) ?? []) {
      if (
        edge.kind === 'namespace' &&
        edge.localName === site.name &&
        edge.targetDefId !== undefined &&
        targetIds.has(edge.targetDefId)
      ) {
        return true;
      }
    }
    scopeId = context.indexes.scopeTree.getScope(scopeId)?.parent ?? null;
  }
  return false;
}

function rewriteLuaOccurrence(
  context: RenameSemanticContext & {
    readonly source: RenameSource;
    readonly occurrence: RenameOccurrence;
    readonly newName: string;
  },
): readonly RenameReplacement[] | RenameIssue {
  const { source, occurrence, newName } = context;
  if (occurrence.spans.length !== 1) {
    return unsupported(
      `Lua rename expects a single source span in ${source.path}:${occurrence.range.startLine}.`,
    );
  }
  const span = occurrence.spans[0]!;
  return [
    {
      start: span.start,
      length: span.length,
      oldText: source.content.slice(span.start, span.start + span.length),
      newText: newName,
    },
  ];
}

function validateLuaRewrite(
  context: RenameSemanticContext & {
    readonly source: RenameSource;
    readonly updated: RenameSource;
    readonly edits: readonly RenameReplacement[];
  },
): RenameIssue | undefined {
  if (!context.updated.tree || context.updated.tree.rootNode.hasError) {
    return {
      code: 'parse_error',
      message: `Rewritten Lua source failed to parse cleanly in ${context.source.path}.`,
    };
  }
  // Verify every applied replacement parses back as a single identifier token at its relocated offset.
  let delta = 0;
  for (const edit of context.edits) {
    const newStart = edit.start + delta;
    const newEnd = newStart + edit.newText.length;
    delta += edit.newText.length - edit.length;
    const matched = context.updated.occurrences.some(
      (occ) =>
        occ.spans.length === 1 &&
        occ.spans[0]!.start === newStart &&
        occ.spans[0]!.start + occ.spans[0]!.length === newEnd &&
        occ.node?.type === 'identifier',
    );
    if (!matched) {
      return unsupported(
        `Rewritten identifier at offset ${newStart} changed syntactic category in ${context.source.path}.`,
      );
    }
  }
  return undefined;
}

export const luaRenameProvider: RenameProvider = {
  parseSource: async (input) => {
    const base = await baseTreeSitterParseSource(input);
    return appendLuaLsCommentOccurrences(base);
  },
  matchesGraphIdentity: ({ definition, node, graph }) =>
    matchesLuaGraphIdentity({ definition, node, graph }),
  validateName: (name) =>
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && name !== '_' && !LUA_KEYWORDS.has(name)
      ? undefined
      : { code: 'invalid_name', message: `Invalid Lua identifier: ${name}` },
  symbolFamily: (ctx) => graphRenameFamily(ctx, LUA_RENAME_FAMILY_POLICY),
  checkSafety: (ctx) => checkLuaRenameSafety(ctx),
  checkOccurrence: (ctx) =>
    ctx.selected && isLuaLsCommentOccurrence(ctx.occurrence)
      ? unsupported('Cannot rewrite comment-anchored LuaLS annotation.')
      : undefined,
  rewrite: (ctx) => {
    const site = ctx.occurrence.referenceSite;
    if (site && resolvesViaNamespaceImport(site, ctx)) return [];
    return rewriteLuaOccurrence(ctx);
  },
  validateRewrite: (ctx) => validateLuaRewrite(ctx),
};
