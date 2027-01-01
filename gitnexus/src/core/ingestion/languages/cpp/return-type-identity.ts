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

/** The types a file declares at namespace scope, by qualified name. An include
 * graph is not available yet, so a name from a header stays unknown here. */
export class CppNamespaceTypes {
  // Conditional branches can declare different types of the same name.
  private readonly types = new Map<string, DeclaredType | null>();
  // By simple name, the paths through an unnamed or inline namespace.
  private readonly added = new Map<string, { readonly path: string; readonly at: number }[]>();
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
      typeParameters: params && cppTypeParameters(params),
    };
    const at = node.startIndex;
    this.types.set(path, { def, facts, scope, at });
    if (!path.includes('@')) return;
    const added = this.added.get(name);
    if (added) added.push({ path, at });
    else this.added.set(name, [{ path, at }]);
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
    const declarators = node.childrenForFieldName('declarator').map((declarator) => {
      const layers: string[] = [];
      return { declarator, name: cppTypedefName(declarator, layers)?.text, layers };
    });
    const tag = TYPE_TAG.test(type.type);
    let base = tag ? type.childForFieldName('name')?.text : type.text;
    let { cv } = cppMethodQualifiers(node);
    if (!base) {
      // An unnamed type takes the name of its first plain typedef, with its cv.
      base = declarators.find(({ layers }) => !layers.length)?.name;
      cv = 'none';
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
  private member(path: string, at: number) {
    const direct = this.types.get(path);
    if (direct === null || (direct && direct.at < at)) return direct;
    const name = path.slice(path.lastIndexOf(':') + 1);
    const added = this.added
      .get(name)
      ?.filter((entry) => entry.at < at && namesPath(path, entry.path));
    if (added?.length) return added.length > 1 ? null : this.types.get(added[0].path);
  }

  /** Lexical lookup from a namespace, ignoring declarations that follow the use. */
  find(name: string, from: { readonly scope: string; readonly at: number }) {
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
    return this.types.get(id) ?? undefined;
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
