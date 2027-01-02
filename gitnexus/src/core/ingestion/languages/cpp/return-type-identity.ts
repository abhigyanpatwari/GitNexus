import type { SourcePosition, SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { comparePositions } from './callable-bindings.js';
import { cppTypedefName } from './captures.js';
import { cppMethodQualifiers } from './implicit-object.js';
import { cppNodePosition, inheritedClassDefault, parameterKind } from './member-lookup.js';
import { cppReturnTypeIdentity } from './return-type-terms.js';
import {
  cppParameterSlots,
  type CppParameterSlot,
  type CppTemplateFacts,
} from './template-parameters.js';

/** A type or alias that the file declares in a namespace. */
interface DeclaredType {
  readonly def: SymbolDefinition;
  readonly facts?: CppTemplateFacts;
  readonly scope: string;
  readonly at: SourcePosition;
  /** Where the names in its target or in its own defaults are looked up. */
  readonly lookupAt: SourcePosition;
  /** Another branch of an #if declares a different type of this name. */
  readonly isUnclear?: true;
}

const TYPE_TAG = /^(?:class|struct|union|enum)_specifier$/;

/** Whether a name can stand for a path. It can leave out an unnamed or inline
 * namespace, or write the inline one without its @. */
function namesPath(name: string, path: string) {
  const written = name.split('::');
  let matched = new Set([0]);
  for (const segment of path.split('::')) {
    const next = new Set(segment.startsWith('@') ? matched : []);
    for (const i of matched)
      if (written[i] === segment || '@' + written[i] === segment) next.add(i + 1);
    matched = next;
  }
  return matched.has(written.length);
}

function declaredType(
  path: string,
  scope: string,
  node: SyntaxNode,
  target?: string,
): DeclaredType {
  const template = node.parent?.type === 'template_declaration' ? node.parent : undefined;
  const params = template && cppTemplateParameters(template);
  const facts = params && {
    parameterKinds: params.map(parameterKind),
    parameterSlots: cppParameterSlots(params, true),
  };
  const def: SymbolDefinition = {
    nodeId: path,
    filePath: '',
    type: target === undefined ? 'Class' : 'Typedef',
    declaredType: target,
    typeParameters: params && cppTypeParameters(params),
  };
  const at = cppNodePosition(node);
  return { def, facts, scope, at, lookupAt: at };
}

/** A later declaration of a class template can add defaults. The result is null
 * if the two declarations do not fit together, as in branches of an #if. */
function redeclaredType(previous: DeclaredType, next: DeclaredType): DeclaredType | null {
  if (previous.def.declaredType !== next.def.declaredType) return null;
  const before = previous.facts?.parameterSlots ?? [];
  const after = next.facts?.parameterSlots ?? [];
  if (!after.some(({ defaultType }) => defaultType)) return previous;
  if (before.length !== after.length) return null;
  const parameterSlots: CppParameterSlot[] = [];
  for (const [i, slot] of after.entries()) {
    const { defaultType: value, defaultPosition = previous.lookupAt } = before[i];
    // Only the branches of an #if can give one parameter two defaults.
    if (value && slot.defaultType) return null;
    // Each declaration can name the parameters differently.
    const inherited = value && inheritedClassDefault(value, i, before, after, defaultPosition);
    if (value && !inherited) return null;
    parameterSlots.push(inherited ? { ...slot, ...inherited } : slot);
  }
  const typeParameters = parameterSlots.map(({ name = '', defaultType }) => ({
    name,
    defaultType,
  }));
  return {
    ...next,
    at: previous.at,
    def: { ...next.def, typeParameters },
    facts: { ...next.facts, parameterSlots },
  };
}

/** The types a file declares at namespace scope, by qualified name. An include
 * graph is not available yet, so a name from a header stays unknown here. */
export class CppNamespaceTypes {
  private readonly types = new Map<string, DeclaredType>();
  // By simple name, the paths through an unnamed or inline namespace.
  private readonly added = new Map<string, string[]>();
  readonly defs = { get: (id: string) => this.get(id)?.def };

  private declare(name: string | undefined, scope: string, node: SyntaxNode, target?: string) {
    if (!name) return;
    const path = scope ? scope + '::' + name : name;
    const type = declaredType(path, scope, node, target);
    const previous = this.types.get(path);
    if (previous) {
      const merged = previous.isUnclear ? null : redeclaredType(previous, type);
      // The contents of a linkage block are read after the declarations behind it.
      const at = comparePositions(type.at, previous.at) < 0 ? type.at : previous.at;
      this.types.set(path, { ...(merged ?? { ...previous, isUnclear: true }), at });
      return;
    }
    this.types.set(path, type);
    if (!path.includes('@')) return;
    const added = this.added.get(name);
    if (added) added.push(path);
    else this.added.set(name, [path]);
  }

  add(node: SyntaxNode, scope: string) {
    if (node.type === 'type_definition') return this.addTypedef(node, scope);
    if (node.type === 'using_declaration') return this.addUsing(node, scope);
    const alias = node.type === 'alias_declaration';
    if (!alias && !TYPE_TAG.test(node.type)) return;
    const target = alias ? node.childForFieldName('type')?.text : undefined;
    this.declare(node.childForFieldName('name')?.text, scope, node, target);
  }

  /** "using a::X;" makes X another name of a::X, even if a::X is unknown here. */
  private addUsing(node: SyntaxNode, scope: string) {
    const path = node.namedChildren.find(({ type }) => type === 'qualified_identifier')?.text;
    if (!path || node.children.some(({ type }) => type === 'namespace')) return;
    this.declare(path.slice(path.lastIndexOf('::') + 2).trim(), scope, node, path);
  }

  private addTypedef(node: SyntaxNode, scope: string) {
    const type = node.childForFieldName('type');
    if (!type) return;
    this.add(type, scope);
    const declarators = node.childrenForFieldName('declarator').map((declarator) => {
      const layers: string[] = [];
      return { declarator, name: cppTypedefName(declarator, layers)?.text, layers };
    });
    const tag = TYPE_TAG.test(type.type);
    let base = tag ? type.childForFieldName('name')?.text : type.text;
    const { cv } = cppMethodQualifiers(node);
    if (!base) {
      // An unnamed type takes the name of its first plain typedef. If that is a
      // pointer or const, the type itself still needs a name of its own.
      const plain = declarators.find(({ layers }) => !layers.length)?.name;
      const first = declarators.find(({ name }) => name)?.name;
      base = (cv === 'none' && plain) || (first && '__unnamed_' + first);
      this.declare(base, scope, node);
    }
    if (!base) return;
    for (const { declarator, name, layers } of declarators) {
      // typedef struct S S only repeats the name of the tag.
      if (base === name) continue;
      const target = (cv === 'none' ? '' : cv + ' ') + base + layers.join('');
      this.declare(name, scope, declarator, target);
    }
  }

  /** The type that a path denotes before a position, or null if it is unclear.
   * A direct member hides one that an unnamed or inline namespace adds. */
  private member(path: string, at: SourcePosition) {
    const direct = this.types.get(path);
    if (direct && comparePositions(direct.at, at) < 0) return direct.isUnclear ? null : direct;
    const name = path.slice(path.lastIndexOf(':') + 1);
    const added = (this.added.get(name) ?? []).filter((full) => {
      const type = this.types.get(full);
      return type && comparePositions(type.at, at) < 0 && namesPath(path, full);
    });
    if (added.length) return (added.length === 1 && this.get(added[0])) || null;
  }

  /** Lexical lookup from a namespace, ignoring declarations that follow the use. */
  find(name: string, from: { readonly scope: string; readonly at: SourcePosition }) {
    const absolute = name.startsWith('::');
    const path = absolute ? name.slice(2) : name;
    let scope = absolute ? '' : from.scope;
    for (;;) {
      const type = this.member(scope ? scope + '::' + path : path, from.at);
      if (type !== undefined) return type ?? undefined;
      if (!scope) return;
      scope = scope.slice(0, Math.max(0, scope.lastIndexOf('::')));
    }
  }

  get(id: string) {
    const type = this.types.get(id);
    return type?.isUnclear ? undefined : type;
  }
}

export function cppTemplateParameters(template: SyntaxNode) {
  const list = template.childForFieldName('parameters')?.namedChildren ?? [];
  return list.filter((param) => param.type !== 'comment');
}

export function cppTypeParameters(params: readonly SyntaxNode[]) {
  return cppParameterSlots(params, true)?.map(({ name = '', defaultType }) => ({
    name,
    defaultType,
  }));
}

export interface CppTemplateReturn {
  /** The return type as written. */
  readonly value: string;
  /** Whether the type mentions a template parameter. */
  readonly dependent: boolean;
  readonly params: readonly SyntaxNode[];
  readonly scope: string;
  readonly at: SourcePosition;
}

/** Identify a template's return type as far as this file declares it. */
export function cppFileReturnIdentity(result: CppTemplateReturn, types: CppNamespaceTypes) {
  const { value, params } = result;
  const owner: SymbolDefinition = {
    nodeId: '',
    filePath: '',
    type: 'Function',
    typeParameters: cppParameterSlots(params, true)?.map(({ name = '' }) => ({ name })),
  };
  return cppReturnTypeIdentity(value, owner, (i) => parameterKind(params[i]) !== 'type', {
    definitions: types,
    resolve: (name, origin, role) => {
      if (typeof role === 'object') return;
      const writer = origin && 'nodeId' in origin ? origin : undefined;
      const from = writer && types.get(writer.nodeId);
      // An inherited default brings the position of the declaration that wrote it.
      const at = writer?.nameRange ?? from?.lookupAt;
      const type = types.find(name, from && at ? { scope: from.scope, at } : result);
      return type?.def.type === 'Typedef' ? type.def : type?.def.nodeId;
    },
    facts: ({ nodeId }) => types.get(nodeId)?.facts,
  });
}
