/**
 * The declared types of expressions that hold a `Result` or an `Option`, as written:
 * `find()`, `repo.find()`, `Repo::open(path)`, `self.cache`. A type binding keeps only
 * the name a class lookup needs, so the wrapper and its arguments are read from the
 * declarations here. An expression whose type is not declared has none.
 */

import {
  makeScopeId,
  type ScopeId,
  type SourcePosition,
  type SymbolDefinition,
  type TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
  isClassLike,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { rustBoundReceiverOwner, rustTypeAtPath, sameTypeParameter } from './bound-receivers.js';
import { stripDynBound } from './interpret.js';
import { rustTryName } from './try-receivers.js';

/** A type as written, with the place its names are looked up from. */
export interface WrittenType {
  readonly text: string;
  readonly scope: ScopeId;
  readonly position?: SourcePosition;
  /** What `Self` stands for in `text`. */
  readonly self?: SymbolDefinition;
}

/** What unwrapping takes out: `?` takes either success value. */
export type RustVariant = 'Some' | 'Ok' | 'Err' | '?';

export interface RustDeclaredTypes {
  readonly indexes: ScopeResolutionIndexes;
  readonly model: SemanticModel;
  readonly returnOf: (callableId: string) => { rawType: string; typeRef: TypeRef } | undefined;
  readonly fieldOf: (structId: string, field: string) => TypeRef | undefined;
  readonly calleeAt: (path: string, scope: ScopeId) => SymbolDefinition | undefined;
  /** The root module of a file. */
  readonly moduleOf: (filePath: string) => ScopeId | undefined;
  /** Every type alias of the workspace with this name. */
  readonly aliasesNamed: (name: string) => readonly SymbolDefinition[];
}

const BORROW = /^&\s*(?:'\w+\s+)?(?:mut\s+)?/u;
const POINTER = /^(?:(?:std|alloc)::(?:boxed|rc|sync)::)?(?:Box|Rc|Arc)\s*<(.+)>$/su;
const PATH = /^(?:::)?(?:r#)?\w+(?:::(?:r#)?\w+)*$/u;
const STANDARD_ROOTS = new Set(['std', 'core', 'alloc']);
/** A longer chain of calls than this is not typed. */
const MAX_DEPTH = 64;

const positionOf = (node: SyntaxNode): SourcePosition => ({
  startLine: node.startPosition.row + 1,
  startCol: node.startPosition.column,
});

function splitHead(text: string): { path: string; args: readonly string[] } | undefined {
  const open = text.indexOf('<');
  const path = (open < 0 ? text : text.slice(0, open)).replace(/\s+/gu, '').replace(/::$/u, '');
  if (!PATH.test(path)) return undefined;
  const args = open < 0 ? [] : typeApplicationArguments(text);
  return (
    args && { path, args: args.map((arg) => arg.trim()).filter((arg) => !arg.startsWith("'")) }
  );
}

const tailOf = (path: string): string => path.split('::').at(-1)!;

/** The position of the value among the arguments of the standard type, if it holds `variant`. */
function standardArgument(path: string, variant: RustVariant): number | undefined {
  const name = tailOf(path);
  if (name === 'Option') return variant === 'Some' || variant === '?' ? 0 : undefined;
  if (name !== 'Result' || variant === 'Some') return undefined;
  return variant === 'Err' ? 1 : 0;
}

export class RustValueTypes {
  /** Answers by node, kept only while no binding changes. */
  private memo: Map<number, WrittenType | undefined> | undefined;
  private readonly aliases = new Map<string, number | WrittenType | undefined | 'open'>();

  constructor(private readonly declared: RustDeclaredTypes) {}

  /** The value inside `operand?`, a matched variant or nothing when `type` is no such wrapper. */
  unwrap(type: WrittenType | undefined, variant: RustVariant, depth = 0): WrittenType | undefined {
    if (!type || depth > 4) return undefined;
    const text = this.dereferenced(type);
    const head = splitHead(text);
    if (!head) return undefined;
    const { indexes } = this.declared;
    const root = head.path.replace(/^::/u, '').split('::')[0];
    const claim = lookupNameClaim(type.scope, root, indexes, {
      purpose: 'type',
      position: type.position,
    });
    const at = standardArgument(head.path, variant);
    const argument = (i: number | undefined): WrittenType | undefined =>
      i === undefined || head.args[i] === undefined ? undefined : { ...type, text: head.args[i] };

    if (!head.path.includes('::')) {
      const [named, ...others] = new Set(claim.bindings.map((binding) => binding.def));
      if (others.length > 0) return undefined;
      if (named?.type === 'TypeAlias') {
        const inner = this.aliasArgument(named, variant, depth);
        if (inner === 'open') return undefined;
        return typeof inner === 'number' ? argument(inner) : inner;
      }
      if (named || bindsTypeParameter(type.scope, root, indexes)) return undefined;
      // Written with every argument and bound by nothing in scope: the prelude's own type.
      if (claim.status === 'absent' && head.args.length === (root === 'Option' ? 1 : 2))
        return argument(at);
      // An import that leaves the workspace.
      return claim.status === 'absent' || claim.imports.length > 0
        ? this.unseenArgument(head.path, at, variant, depth, argument)
        : undefined;
    }
    if (STANDARD_ROOTS.has(root) && claim.status === 'absent') return argument(at);
    return rustTypeAtPath(head.path, type.scope, indexes)
      ? undefined
      : this.unseenArgument(head.path, at, variant, depth, argument);
  }

  /** `io::Result<T>` and `crate::error::Result<T>`: the declaration is not at hand. By
   *  convention the value comes first; an alias in the workspace that says otherwise
   *  leaves it open. */
  private unseenArgument(
    path: string,
    at: number | undefined,
    variant: RustVariant,
    depth: number,
    argument: (i: number | undefined) => WrittenType | undefined,
  ): WrittenType | undefined {
    const value = argument(at);
    if (!value) return undefined;
    const agrees = this.declared.aliasesNamed(tailOf(path)).every((alias) => {
      // `type Result = fmt::Result` takes no argument, so it is not the one written here.
      if (!alias.typeParameters?.length) return true;
      const inner = this.aliasArgument(alias, variant, depth);
      return inner === 'open' || inner === at;
    });
    return agrees ? value : undefined;
  }

  /** What an alias of a wrapper holds: one of its own arguments by position, or a fixed type.
   *  `open` while the answer is being worked out. */
  private aliasArgument(
    alias: SymbolDefinition,
    variant: RustVariant,
    depth: number,
  ): number | WrittenType | undefined | 'open' {
    const key = `${variant} ${alias.nodeId}`;
    if (this.aliases.has(key)) return this.aliases.get(key);
    this.aliases.set(key, 'open');
    const inner = this.readAlias(alias, variant, depth);
    this.aliases.set(key, inner);
    return inner;
  }

  private readAlias(
    alias: SymbolDefinition,
    variant: RustVariant,
    depth: number,
  ): number | WrittenType | undefined {
    const { declaredType, declarationRange: range, filePath } = alias;
    if (!declaredType || !range) return undefined;
    const scope = makeScopeId({ filePath, range, kind: 'Block' });
    if (!this.declared.indexes.scopeTree.has(scope)) return undefined;
    const inner = this.unwrap({ text: declaredType, scope }, variant, depth + 1);
    if (!inner) return undefined;
    const parameter = alias.typeParameters?.findIndex(({ name }) => name === inner.text) ?? -1;
    if (parameter >= 0) return parameter;
    // `Result<Vec<T>, E>` would need the argument put in place of `T`.
    const names = alias.typeParameters?.map(({ name }) => name) ?? [];
    return names.some((name) => new RegExp(`\\b${name}\\b`, 'u').test(inner.text))
      ? undefined
      : inner;
  }

  private dereferenced(type: WrittenType): string {
    let text = type.text.trim();
    for (;;) {
      const borrowed = text.replace(BORROW, '').trim();
      const inner = POINTER.exec(borrowed)?.[1];
      if (inner === undefined || this.isDeclared(borrowed, type)) {
        if (borrowed === text) return text;
        text = borrowed;
      } else {
        text = inner.trim();
      }
    }
  }

  /** Does the workspace declare the type that `text` starts with? */
  private isDeclared(text: string, type: WrittenType): boolean {
    const root = /^\w+/u.exec(text)?.[0] ?? '';
    return (
      lookupNameClaim(type.scope, root, this.declared.indexes, { purpose: 'type' }).bindings
        .length > 0
    );
  }

  /** The class a written type names, and a place where its bare name means that class. */
  private classOf(type: WrittenType): (WrittenType & { def: SymbolDefinition }) | undefined {
    const { indexes, moduleOf } = this.declared;
    let text = stripDynBound(this.dereferenced(type));
    let wanted: SymbolDefinition | undefined;
    if (text === 'Self') {
      if (!type.self || type.self.type === 'Trait') return undefined;
      wanted = type.self;
      text = wanted.qualifiedName?.split('.').at(-1) ?? '';
    }
    const path = splitHead(text)?.path;
    if (!path) return undefined;
    if (path.includes('::')) {
      wanted = rustTypeAtPath(path, type.scope, indexes);
      if (!wanted) return undefined;
    }
    const name = tailOf(path);
    const namedIn = (scope: ScopeId, position?: SourcePosition): SymbolDefinition | undefined => {
      if (bindsTypeParameter(scope, name, indexes)) return undefined;
      const def = findClassBindingInScope(scope, name, indexes, undefined, {
        purpose: 'type',
        position,
        uniqueQualifiedNameFallback: false,
      });
      if (!def || !isClassLike(def.type) || def.type === 'TypeAlias') return undefined;
      return !wanted || wanted.nodeId === def.nodeId ? def : undefined;
    };
    const def = namedIn(type.scope, type.position);
    if (def) return { text, scope: type.scope, position: type.position, def };
    // `models::User` needs no import, so only the file that declares it may know the name.
    const home = wanted && moduleOf(wanted.filePath);
    const declared = home && namedIn(home);
    return declared && { text: name, scope: home, def: declared };
  }

  /** The fact that gives a value this type, or nothing when the type's name is uncertain. */
  typeRef(type: WrittenType | undefined, site: ScopeId): TypeRef | undefined {
    if (!type) return undefined;
    const { indexes } = this.declared;
    const named = this.classOf(type);
    const { scope, position } = named ?? type;
    const text = named?.text ?? stripDynBound(this.dereferenced(type));
    const path = splitHead(text)?.path;
    // A bare name that is no class here can still be a container, `Vec<User>`, that an
    // index or a loop takes apart. A path that leads nowhere is another crate's type.
    if (!path || text === 'Self' || (!named && path.includes('::'))) return undefined;
    const name = tailOf(path);
    if (bindsTypeParameter(scope, name, indexes) && !sameTypeParameter(name, scope, site, indexes))
      return undefined;
    return {
      rawName: name,
      ...(text !== name && { declaredSpelling: text }),
      declaredAtScope: scope,
      ...(position && { lookupPosition: position }),
      lookupPurpose: 'type',
      source: 'annotation',
    };
  }

  /** Types many `?` of one file, the inner ones first, without reading a shared start twice. */
  typesOfTries(
    tries: readonly { readonly node: SyntaxNode; readonly scope: ScopeId }[],
    bind: (scope: ScopeId, name: string, ref: TypeRef) => void,
  ): void {
    this.memo = new Map();
    for (const { node, scope } of [...tries].reverse()) {
      const ref = this.typeRef(this.typeOf(node, scope), scope);
      if (ref) bind(scope, rustTryName(node), ref);
    }
    this.memo = undefined;
  }

  typeOf(node: SyntaxNode, scope: ScopeId, depth = 0): WrittenType | undefined {
    if (depth > MAX_DEPTH) return undefined;
    const known = this.memo?.has(node.id);
    if (known) return this.memo!.get(node.id);
    const type = this.evaluate(node, scope, depth + 1);
    this.memo?.set(node.id, type);
    return type;
  }

  private evaluate(node: SyntaxNode, scope: ScopeId, depth: number): WrittenType | undefined {
    switch (node.type) {
      case 'parenthesized_expression':
      case 'await_expression': {
        const inner = node.namedChildren.find((child) => !child.type.endsWith('comment'));
        return inner && this.typeOf(inner, scope, depth);
      }
      case 'reference_expression': {
        const value = node.childForFieldName('value');
        return value ? this.typeOf(value, scope, depth) : undefined;
      }
      case 'try_expression': {
        const operand = node.namedChildren.find((child) => !child.type.endsWith('comment'));
        return operand && this.unwrap(this.typeOf(operand, scope, depth), '?');
      }
      case 'identifier':
      case 'self':
        return this.typeOfName(node, scope);
      case 'field_expression': {
        const field = node.childForFieldName('field')?.text;
        const owner = field && this.ownerOf(node, field, scope, depth);
        return owner ? this.written(this.declared.fieldOf(owner.nodeId, field)) : undefined;
      }
      case 'call_expression':
        return this.typeOfCall(node, scope, depth);
      default:
        return undefined;
    }
  }

  private written(ref: TypeRef | undefined): WrittenType | undefined {
    return (
      ref && {
        text: ref.declaredSpelling ?? ref.rawName,
        scope: ref.declaredAtScope,
        position: ref.lookupPosition,
      }
    );
  }

  private typeOfName(node: SyntaxNode, scope: ScopeId): WrittenType | undefined {
    const { typeBinding: ref } = lookupNameClaim(scope, node.text, this.declared.indexes, {
      position: positionOf(node),
      purpose: 'value',
    });
    // An inferred fact spells the initializer, not a type.
    const inferred =
      ref?.source === 'constructor-inferred' || ref?.source === 'assignment-inferred';
    return this.written(inferred ? { ...ref, declaredSpelling: undefined } : ref);
  }

  /** The type that declares `member` for the value the access `node` reads. */
  private ownerOf(
    node: SyntaxNode,
    member: string,
    scope: ScopeId,
    depth: number,
  ): SymbolDefinition | undefined {
    const value = node.childForFieldName('value');
    const type = value ? this.typeOf(value, scope, depth) : undefined;
    if (!type) return undefined;
    const { indexes, model } = this.declared;
    const name = this.dereferenced(type);
    if (bindsTypeParameter(type.scope, name, indexes)) {
      const parameter: TypeRef = {
        rawName: name,
        declaredAtScope: type.scope,
        source: 'annotation',
      };
      const site = { inScope: scope, name: member };
      return rustBoundReceiverOwner(parameter, site, indexes, model) ?? undefined;
    }
    return this.classOf(type)?.def;
  }

  private typeOfCall(node: SyntaxNode, scope: ScopeId, depth: number): WrittenType | undefined {
    let callee = node.childForFieldName('function');
    if (callee?.type === 'generic_function') callee = callee.childForFieldName('function');
    if (!callee) return undefined;
    const { indexes, model } = this.declared;
    let callable: SymbolDefinition | undefined;
    if (callee.type === 'identifier') {
      const { bindings } = lookupNameClaim(scope, callee.text, indexes, {
        position: positionOf(callee),
        purpose: 'value',
      });
      // A bare name never calls a method, which the impl's file lists next to functions.
      const named = bindings.flatMap(({ def }) => (def.type === 'Method' ? [] : [def]));
      const defs = new Map(named.map((def) => [def.nodeId, def]));
      if (defs.size === 1) callable = defs.values().next().value;
    } else if (callee.type === 'scoped_identifier') {
      callable = this.declared.calleeAt(callee.text.replace(/\s+/gu, ''), scope);
    } else if (callee.type === 'field_expression') {
      const name = callee.childForFieldName('field')?.text;
      const owner = name && this.ownerOf(callee, name, scope, depth);
      const methods = owner ? model.methods.lookupAllByOwner(owner.nodeId, name) : [];
      if (methods.length === 1) callable = methods[0];
    }
    const declared = callable && this.declared.returnOf(callable.nodeId);
    if (!declared) return undefined;
    return {
      text: declared.rawType,
      scope: declared.typeRef.declaredAtScope,
      position: declared.typeRef.lookupPosition,
      self: callable?.ownerId === undefined ? undefined : indexes.defs.get(callable.ownerId),
    };
  }
}
