import { importEdgeFiles, type ParsedFile, type Scope, type TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { hasExplicitNameClaim, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { goSelectedCallForResult, type GoExpressionTypeContext } from './expression-types.js';
import { goIteratorSignatureAt, goIteratorYieldTypes } from './range-iterator.js';
import { GoGenericRangeResults } from './generic-range-result.js';
import type { GoInitializerType } from './initializer-values.js';
import { GO_RANGE_INTEGERS, isGoPredeclaredScalar } from './basic-types.js';
import { canonicalGoTypeSpelling, normalizeGoReturnType } from './interpret.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  goRangeTypeParameters,
  goRangeTypeChild,
  rangeTypeApplication,
  rangeTypeAt,
  instantiateGoRangeType,
  type GoRangeTemplate,
  type GoRangeType,
} from './instantiated-range.js';
import { goPackageDir, inferGoPackageName } from './package-clause.js';
import { isExportedGoName } from './name-fallback-visibility.js';

// A named integer's range variable has the original integer type. Other
// rangeable types project their key or element from their underlying type.
export { GO_RANGE_INTEGERS } from './basic-types.js';
const RANGE_CONTAINER = /^(?:\*?\[|map\[|(?:<-)?chan\s)/;
const GO_TYPE_NAME = /^(?:([\p{L}_][\p{L}\p{Nd}_]*)\.)?([\p{L}_][\p{L}\p{Nd}_]*)$/u;

type Names = Map<string, TypeRef | null>;
interface Declarations {
  readonly local: Map<string, Names>;
  readonly top: Names;
}

/** Each parsed file contributes type declarations once. Package members and
 * resolved type chains are also cached, so repeated ranges need no tree walk. */
export class GoNamedRangeTypes {
  private readonly declarations = new Map<string, Declarations>();
  private readonly groupOf = new Map<string, string[]>();
  private readonly packageDeclarations = new Map<string[], Names>();
  private readonly imports = new Map<string, Names>();
  private readonly answers = new WeakMap<TypeRef, GoRangeType | null>();
  private readonly templates = new WeakMap<TypeRef, GoRangeTemplate>();
  private readonly callResults = new GoGenericRangeResults(receiverTypeParameters);

  constructor(
    files: readonly ParsedFile[],
    sources: ReadonlyMap<string, string>,
    private readonly indexes: ScopeResolutionIndexes,
    private readonly contextFor: (file: string) => GoExpressionTypeContext | undefined,
  ) {
    const packages = new Map<string, { all: string[]; production: string[] }>();
    for (const { filePath } of files) {
      const source = sources.get(filePath);
      if (source === undefined) continue;
      const pkg = inferGoPackageName(source);
      const key = pkg === null ? filePath : `${goPackageDir(filePath)}\0${pkg}`;
      let group = packages.get(key);
      if (!group) {
        group = { all: [], production: [] };
        packages.set(key, group);
      }
      group.all.push(filePath);
      const test = filePath.endsWith('_test.go');
      if (!test) group.production.push(filePath);
      this.groupOf.set(filePath, test ? group.all : group.production);
    }
  }

  private fileDeclarations(file: string, current: GoExpressionTypeContext): Declarations {
    const cached = this.declarations.get(file);
    if (cached) return cached;
    const defs: Declarations = { local: new Map(), top: new Map() };
    this.declarations.set(file, defs);
    const ctx = file === current.file.filePath ? current : this.contextFor(file);
    if (!ctx) return defs;
    for (const spec of ctx.root.descendantsOfType([
      'type_spec',
      'type_alias',
      'type_parameter_list',
      'method_declaration',
    ])) {
      if (spec.type === 'type_parameter_list' || spec.type === 'method_declaration') {
        claimOpenRangeParameters(spec, ctx, defs);
        continue;
      }
      const name = spec.childForFieldName('name');
      const rhs = spec.childForFieldName('type');
      const host = spec.parent && ctx.scopeOf(spec.parent);
      if (!host || !name || !rhs) continue;
      const names = namesInHost(host, defs);
      const spelling = canonicalGoTypeSpelling(rhs.text);
      if (names.has(name.text)) {
        names.set(name.text, null);
        continue;
      }
      const target: TypeRef = {
        rawName: normalizeGoReturnType(spelling),
        declaredSpelling: spelling,
        declaredAtScope: host.id,
        lookupPosition: {
          startLine: name.startPosition.row + 1,
          startCol: name.startPosition.column,
        },
        source: 'annotation',
      };
      names.set(name.text, target);
      const parameters = goRangeTypeParameters(spec.childForFieldName('type_parameters'));
      if (parameters.length) this.templates.set(target, { parameters, underlying: rhs });
    }
    return defs;
  }

  private packageNames(file: string, current: GoExpressionTypeContext): Names | undefined {
    const group = this.groupOf.get(file);
    if (!group) return undefined;
    const cached = this.packageDeclarations.get(group);
    if (cached) return cached;
    const names: Names = new Map();
    for (const sibling of group) mergeNames(names, this.fileDeclarations(sibling, current).top);
    this.packageDeclarations.set(group, names);
    return names;
  }

  private lookup(
    name: string,
    ref: TypeRef,
    current: GoExpressionTypeContext,
  ): TypeRef | null | undefined {
    let scope = this.indexes.scopeTree.getScope(ref.declaredAtScope);
    if (!scope) return undefined;
    const local = this.fileDeclarations(scope.filePath, current).local;
    while (scope.kind !== 'Module') {
      const candidate = local.get(scope.id)?.get(name);
      if (candidate === null || (candidate && visibleAt(candidate, ref.lookupPosition)))
        return candidate;
      scope = scope.parent === null ? undefined : this.indexes.scopeTree.getScope(scope.parent);
      if (!scope) return undefined;
    }
    return this.packageNames(scope.filePath, current)?.get(name);
  }

  private imported(
    qualifier: string,
    name: string,
    ref: TypeRef,
    current: GoExpressionTypeContext,
  ): TypeRef | undefined {
    if (!isExportedGoName(name)) return undefined;
    const scope = this.indexes.scopeTree.getScope(ref.declaredAtScope);
    const module = scope && this.indexes.moduleScopes.get(scope.filePath);
    if (!module) return undefined;
    const key = `${module}\0${qualifier}`;
    let names = this.imports.get(key);
    if (!names) {
      names = new Map();
      const claim = lookupNameClaim(module, qualifier, this.indexes, { purpose: 'value' });
      const files = new Set(
        claim.imports
          .filter((edge) => edge.kind === 'namespace')
          .flatMap((edge) => [...importEdgeFiles(edge, this.indexes.imports)]),
      );
      for (const path of files) {
        if (!path.endsWith('_test.go')) mergeNames(names, this.fileDeclarations(path, current).top);
      }
      this.imports.set(key, names);
    }
    return names.get(name) ?? undefined;
  }

  private argumentsAtUse(
    spellings: readonly string[],
    ref: GoRangeType,
    current: GoExpressionTypeContext,
  ): readonly GoRangeType[] | undefined {
    const args = ref.rangeTypeArguments ?? spellings.map((spelling) => rangeTypeAt(spelling, ref));
    return args.every((argument) => this.concreteArgument(argument, current)) ? args : undefined;
  }

  private concreteArgument(argument: TypeRef, current: GoExpressionTypeContext): boolean {
    const spelling = argument.declaredSpelling ?? argument.rawName;
    // A type parameter of the caller never names a concrete same-spelled type
    // from its package. Qualified names already supply their own namespace.
    for (const token of spelling.matchAll(/[\p{L}_][\p{L}\p{Nd}_]*/gu)) {
      const offset = token.index ?? 0;
      if (spelling[offset - 1] === '.' || spelling[offset + token[0].length] === '.') continue;
      if (this.lookup(token[0], argument, current) === null) return false;
    }
    return true;
  }

  private nextType(
    spelling: string,
    ref: GoRangeType,
    current: GoExpressionTypeContext,
    instantiated: Set<TypeRef>,
  ): GoRangeType | undefined {
    const application = rangeTypeApplication(spelling);
    const [, qualifier, name] = GO_TYPE_NAME.exec(application.name) ?? [];
    if (!name) return undefined;
    const target = qualifier
      ? this.imported(qualifier, name, ref, current)
      : this.lookup(name, ref, current);
    if (target === undefined && !qualifier && (name === 'string' || GO_RANGE_INTEGERS.has(name)))
      return ref;
    if (!target) return undefined;
    const template = this.templates.get(target);
    if (!template) return application.arguments === undefined ? target : undefined;
    if (application.arguments?.length !== template.parameters.length || instantiated.has(target))
      return undefined;
    const args = this.argumentsAtUse(application.arguments, ref, current);
    if (!args) return undefined;
    instantiated.add(target);
    return instantiateGoRangeType(template, args, target);
  }

  private iteratorType(
    ref: GoRangeType,
    spelling: string,
    current: GoExpressionTypeContext,
  ): GoRangeType | undefined {
    const claim = lookupNameClaim(ref.declaredAtScope, 'bool', this.indexes, {
      position: ref.lookupPosition,
    });
    if (
      this.lookup('bool', ref, current) !== undefined ||
      claim.bindings.length ||
      hasExplicitNameClaim(claim, 'bool')
    )
      return undefined;
    let variables = ref.rangeVariables;
    if (!variables) {
      const file = this.indexes.scopeTree.getScope(ref.declaredAtScope)?.filePath;
      const ctx = file === current.file.filePath ? current : file && this.contextFor(file);
      const signature = ctx && goIteratorSignatureAt(ctx.root, ref, spelling);
      const slots = signature && goIteratorYieldTypes(signature);
      if (!slots) return undefined;
      variables = slots.map((slot) => rangeTypeAt(canonicalGoTypeSpelling(slot.text), ref));
    }
    return {
      ...ref,
      rangeVariables: variables.map((type) => {
        if (
          !type ||
          !this.concreteArgument(type, current) ||
          isGoPredeclaredScalar(type, this.indexes)
        )
          return null;
        return type;
      }),
    };
  }

  /** Apply the selected callable's type arguments before any element projection.
   * A variable declaration needs the result itself, including its method set. */
  instantiateCallResult(
    binding: GoInitializerType,
    current: GoExpressionTypeContext,
  ): GoRangeType | undefined {
    if (binding.openGoResult) return undefined;
    const call = goSelectedCallForResult(binding);
    return call
      ? this.callResults.resolve(call, binding, current, this.contextFor, (argument) =>
          this.concreteArgument(argument, current),
        )
      : binding;
  }

  /** The structural type of the range expression. A missing declaration
   * supplies no evidence for the types of its iteration variables. */
  resolve(
    binding: TypeRef,
    spelling: string,
    current: GoExpressionTypeContext,
  ): GoRangeType | undefined {
    const ref = this.instantiateCallResult(binding, current);
    if (!ref) return undefined;
    if (ref !== binding) spelling = ref.declaredSpelling ?? ref.rawName;
    if (RANGE_CONTAINER.test(spelling)) return ref;
    return this.underlyingType(ref, spelling, current);
  }

  private underlyingType(
    ref: GoRangeType | undefined,
    spelling: string,
    current: GoExpressionTypeContext,
  ): GoRangeType | undefined {
    let resolved: GoRangeType | undefined;
    const instantiated = new Set<TypeRef>();
    const path = new Set<TypeRef>();
    while (ref && !path.has(ref)) {
      const cached = this.answers.get(ref);
      if (cached !== undefined) {
        resolved = cached ?? undefined;
        break;
      }
      path.add(ref);
      if (/^func\s*\(/.test(spelling)) {
        resolved = this.iteratorType(ref, spelling, current);
        break;
      }
      if (RANGE_CONTAINER.test(spelling)) {
        resolved = ref;
        break;
      }
      const next = this.nextType(spelling, ref, current, instantiated);
      if (next === ref) {
        if (spelling === 'string' || GO_RANGE_INTEGERS.has(spelling)) resolved = ref;
        break;
      }
      ref = next;
      spelling = ref?.declaredSpelling ?? '';
    }
    for (const item of path) this.answers.set(item, resolved ?? null);
    return resolved;
  }
}

function mergeNames(into: Names, from: Names): void {
  for (const [name, def] of from) into.set(name, into.has(name) ? null : def);
}

function namesInHost(host: Scope, defs: Declarations): Names {
  if (host.kind === 'Module') return defs.top;
  let names = defs.local.get(host.id);
  if (!names) {
    names = new Map();
    defs.local.set(host.id, names);
  }
  return names;
}

function visibleAt(declaration: TypeRef, query: TypeRef['lookupPosition']): boolean {
  const pos = declaration.lookupPosition;
  return (
    !query ||
    !pos ||
    pos.startLine < query.startLine ||
    (pos.startLine === query.startLine && pos.startCol <= query.startCol)
  );
}

function claimOpenRangeParameters(
  node: SyntaxNode,
  context: GoExpressionTypeContext,
  declarations: Declarations,
): void {
  const owner = node.type === 'type_parameter_list' ? node.parent : node;
  if (!owner || (owner.type !== 'function_declaration' && owner.type !== 'method_declaration'))
    return;
  const names =
    owner.type === 'function_declaration'
      ? goRangeTypeParameters(node)
      : receiverTypeParameters(owner);
  if (!names.length) return;
  const scope = context.scopeOf(owner, 'Function');
  if (!scope) return;
  const locals = namesInHost(scope, declarations);
  for (const name of names) locals.set(name, null);
}

function receiverTypeParameters(method: SyntaxNode): string[] {
  const parameter = method
    .childForFieldName('receiver')
    ?.namedChildren.find((node) => node.type === 'parameter_declaration');
  const receiver = parameter?.childForFieldName('type');
  const base = receiver?.type === 'pointer_type' ? goRangeTypeChild(receiver) : receiver;
  return (
    base?.childForFieldName('type_arguments')?.namedChildren.flatMap((argument) => {
      const id = goRangeTypeChild(argument);
      return id?.type === 'type_identifier' ? [id.text] : [];
    }) ?? []
  );
}
