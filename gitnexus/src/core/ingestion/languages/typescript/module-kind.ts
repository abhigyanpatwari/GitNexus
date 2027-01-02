import type { CaptureMatch, SymbolDefinition } from 'gitnexus-shared';
import type { LanguageProvider } from '../../language-provider.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { assertCloneable } from '../../workers/clone-safety.js';
import { hasCompilerCommonJsIndicator, isCommonJsModule } from './cjs-export-assignment.js';
import { canonicalTypeScriptName } from './identifiers.js';
import { boundNames } from './write-paths.js';
import {
  hasEsmSyntax,
  type ConditionalEsmExports,
  type EsmExportEvidence,
} from '../../ts-js-export-marker.js';
import type { CallEvidence } from './argument-evidence.js';
import type { EnumValues } from './enum-arguments.js';
import type { IndexedInvocations } from './indexed-invocations.js';
import type { ReturnedCallables } from './returned-callables.js';
import type { IndexSignatures } from './index-signatures.js';
import type { ReceiverGuards } from './receiver-guards.js';
import type { TypeProjections } from './type-projections.js';
import type { ReceiverFacts } from './awaited.js';
import type { GenericResults } from './generic-results.js';

type CaptureEmitter = NonNullable<LanguageProvider['emitScopeCaptures']>;

/** A truthy or optional access excludes both nullish values. A strict check excludes only the tested one. */
export type ParamAccessGuard = true | 'null' | 'undefined';

type DeclarationScope = ReceiverFacts & {
  kind: 'typescript-declarations';
  commonJs: boolean;
  commonJsObjectExport?: true;
  script: boolean;
  globalNames: string[];
  scriptNames?: string[];
  /** No module syntax. Project settings decide whether declarations are shared. */
  scriptUnlessConfigured?: true;
  containsJsx?: boolean;
  referencePaths?: string[];
  safeParamAccesses?: Record<string, ParamAccessGuard>;
  /** Saved slot at function entry. False means no null check was present. */
  savedIndexGuards?: Record<string, ParamAccessGuard | false>;
  paramDefaultSteps?: Record<string, number[]>;
  enumValues?: EnumValues;
  indexSignatures?: IndexSignatures;
  indexedInvocations?: IndexedInvocations;
  returnedCallables?: ReturnedCallables;
  genericResults?: GenericResults;
  receiverGuards?: ReceiverGuards;
  projections?: TypeProjections;
  assignedExport?: string;
  requireAssignments?: Record<string, true>;
  possibleCommonJsDefaults?: string[];
  conditionalEsmExports?: ConditionalEsmExports;
  defaultWrappers?: string[];
};

export function declarationScope(channel: unknown): DeclarationScope | undefined {
  if (
    typeof channel === 'object' &&
    channel !== null &&
    'kind' in channel &&
    channel.kind === 'typescript-declarations'
  )
    return channel as DeclarationScope;
  return undefined;
}

type PendingDeclarations = { filePath: string; value: boolean | DeclarationScope };
let pending: PendingDeclarations | undefined;

function ensureDeclarationScope(entry: PendingDeclarations): DeclarationScope {
  if (typeof entry.value === 'boolean') {
    entry.value = {
      kind: 'typescript-declarations',
      commonJs: entry.value,
      script: false,
      globalNames: [],
    };
  }
  return entry.value;
}

function pendingDeclarations(filePath: string): DeclarationScope | undefined {
  if (pending?.filePath === filePath) return ensureDeclarationScope(pending);
}

export function recordAwaitedValue(filePath: string, facts: ReceiverFacts): void {
  if (
    !facts.declaredReceivers &&
    !facts.documentedBase &&
    !facts.programImports &&
    !facts.exportedKeys &&
    !facts.importedKeys &&
    !facts.exportedConstructors &&
    !facts.importedResults &&
    !facts.overloadBodies &&
    !facts.delegatedMethods &&
    !facts.changedReceivers &&
    !facts.opaqueMemberWrites &&
    !facts.memberFallbacks &&
    !facts.awaitedValues &&
    !facts.shadowedPromises &&
    !facts.valueAliases &&
    !facts.literalValues &&
    !facts.replacedLiteralMembers &&
    !facts.staticMemberBlockers &&
    !facts.nestedLiterals &&
    !facts.changedLiteralCalls &&
    !facts.initializedMethods &&
    !facts.firstInstanceCalls &&
    !facts.prototypeCalls &&
    !facts.prototypeEscapes &&
    !facts.wrappedReceiverCalls &&
    !facts.awaitedReceiverCalls &&
    !facts.indexedResults &&
    !facts.generatorValues &&
    !facts.explicitCallTypes &&
    !facts.annotatedCallables &&
    !facts.namespaceAliases
  )
    return;
  const scope = pendingDeclarations(filePath);
  if (scope) Object.assign(scope, facts);
}

export function recordParamGuards(
  filePath: string,
  sites: Record<string, ParamAccessGuard>,
  defaults: Record<string, number[]>,
  savedIndexes?: Record<string, ParamAccessGuard | false>,
): void {
  const scope = pendingDeclarations(filePath);
  if (scope) {
    scope.safeParamAccesses = sites;
    scope.paramDefaultSteps = defaults;
    if (savedIndexes) scope.savedIndexGuards = savedIndexes;
  }
}

/** An import-bearing .ts file may emit a Node wrapper under its project's module setting. */
export function recordPossibleCommonJsDefault(filePath: string, node: SyntaxNode): void {
  const scope = pendingDeclarations(filePath);
  if (!scope) return;
  scope.possibleCommonJsDefaults ??= [];
  scope.possibleCommonJsDefaults.push(`${node.startPosition.row + 1}:${node.startPosition.column}`);
}

/** Persist the wrapper span and only the declarations whose format still depends on configuration. */
export function recordConditionalEsmExports(
  filePath: string,
  evidence: EsmExportEvidence | undefined,
  captures: readonly CaptureMatch[],
): void {
  if (!evidence) return;
  const conditional = evidence.conditionalEsmExports;
  const hasDeclarations = conditional && captures.some((match) => match['@declaration.name']);
  if (!evidence.defaultWrappers?.length && !hasDeclarations) return;
  const scope = pendingDeclarations(filePath);
  if (!scope) return;
  if (evidence.defaultWrappers)
    scope.defaultWrappers = evidence.defaultWrappers.map((call) =>
      sourceRangeKey(syntheticCapture('@reference.call.free', call, '').range),
    );
  if (hasDeclarations) scope.conditionalEsmExports = conditional;
}

export function withCommonJsModuleKind(emit: CaptureEmitter): CaptureEmitter {
  return (...args) => {
    pending = undefined;
    return emit(...args);
  };
}

function referencePathDirective(comment: string): string | undefined {
  const tag = /^\/\/\/[ \t]*<reference(?=[ \t])/iu.exec(comment);
  if (!tag) return;
  // Consume quoted attributes in order. A path inside another value is not a reference.
  const attribute = /[ \t]*([A-Za-z-]+)[ \t]*=[ \t]*(?:"([^"]*)"|'([^']*)')/uy;
  attribute.lastIndex = tag[0].length;
  let path: string | undefined;
  let noDefaultLib = false;
  for (let match = attribute.exec(comment); match; match = attribute.exec(comment)) {
    const key = match[1].toLowerCase();
    const value = match[2] ?? match[3];
    if (key === 'types' || key === 'lib') return;
    if (key === 'no-default-lib') noDefaultLib = value === 'true';
    if (key === 'path') path = value;
  }
  return noDefaultLib ? undefined : path;
}

function leadingReferencePaths(root: SyntaxNode, sourceText?: string): string[] {
  const paths: string[] = [];
  if (!sourceText?.includes('///')) return paths;
  for (let i = 0; i < root.namedChildCount; i++) {
    const statement = root.namedChild(i);
    if (statement?.type === 'hash_bang_line') continue;
    if (statement?.type !== 'comment') break;
    const path = referencePathDirective(sourceText.slice(statement.startIndex, statement.endIndex));
    if (path !== undefined) paths.push(path);
  }
  return paths;
}

function importedBindingPositions(captures?: CaptureMatch[]): Set<string> {
  const positions = new Set<string>();
  for (const match of captures ?? []) {
    const range = match['@import.alias']?.range;
    if (range) positions.add(`${range.startLine}:${range.startCol}`);
  }
  return positions;
}

class DeclarationNames {
  readonly globalNames: string[] = [];
  readonly scriptNames: string[] = [];
  private importedBindings?: Set<string>;

  constructor(private readonly captures?: CaptureMatch[]) {}

  private recordBinding(name: SyntaxNode | null, names: string[], kind?: string) {
    if (name?.type === 'identifier' || name?.type === 'type_identifier') {
      names.push(`${name.startPosition.row + 1}:${name.startPosition.column}`);
      return;
    }
    if (!kind || (name?.type !== 'object_pattern' && name?.type !== 'array_pattern')) return;
    // A destructured loader already binds its local name to the imported definition.
    this.importedBindings ??= importedBindingPositions(this.captures);
    for (const binding of boundNames(name)) {
      const text = canonicalTypeScriptName(binding.text);
      const position = `${binding.startPosition.row + 1}:${binding.startPosition.column}`;
      names.push(position);
      if (this.importedBindings.has(position)) continue;
      this.captures?.push({
        '@declaration.variable': syntheticCapture(
          '@declaration.variable',
          binding,
          kind + ' ' + text,
        ),
        '@declaration.name': syntheticCapture('@declaration.name', binding, text),
      });
    }
  }

  private recordDeclaration(node: SyntaxNode | null, names: string[]) {
    // Both script and declare-global bodies can wrap a namespace in a statement.
    if (node?.type === 'expression_statement' && node.firstNamedChild?.type === 'internal_module')
      node = node.firstNamedChild;
    if (!node) return;
    if (
      node.type === 'ambient_declaration' ||
      node.type === 'lexical_declaration' ||
      node.type === 'variable_declaration'
    ) {
      for (const child of node.namedChildren) this.recordDeclaration(child, names);
      return;
    }
    this.recordBinding(
      node.childForFieldName('name'),
      names,
      node.type === 'variable_declarator' ? node.parent?.firstChild?.type : undefined,
    );
  }
  // Only statements can hoist var into a script. Function, class and namespace
  // bodies have their own var scopes and must not contribute declarations.
  private recordNestedVars(node: SyntaxNode, names: string[]) {
    if (node.type === 'variable_declaration') {
      this.recordDeclaration(node, names);
    } else if (
      node.type === 'statement_block' ||
      node.type.endsWith('_statement') ||
      node.type === 'switch_body' ||
      node.type === 'switch_case' ||
      node.type === 'switch_default' ||
      node.type === 'else_clause' ||
      node.type === 'catch_clause' ||
      node.type === 'finally_clause'
    ) {
      if (node.type === 'for_in_statement' && node.childForFieldName('kind')?.type === 'var') {
        this.recordBinding(node.childForFieldName('left'), names, 'var');
      }
      for (const child of node.namedChildren) this.recordNestedVars(child, names);
    }
  }

  recordStatement(
    statement: SyntaxNode,
    script: boolean,
    declarationFile: boolean,
    hasScriptVars: boolean,
  ) {
    if (!statement) return;
    if (script)
      this.recordDeclaration(statement, declarationFile ? this.globalNames : this.scriptNames);
    if (hasScriptVars && statement.type !== 'variable_declaration')
      this.recordNestedVars(statement, this.scriptNames);
    if (
      (!script || !declarationFile) &&
      statement.type === 'ambient_declaration' &&
      statement.children.some((child) => child?.type === 'global')
    ) {
      const block = statement.namedChildren.find((child) => child?.type === 'statement_block');
      for (const declaration of block?.namedChildren ?? [])
        this.recordDeclaration(declaration, this.globalNames);
    }
  }
}

function assignedExportName(statement: SyntaxNode) {
  if (statement.type !== 'export_statement' || statement.hasError) return;
  if (!statement.children.some((child) => child.type === '=')) return;
  const target = statement.namedChildren.find((child) => !child.isExtra);
  if (target?.type === 'identifier') return canonicalTypeScriptName(target.text);
}

// Remember the specific import assignment names to keep namespace
// imports and ordinary require calls out of class binding lookup.
function moduleAssignments(statements: readonly SyntaxNode[], source?: string) {
  if (source && !source.includes('require') && !/\bexport\s*(?:=|\/[*/])/u.test(source)) return;
  let assignedExport: string | undefined;
  let requireAssignments: Record<string, true> | undefined;
  for (const statement of statements) {
    if (statement.type === 'import_statement') {
      const clause = statement.namedChildren.find(
        (child) => child.type === 'import_require_clause',
      );
      const name = clause?.namedChildren.find((child) => child.type === 'identifier');
      if (name) {
        requireAssignments ??= {};
        requireAssignments[':' + canonicalTypeScriptName(name.text)] = true;
      }
      continue;
    }
    const name = assignedExportName(statement);
    if (name) {
      if (assignedExport) return;
      assignedExport = name;
    }
  }
  if (assignedExport || requireAssignments) return { assignedExport, requireAssignments };
}

function collectModuleDeclarations(
  root: SyntaxNode,
  filePath: string,
  externalModule: boolean,
  sourceText?: string,
  captures?: CaptureMatch[],
) {
  const ordinarySource = /\.[cm]?tsx?$/.test(filePath);
  const mayDeclareGlobals = sourceText?.includes('global');
  const referencePaths = leadingReferencePaths(root, sourceText);
  if (!ordinarySource && (!externalModule || !mayDeclareGlobals))
    return referencePaths.length ? { referencePaths } : undefined;
  const statements = root.namedChildren;
  const assignments =
    ordinarySource && externalModule ? moduleAssignments(statements, sourceText) : undefined;
  if (externalModule && !referencePaths.length && !mayDeclareGlobals) return assignments;
  const script = !externalModule;

  const declarationFile = /\.d\.[cm]?ts$/.test(filePath);
  const hasScriptVars = script && !declarationFile && (!sourceText || /\bvar\b/.test(sourceText));
  const names = new DeclarationNames(captures);
  for (const statement of statements)
    names.recordStatement(statement, script, declarationFile, hasScriptVars);
  const { globalNames, scriptNames } = names;
  if (
    !(script && (declarationFile || scriptNames.length)) &&
    !globalNames.length &&
    !referencePaths.length
  )
    return assignments;
  return {
    ...assignments,
    script,
    globalNames,
    ...(referencePaths.length && { referencePaths }),
    ...(script && !declarationFile && { scriptNames }),
  };
}

export function recordReceiverGuards(
  filePath: string,
  guards?: ReceiverGuards,
  projections?: TypeProjections,
): void {
  const guarded =
    guards?.tags ||
    guards?.predicates ||
    guards?.uses ||
    guards?.aliases ||
    guards?.assignments ||
    guards?.optionalParameters ||
    guards?.indexedAccess ||
    guards?.instanceAccess ||
    guards?.optionalAccess;
  if (!guarded && !projections) return;
  const scope = pendingDeclarations(filePath);
  if (!scope) return;
  if (guarded) scope.receiverGuards = guards;
  if (projections) scope.projections = projections;
}

export function recordCommonJsModuleKind(
  root: SyntaxNode,
  filePath: string,
  sourceText?: string,
  captures?: CaptureMatch[],
  callArguments?: CallEvidence,
  facts?: Pick<
    DeclarationScope,
    'enumValues' | 'indexSignatures' | 'receiverGuards' | 'projections'
  >,
): void {
  pending = { filePath, value: isCommonJsModule(root, filePath) };
  if (callArguments || facts?.enumValues || facts?.indexSignatures) {
    const scope = ensureDeclarationScope(pending);
    if (callArguments) scope.callArguments = callArguments;
    if (facts?.enumValues) scope.enumValues = facts.enumValues;
    if (facts?.indexSignatures) scope.indexSignatures = facts.indexSignatures;
  }
  recordReceiverGuards(filePath, facts?.receiverGuards, facts?.projections);
  const externalModule = hasEsmSyntax(root, sourceText);
  const metadata = collectModuleDeclarations(root, filePath, externalModule, sourceText, captures);
  if (metadata) Object.assign(ensureDeclarationScope(pending), metadata);
  if (externalModule) return;
  if (/\.[cm]?jsx?$/i.test(filePath)) {
    const declarations = pending;
    if (
      hasCompilerCommonJsIndicator(root, () => {
        ensureDeclarationScope(declarations).commonJsObjectExport = true;
      })
    )
      return;
  }
  recordScriptCandidate(root, filePath, pending);
}

function recordScriptCandidate(root: SyntaxNode, filePath: string, entry: PendingDeclarations) {
  const scope = ensureDeclarationScope(entry);
  scope.scriptUnlessConfigured = true;
  if (
    /\.[jt]sx$/i.test(filePath) &&
    root.descendantsOfType(['jsx_element', 'jsx_self_closing_element']).length
  )
    scope.containsJsx = true;
}

export function memberShape(
  def: SymbolDefinition,
  facts: IndexedInvocations | undefined,
): IndexedInvocations['members'][string] | undefined {
  const at = def.declarationRange;
  if (at) return facts?.members[`${at.startLine}:${at.startCol}`];
}

export function recordIndexedInvocationFacts(filePath: string, facts: IndexedInvocations): void {
  // JavaScript has no indexed type contracts, but an explicit reset still
  // rules out an invocation on the former receiver.
  if (/\.[cm]?jsx?$/iu.test(filePath)) {
    if (!facts.callGuards) return;
    facts = { calls: {}, members: {}, callGuards: facts.callGuards };
  }
  if (
    !facts.constructionSources &&
    !facts.receiverTypes &&
    !facts.nullableMembers &&
    !facts.callGuards &&
    !facts.contractOperands &&
    !facts.contractReceivers &&
    !facts.unionMethods &&
    !Object.keys(facts.calls).length &&
    !Object.keys(facts.members).length
  )
    return;
  const scope = pendingDeclarations(filePath);
  if (scope) scope.indexedInvocations = facts;
}

export function recordReturnedCallables(filePath: string, facts: ReturnedCallables): void {
  if (
    !facts.callbackArguments &&
    !facts.callbackInvocations &&
    !facts.conditionalMembers &&
    !facts.factories &&
    !facts.getters &&
    !facts.returnedNames &&
    !facts.identityReturns &&
    !facts.calls &&
    !facts.dynamicScopes &&
    !facts.commonJsCalls &&
    !facts.immediateCalls &&
    !facts.memberCalls &&
    !facts.moduleWrites
  )
    return;
  const scope = pendingDeclarations(filePath);
  if (scope) scope.returnedCallables = facts;
}

export function recordGenericResults(filePath: string, facts: GenericResults): void {
  if (!facts.signatures && !facts.calls && !facts.argumentSources) return;
  const scope = pendingDeclarations(filePath);
  if (scope) scope.genericResults = facts;
}

export function collectCommonJsModuleKind(
  filePath: string,
): boolean | DeclarationScope | undefined {
  const captured = pending;
  pending = undefined;
  return captured?.filePath === filePath ? assertCloneable(captured.value) : undefined;
}
