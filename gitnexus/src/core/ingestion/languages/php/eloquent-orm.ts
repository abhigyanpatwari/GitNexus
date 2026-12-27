/**
 * Eloquent ORM evidence: extract + per-app resolve. Facade `DB::table` accepts
 * positional 0 or named `table` only (not table alias `as`). Convention applies
 * on the queried leaf class only. Inheritance walks are bounded and iterative.
 */

import type Parser from 'tree-sitter';
import type { ExtractedORMQuery, ExtractedOrmFileFacts } from '../../workers/parse-worker.js';
import { type SyntaxNode } from '../../utils/ast-helpers.js';
import { hasInvalidGraphNodeIdChar } from '../../../graph/node-identity.js';
import { foldPhpStringLiteral } from '../../route-extractors/laravel.js';
import { applicationRootResolver } from './application-root.js';
import {
  namespaceScopes,
  normalizePhpFqn,
  type NamespaceScope,
  resolvePhpClassRef,
  scopeAt,
} from './namespace-scopes.js';
import { isVariadicUnpackingArg, phpArgumentValue } from './call-argument.js';
import { laravelConventionTableName } from './eloquent-table-name.js';
import {
  composerRootsCacheKey,
  ormTargetKeyForTable as buildOrmTargetKey,
} from './eloquent-target-key.js';

export { ormTargetKeyForTable } from './eloquent-target-key.js';

export const ELOQUENT_MODEL_BASE = 'illuminate.database.eloquent.model';
export const ELOQUENT_AUTH_USER_BASE = 'illuminate.foundation.auth.user';
export const LARAVEL_DB_FACADE = 'illuminate.support.facades.db';
const DB_FACADE_FQNS = new Set([LARAVEL_DB_FACADE, 'db']);

const ELOQUENT_ROOTS = new Set([ELOQUENT_MODEL_BASE, ELOQUENT_AUTH_USER_BASE]);
const STATIC_CLASS_SCOPE_TYPES = new Set([
  'name',
  'qualified_name',
  'namespace_name',
  'relative_name',
]);
const STATIC_MODEL_QUERY_METHODS = new Set(['where', 'find', 'create']);
const INHERITANCE_WALK_LIMIT = 64;

export type OrmPropertyEvidence = ExtractedOrmFileFacts['classRecords'][number]['tableEvidence'];

export type OrmResolveContext = { allPaths?: readonly string[] };

type ClassRecord = ExtractedOrmFileFacts['classRecords'][number];

type TableState =
  | { kind: 'literal'; value: string }
  | { kind: 'default' }
  | { kind: 'unknown' }
  | { kind: 'blocked' };

type ModelResolve =
  | { ok: true; table: string }
  | { ok: false; reason: 'ambiguous' | 'not_eloquent' | 'blocked' };

let composerAppResolver: ((filePath: string) => string | null) | null = null;
let composerAppResolverKey = '';

const composerJsonPathToAppRoot = (composerJsonPath: string): string =>
  composerJsonPath === 'composer.json' ? '' : composerJsonPath.replace(/\/composer\.json$/, '');

export function composerApplicationKey(
  filePath: string,
  composerJsonPaths: readonly string[],
): string {
  const roots = new Set(composerJsonPaths.map(composerJsonPathToAppRoot));
  if (roots.size === 0) return '.';
  const rootsKey = composerRootsCacheKey([...roots]);
  if (composerAppResolver === null || composerAppResolverKey !== rootsKey) {
    composerAppResolverKey = rootsKey;
    composerAppResolver = applicationRootResolver((dir) => roots.has(dir));
  }
  const root = composerAppResolver(filePath);
  if (root === null) return '.';
  return root === '' ? '.' : root;
}

const classBodyMembers = (classNode: SyntaxNode): SyntaxNode[] => {
  const body = classNode.childForFieldName('body');
  if (body?.type === 'declaration_list') return body.namedChildren;
  return classNode.namedChildren;
};

const classBaseNameNode = (classNode: SyntaxNode): SyntaxNode | null => {
  for (const child of classNode.namedChildren) {
    if (child.type !== 'base_clause') continue;
    return (
      child.childForFieldName('name') ??
      child.namedChildren.find(
        (c) => c.type === 'name' || c.type === 'qualified_name' || c.type === 'relative_name',
      ) ??
      null
    );
  }
  return null;
};

const OVERRIDE_CANON: Record<string, string> = {
  gettable: 'getTable',
  getconnectionname: 'getConnectionName',
  where: 'where',
  find: 'find',
  create: 'create',
  table: 'table',
};

const canonicalOverrideName = (method: string): string | null =>
  OVERRIDE_CANON[method.toLowerCase()] ?? null;

const TRAIT_REF_NODE_TYPES = new Set(['name', 'qualified_name', 'relative_name']);

const classMethodOverrides = (classNode: SyntaxNode): ReadonlySet<string> => {
  const names = new Set<string>();
  for (const child of classBodyMembers(classNode)) {
    if (child.type === 'method_declaration') {
      const raw = child.childForFieldName('name')?.text;
      if (!raw) continue;
      const canon = canonicalOverrideName(raw);
      if (canon) names.add(canon);
      continue;
    }
    if (child.type !== 'use_declaration') continue;
    for (const list of child.namedChildren) {
      if (list.type !== 'use_list') continue;
      for (const clause of list.namedChildren) {
        if (clause.type !== 'use_as_clause') continue;
        const nameNodes = clause.namedChildren.filter((c) => c.type === 'name');
        if (nameNodes.length < 2) continue;
        const alias = nameNodes[nameNodes.length - 1]?.text;
        if (!alias) continue;
        const canon = canonicalOverrideName(alias);
        if (canon) names.add(canon);
      }
    }
  }
  return names;
};

const classUseTraitFqns = (classNode: SyntaxNode, scope: NamespaceScope): string[] => {
  const traits = new Set<string>();
  for (const child of classBodyMembers(classNode)) {
    if (child.type !== 'use_declaration') continue;
    for (const member of child.namedChildren) {
      if (!TRAIT_REF_NODE_TYPES.has(member.type)) continue;
      const fqn = resolvePhpClassRef(member, scope);
      if (fqn) traits.add(fqn);
    }
  }
  return [...traits];
};

const staticInitializerEvidence = (
  init: SyntaxNode | null | undefined,
  hasType = false,
  allowEmpty = false,
): { evidence: OrmPropertyEvidence; literal: string | null } => {
  if (!init) return { evidence: hasType ? 'unknown' : 'null_literal', literal: null };
  if (init.type === 'null' || init.text === 'null')
    return { evidence: 'null_literal', literal: null };
  const folded = foldPhpStringLiteral(init);
  if (folded !== null) {
    if ((!allowEmpty && folded === '') || hasInvalidGraphNodeIdChar(folded))
      return { evidence: 'invalid', literal: null };
    return { evidence: 'literal', literal: folded };
  }
  if (init.type === 'string' || init.type === 'encapsed_string')
    return { evidence: 'invalid', literal: null };
  if (init.type === 'binary_expression') return { evidence: 'invalid', literal: null };
  return { evidence: 'unknown', literal: null };
};

const staticPropertyValue = (
  classNode: SyntaxNode,
  propertyBaseName: string,
  allowEmpty = false,
): { evidence: OrmPropertyEvidence; literal: string | null } => {
  for (const child of classBodyMembers(classNode)) {
    if (child.type !== 'property_declaration') continue;
    const isStatic = child.namedChildren.some((c) => c.type === 'static_modifier');
    const hasType = child.childForFieldName('type') !== null;
    for (const element of child.namedChildren) {
      if (element.type !== 'property_element') continue;
      const varNode = element.namedChildren.find((c) => c.type === 'variable_name');
      const nameNode = varNode?.namedChildren.find((c) => c.type === 'name');
      if (nameNode?.text !== propertyBaseName) continue;
      if (isStatic) return { evidence: 'invalid', literal: null };
      return staticInitializerEvidence(
        element.childForFieldName('default_value'),
        hasType,
        allowEmpty,
      );
    }
  }
  return { evidence: 'absent', literal: null };
};

const declaredClassFqn = (shortName: string, scope: NamespaceScope): string =>
  normalizePhpFqn(scope.name ? `${scope.name}\\${shortName}` : shortName);

const resolveStaticClassScope = (scopeNode: SyntaxNode, scope: NamespaceScope): string | null => {
  if (!STATIC_CLASS_SCOPE_TYPES.has(scopeNode.type)) return null;
  return resolvePhpClassRef(scopeNode, scope);
};

const stripInlineTableAlias = (raw: string): string | null => {
  const parts = raw.split(/\s+as\s+/i);
  if (parts.length === 1) return raw;
  if (parts.length !== 2) return null;
  const table = parts[0].trim();
  const alias = parts[1].trim();
  return table === '' || alias === '' ? null : table;
};

export const dbFacadeTableLiteral = (call: SyntaxNode): string | null => {
  const args = call.childForFieldName('arguments');
  if (!args) return null;
  let positional0: SyntaxNode | undefined;
  let namedTable: SyntaxNode | undefined;
  for (const arg of args.namedChildren) {
    if (arg.type !== 'argument') continue;
    if (isVariadicUnpackingArg(arg)) break;
    const label = arg.childForFieldName('name')?.text;
    const value = phpArgumentValue(arg);
    if (label === 'connection') return null;
    if (label === 'table') {
      namedTable = value;
      continue;
    }
    if (label === 'as') continue;
    if (label !== undefined) continue;
    if (positional0 === undefined) positional0 = value;
  }
  const expr = namedTable ?? positional0;
  if (expr === undefined) return null;
  const lit = foldPhpStringLiteral(expr);
  if (lit === null) return null;
  const table = stripInlineTableAlias(lit);
  return table === null || table === '' || hasInvalidGraphNodeIdChar(table) ? null : table;
};

class PerAppModelResolver {
  private readonly byFqn = new Map<string, ClassRecord>();
  readonly ambiguous = new Set<string>();
  private readonly eloquent = new Set<string>();
  private readonly tableState = new Map<string, TableState>();
  private readonly nonDefaultConn = new Map<string, boolean>();
  private readonly tableOut = new Map<string, ModelResolve>();

  constructor(records: Iterable<ClassRecord>) {
    for (const rec of records) this.register(rec);
    for (const fqn of this.ambiguous) this.byFqn.delete(fqn);
    this.seedEloquent();
  }

  private register(rec: ClassRecord): void {
    const fqn = rec.qualifiedClassName;
    if (this.ambiguous.has(fqn)) return;
    const existing = this.byFqn.get(fqn);
    if (!existing) {
      this.byFqn.set(fqn, rec);
      return;
    }
    this.byFqn.delete(fqn);
    this.ambiguous.add(fqn);
  }

  private seedEloquent(): void {
    const parents = new Map<string, string | null>();
    for (const rec of this.byFqn.values()) {
      if (rec.isTrait) continue;
      parents.set(rec.qualifiedClassName, rec.extendsFqn);
    }
    const closed = new Set<string>([...ELOQUENT_ROOTS]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [fqn, parent] of parents) {
        if (!parent || !closed.has(parent)) continue;
        if (!closed.has(fqn)) {
          closed.add(fqn);
          changed = true;
        }
      }
    }
    for (const root of ELOQUENT_ROOTS) closed.delete(root);
    for (const fqn of closed) if (!this.ambiguous.has(fqn)) this.eloquent.add(fqn);
  }

  private collectTransitiveTraits(seedFqns: readonly string[] | undefined): {
    blocked: boolean;
    traits: ClassRecord[];
  } {
    if (!seedFqns || seedFqns.length === 0) return { blocked: false, traits: [] };
    const visited = new Set<string>();
    const queue: Array<{ fqn: string; depth: number }> = seedFqns.map((fqn) => ({ fqn, depth: 0 }));
    const traits: ClassRecord[] = [];
    while (queue.length > 0) {
      const { fqn, depth } = queue.shift()!;
      if (visited.has(fqn)) continue;
      visited.add(fqn);
      if (depth >= INHERITANCE_WALK_LIMIT) return { blocked: true, traits: [] };
      if (this.ambiguous.has(fqn)) return { blocked: true, traits: [] };
      const rec = this.byFqn.get(fqn);
      if (!rec) continue;
      traits.push(rec);
      for (const nested of rec.useTraitFqns ?? []) {
        if (!visited.has(nested)) queue.push({ fqn: nested, depth: depth + 1 });
      }
    }
    return { blocked: false, traits };
  }

  private traitTableState(seedFqns: readonly string[] | undefined): TableState | null {
    const { blocked, traits } = this.collectTransitiveTraits(seedFqns);
    if (blocked) return { kind: 'blocked' };
    let resolved: TableState | null = null;
    for (const trec of traits) {
      let candidate: TableState | null = null;
      switch (trec.tableEvidence) {
        case 'absent':
          break;
        case 'literal':
          candidate =
            trec.tableLiteral !== null
              ? { kind: 'literal', value: trec.tableLiteral }
              : { kind: 'blocked' };
          break;
        case 'null_literal':
          candidate = { kind: 'default' };
          break;
        case 'unknown':
        case 'invalid':
          return { kind: 'unknown' };
        default:
          return { kind: 'blocked' };
      }
      if (!candidate) continue;
      if (candidate.kind === 'blocked') return candidate;
      if (!resolved) {
        resolved = candidate;
      } else if (
        resolved.kind !== candidate.kind ||
        (resolved.kind === 'literal' &&
          candidate.kind === 'literal' &&
          resolved.value !== candidate.value)
      ) {
        return { kind: 'blocked' };
      }
    }
    return resolved;
  }

  private traitConnectionState(
    seedFqns: readonly string[] | undefined,
  ): 'default' | 'blocked' | null {
    const { blocked, traits } = this.collectTransitiveTraits(seedFqns);
    if (blocked) return 'blocked';
    let resolved: 'default' | 'blocked' | null = null;
    for (const trec of traits) {
      let candidate: 'default' | 'blocked' | null = null;
      switch (trec.connectionEvidence) {
        case 'absent':
          break;
        case 'literal':
          candidate =
            trec.connectionLiteral !== null && trec.connectionLiteral !== ''
              ? 'blocked'
              : 'default';
          break;
        case 'null_literal':
          candidate = 'default';
          break;
        case 'invalid':
        case 'unknown':
          return 'blocked';
        default:
          return 'blocked';
      }
      if (!candidate) continue;
      if (candidate === 'blocked') return 'blocked';
      if (resolved && resolved !== candidate) return 'blocked';
      resolved = candidate;
    }
    return resolved;
  }

  private tableStateFor(fqn: string): TableState {
    const cached = this.tableState.get(fqn);
    if (cached) return cached;
    if (this.ambiguous.has(fqn)) {
      const blocked = { kind: 'blocked' } as const;
      this.tableState.set(fqn, blocked);
      return blocked;
    }
    const rec = this.byFqn.get(fqn);
    if (!rec) {
      const blocked = { kind: 'blocked' } as const;
      this.tableState.set(fqn, blocked);
      return blocked;
    }
    if (this.chainDeclaresOverride(fqn, 'getTable')) {
      const unknown = { kind: 'unknown' } as const;
      this.tableState.set(fqn, unknown);
      return unknown;
    }
    let state: TableState;
    switch (rec.tableEvidence) {
      case 'literal':
        state =
          rec.tableLiteral !== null
            ? { kind: 'literal', value: rec.tableLiteral }
            : { kind: 'blocked' };
        break;
      case 'null_literal':
        state = { kind: 'default' };
        break;
      case 'unknown':
      case 'invalid':
        state = { kind: 'unknown' };
        break;
      case 'absent': {
        const fromTraits = this.traitTableState(rec.useTraitFqns);
        state = fromTraits ?? this.inheritTableState(rec.extendsFqn);
        break;
      }
      default:
        state = { kind: 'blocked' };
    }
    this.tableState.set(fqn, state);
    return state;
  }

  private inheritTableState(parentFqn: string | null): TableState {
    if (!parentFqn) return { kind: 'default' };
    let depth = 0;
    let cur: string | null = parentFqn;
    while (cur && depth < INHERITANCE_WALK_LIMIT) {
      if (this.ambiguous.has(cur)) return { kind: 'blocked' };
      if (ELOQUENT_ROOTS.has(cur)) return { kind: 'default' };
      if (!this.byFqn.has(cur)) return { kind: 'default' };
      const prec = this.byFqn.get(cur)!;
      switch (prec.tableEvidence) {
        case 'literal':
          return prec.tableLiteral !== null
            ? { kind: 'literal', value: prec.tableLiteral }
            : { kind: 'blocked' };
        case 'null_literal':
          return { kind: 'default' };
        case 'unknown':
        case 'invalid':
          return { kind: 'blocked' };
        case 'absent': {
          const fromTraits = this.traitTableState(prec.useTraitFqns);
          if (fromTraits) return fromTraits;
          cur = prec.extendsFqn;
          depth++;
          continue;
        }
        default:
          return { kind: 'blocked' };
      }
    }
    return depth >= INHERITANCE_WALK_LIMIT ? { kind: 'blocked' } : { kind: 'default' };
  }

  private connectionBlocked(fqn: string): boolean {
    const hit = this.nonDefaultConn.get(fqn);
    if (hit !== undefined) return hit;
    if (this.ambiguous.has(fqn)) {
      this.nonDefaultConn.set(fqn, true);
      return true;
    }
    const rec = this.byFqn.get(fqn);
    if (!rec) {
      this.nonDefaultConn.set(fqn, false);
      return false;
    }
    if (this.chainDeclaresOverride(fqn, 'getConnectionName')) {
      this.nonDefaultConn.set(fqn, true);
      return true;
    }
    let blocked = false;
    let depth = 0;
    let cur: string | null = fqn;
    while (cur && depth < INHERITANCE_WALK_LIMIT) {
      if (this.ambiguous.has(cur)) {
        blocked = true;
        break;
      }
      const crec = cur === fqn ? rec : this.byFqn.get(cur);
      if (!crec) break;
      switch (crec.connectionEvidence) {
        case 'literal':
          blocked = crec.connectionLiteral !== null && crec.connectionLiteral !== '';
          cur = null;
          break;
        case 'invalid':
        case 'unknown':
          blocked = true;
          cur = null;
          break;
        case 'null_literal':
          blocked = false;
          cur = null;
          break;
        case 'absent': {
          const traitConn = this.traitConnectionState(crec.useTraitFqns);
          if (traitConn === 'blocked') {
            blocked = true;
            cur = null;
            break;
          }
          if (traitConn === 'default') {
            blocked = false;
            cur = null;
            break;
          }
          cur = crec.extendsFqn;
          depth++;
          break;
        }
        default:
          cur = null;
      }
    }
    if (depth >= INHERITANCE_WALK_LIMIT) blocked = true;
    this.nonDefaultConn.set(fqn, blocked);
    return blocked;
  }

  private chainDeclaresOverride(fqn: string, method: string): boolean {
    const canon = canonicalOverrideName(method);
    if (!canon) return false;
    const visited = new Set<string>();
    const queue: Array<{ fqn: string; depth: number }> = [{ fqn, depth: 0 }];
    while (queue.length > 0) {
      const { fqn: cur, depth } = queue.shift()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      if (depth >= INHERITANCE_WALK_LIMIT) return true;
      if (this.ambiguous.has(cur)) return true;
      const rec = this.byFqn.get(cur);
      if (!rec) continue;
      if (rec.methodOverrides?.includes(canon)) return true;
      for (const traitFqn of rec.useTraitFqns ?? []) {
        if (!visited.has(traitFqn)) queue.push({ fqn: traitFqn, depth: depth + 1 });
      }
      if (rec.extendsFqn && !visited.has(rec.extendsFqn)) {
        queue.push({ fqn: rec.extendsFqn, depth: depth + 1 });
      }
    }
    return false;
  }

  hasMethodOverride(fqn: string, method: string): boolean {
    return this.chainDeclaresOverride(fqn, method);
  }

  isLaravelDbFacade(fqn: string): boolean {
    if (fqn === LARAVEL_DB_FACADE) {
      return !this.ambiguous.has(fqn) && !this.chainDeclaresOverride(fqn, 'table');
    }
    if (fqn !== 'db') return false;
    if (this.ambiguous.has('db')) return false;
    if (this.chainDeclaresOverride('db', 'table')) return false;
    const rec = this.byFqn.get('db');
    if (!rec) return true;
    let cur: string | null = rec.extendsFqn;
    let depth = 0;
    while (cur && depth < INHERITANCE_WALK_LIMIT) {
      if (cur === LARAVEL_DB_FACADE) return true;
      if (this.ambiguous.has(cur)) return false;
      cur = this.byFqn.get(cur)?.extendsFqn ?? null;
      depth++;
    }
    return false;
  }

  resolveTable(fqn: string): ModelResolve {
    const cached = this.tableOut.get(fqn);
    if (cached) return cached;
    let out: ModelResolve;
    if (this.ambiguous.has(fqn) || !this.eloquent.has(fqn))
      out = { ok: false, reason: this.ambiguous.has(fqn) ? 'ambiguous' : 'not_eloquent' };
    else if (this.connectionBlocked(fqn)) out = { ok: false, reason: 'blocked' };
    else {
      const rec = this.byFqn.get(fqn);
      if (!rec) out = { ok: false, reason: 'not_eloquent' };
      else {
        const state = this.tableStateFor(fqn);
        if (state.kind === 'literal') out = { ok: true, table: state.value };
        else if (state.kind === 'default') {
          const table = laravelConventionTableName(rec.shortClassName);
          out = table === '' ? { ok: false, reason: 'blocked' } : { ok: true, table };
        } else out = { ok: false, reason: 'blocked' };
      }
    }
    this.tableOut.set(fqn, out);
    return out;
  }
}

const extractClassRecords = (tree: Parser.Tree, filePath: string, scopes: NamespaceScope[]) => {
  const records: ClassRecord[] = [];
  for (const classNode of tree.rootNode.descendantsOfType([
    'class_declaration',
    'trait_declaration',
  ])) {
    const short = classNode.childForFieldName('name')?.text;
    if (!short) continue;
    const isTrait = classNode.type === 'trait_declaration';
    const baseNode = isTrait ? null : classBaseNameNode(classNode);
    const scope = scopeAt(scopes, classNode);
    const methodOverrides = classMethodOverrides(classNode);
    const useTraitFqns = classUseTraitFqns(classNode, scope);
    let table = staticPropertyValue(classNode, 'table');
    if (methodOverrides.has('getTable')) table = { evidence: 'invalid', literal: null };
    const connection = staticPropertyValue(classNode, 'connection', true);
    records.push({
      filePath,
      qualifiedClassName: declaredClassFqn(short, scope),
      shortClassName: short,
      extendsFqn: baseNode ? resolvePhpClassRef(baseNode, scope) : null,
      tableEvidence: table.evidence,
      tableLiteral: table.literal,
      connectionEvidence: connection.evidence,
      connectionLiteral: connection.literal,
      lineNumber: classNode.startPosition.row,
      methodOverrides: [...methodOverrides],
      ...(isTrait ? { isTrait: true } : {}),
      ...(useTraitFqns.length > 0 ? { useTraitFqns } : {}),
    });
  }
  return records;
};

const extractQuerySites = (tree: Parser.Tree, filePath: string, scopes: NamespaceScope[]) => {
  const sites: ExtractedOrmFileFacts['querySites'] = [];
  for (const call of tree.rootNode.descendantsOfType(['scoped_call_expression'])) {
    const scopeNode = call.childForFieldName('scope');
    const methodNode = call.childForFieldName('name');
    if (!scopeNode || !methodNode) continue;
    const args = call.childForFieldName('arguments');
    if (args?.namedChildren.some((c) => c.type === 'variadic_placeholder')) continue;
    const scope = scopeAt(scopes, call);
    const resolvedCalleeFqn = resolveStaticClassScope(scopeNode, scope);
    if (!resolvedCalleeFqn) continue;
    const method = methodNode.text.toLowerCase();
    if (method === 'table') {
      if (!DB_FACADE_FQNS.has(resolvedCalleeFqn)) continue;
      const tableLiteral = dbFacadeTableLiteral(call);
      if (tableLiteral === null) continue;
      sites.push({
        filePath,
        lineNumber: call.startPosition.row,
        kind: 'facade-table',
        resolvedCalleeFqn,
        method,
        tableLiteral,
      });
      continue;
    }
    if (!STATIC_MODEL_QUERY_METHODS.has(method)) continue;
    sites.push({
      filePath,
      lineNumber: call.startPosition.row,
      kind: 'model-static',
      resolvedCalleeFqn,
      method,
    });
  }
  return sites;
};

export function extractPhpOrmFileFacts(
  tree: Parser.Tree,
  filePath: string,
): ExtractedOrmFileFacts | null {
  const scopes = namespaceScopes(tree.rootNode);
  const classRecords = extractClassRecords(tree, filePath, scopes);
  const querySites = extractQuerySites(tree, filePath, scopes);
  if (classRecords.length === 0 && querySites.length === 0) return null;
  return { filePath, classRecords, querySites };
}

export function resolvePhpOrmQueries(
  fileFacts: readonly ExtractedOrmFileFacts[],
  context?: OrmResolveContext,
): ExtractedORMQuery[] {
  const composerPaths = (context?.allPaths ?? []).filter(
    (p) => p === 'composer.json' || p.endsWith('/composer.json'),
  );
  const recordsByApp = new Map<string, ClassRecord[]>();
  for (const file of fileFacts) {
    const appKey = composerApplicationKey(file.filePath, composerPaths);
    const list = recordsByApp.get(appKey) ?? [];
    list.push(...file.classRecords);
    recordsByApp.set(appKey, list);
  }
  const resolverByApp = new Map<string, PerAppModelResolver>();
  for (const [appKey, records] of recordsByApp) {
    resolverByApp.set(appKey, new PerAppModelResolver(records));
  }
  const out: ExtractedORMQuery[] = [];
  for (const file of fileFacts) {
    const appKey = composerApplicationKey(file.filePath, composerPaths);
    const resolver = resolverByApp.get(appKey);
    if (!resolver) continue;
    for (const site of file.querySites) {
      if (site.kind === 'facade-table') {
        if (
          !resolver.isLaravelDbFacade(site.resolvedCalleeFqn) ||
          !site.tableLiteral ||
          hasInvalidGraphNodeIdChar(appKey) ||
          hasInvalidGraphNodeIdChar(site.tableLiteral)
        )
          continue;
        out.push({
          filePath: site.filePath,
          orm: 'eloquent',
          model: site.tableLiteral,
          method: site.method,
          lineNumber: site.lineNumber,
          ormTargetKey: buildOrmTargetKey(appKey, site.tableLiteral),
        });
        continue;
      }
      const methodCap = site.method.charAt(0).toUpperCase() + site.method.slice(1).toLowerCase();
      if (
        resolver.hasMethodOverride(site.resolvedCalleeFqn, site.method) ||
        resolver.hasMethodOverride(site.resolvedCalleeFqn, methodCap)
      )
        continue;
      const resolved = resolver.resolveTable(site.resolvedCalleeFqn);
      if (
        !resolved.ok ||
        hasInvalidGraphNodeIdChar(appKey) ||
        hasInvalidGraphNodeIdChar(resolved.table)
      )
        continue;
      out.push({
        filePath: site.filePath,
        orm: 'eloquent',
        model: resolved.table,
        method: site.method,
        lineNumber: site.lineNumber,
        ormTargetKey: buildOrmTargetKey(appKey, resolved.table),
      });
    }
  }
  return out;
}

export const defaultTableNameForClass = laravelConventionTableName;
