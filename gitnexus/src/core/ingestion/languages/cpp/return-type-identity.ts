import type { SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { cppTypedefName } from './captures.js';
import { cppMethodQualifiers } from './implicit-object.js';
import { parameterKind } from './member-lookup.js';
import { cppReturnTypeIdentity } from './return-type-terms.js';
import { cppParameterSlots, type CppTemplateFacts } from './template-parameters.js';

/** A type or alias that the file declares in a namespace. */
interface DeclaredType {
  readonly def: SymbolDefinition;
  readonly facts?: CppTemplateFacts;
  readonly scope: string;
  readonly at: number;
}

const TYPE_TAG = /^(?:class|struct|union|enum)_specifier$/;
/** The types a file declares at namespace scope, by qualified name. An include
 * graph is not available yet, so a name from a header stays unknown here. */
export class CppNamespaceTypes {
  // Conditional branches can declare different types of the same name.
  private readonly types = new Map<string, DeclaredType | null>();
  // The members that unnamed and inline namespaces add to an enclosing one.
  private readonly added = new Map<string, string | null>();
  readonly defs = { get: (id: string) => this.types.get(id)?.def };

  private declare(name: string | undefined, scope: string, node: SyntaxNode, target?: string) {
    if (!name) return;
    const path = scope ? scope + '::' + name : name;
    const previous = this.types.get(path);
    if (previous !== undefined) {
      if (previous?.def.declaredType !== target) this.types.set(path, null);
      return;
    }
    const template = node.parent?.type === 'template_declaration' ? node.parent : undefined;
    const params = template && cppTemplateParameters(template);
    const slots = params && cppParameterSlots(params, true);
    const facts = params && { parameterKinds: params.map(parameterKind), parameterSlots: slots };
    const def: SymbolDefinition = {
      nodeId: path,
      filePath: '',
      type: target === undefined ? 'Class' : 'Typedef',
      declaredType: target,
      typeParameters: slots?.map(({ name = '', defaultType }) => ({ name, defaultType })),
    };
    this.types.set(path, { def, facts, scope, at: node.startIndex });
    const named = path.split('::').filter((segment) => !segment.startsWith('@'));
    const outer = named.join('::');
    if (outer !== path) this.added.set(outer, this.added.has(outer) ? null : path);
  }

  add(node: SyntaxNode, scope: string) {
    if (node.type === 'type_definition') return this.addTypedef(node, scope);
    const alias = node.type === 'alias_declaration';
    if (!alias && !TYPE_TAG.test(node.type)) return;
    const target = alias ? node.childForFieldName('type')?.text : undefined;
    this.declare(node.childForFieldName('name')?.text, scope, node, target);
  }

  private addTypedef(node: SyntaxNode, scope: string) {
    const type = node.childForFieldName('type');
    if (!type) return;
    this.add(type, scope);
    const tag = TYPE_TAG.test(type.type);
    const base = tag ? type.childForFieldName('name')?.text : type.text;
    const { cv } = cppMethodQualifiers(node);
    for (const declarator of node.childrenForFieldName('declarator')) {
      const layers: string[] = [];
      const name = cppTypedefName(declarator, layers)?.text;
      // typedef struct S S only repeats the name of the tag.
      if (base && base === name) continue;
      const target = base && (cv === 'none' ? '' : cv + ' ') + base + layers.join('');
      // An unnamed type takes the name of its first plain typedef.
      if (target || !layers.length) this.declare(name, scope, node, target);
    }
  }

  private addedMember(path: string) {
    const added = this.added.get(path);
    return typeof added === 'string' ? this.types.get(added) : added;
  }

  /** Lexical lookup from a namespace, ignoring declarations that follow the use.
   * A direct member hides one that an unnamed or inline namespace adds. */
  find(name: string, from: { readonly scope: string; readonly at: number }) {
    const absolute = name.startsWith('::');
    const path = absolute ? name.slice(2) : name;
    let scope = absolute ? '' : from.scope;
    for (;;) {
      const member = scope ? scope + '::' + path : path;
      const type = [this.types.get(member), this.addedMember(member)].find(
        (found) => found === null || (found && found.at < from.at),
      );
      if (type !== undefined) return type ?? undefined;
      if (!scope) return;
      scope = scope.slice(0, Math.max(0, scope.lastIndexOf('::')));
    }
  }

  get(id: string) {
    return this.types.get(id) ?? undefined;
  }
}

export function cppTemplateParameters(template: SyntaxNode) {
  const list = template.childForFieldName('parameters')?.namedChildren ?? [];
  return list.filter((param) => param.type !== 'comment');
}

export interface CppTemplateReturn {
  /** The return type as written. */
  readonly value: string;
  /** Whether the type mentions a template parameter. */
  readonly dependent: boolean;
  readonly params: readonly SyntaxNode[];
  readonly scope: string;
  readonly at: number;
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
      const alias = origin && 'nodeId' in origin ? types.get(origin.nodeId) : undefined;
      const type = types.find(name, alias ?? result);
      return type?.def.type === 'Typedef' ? type.def : type?.def.nodeId;
    },
    facts: ({ nodeId }) => types.get(nodeId)?.facts,
  });
}
