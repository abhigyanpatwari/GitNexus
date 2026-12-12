import {
  buildPositionIndex,
  type ParsedFile,
  type Range,
  type Scope,
  type TypeRef,
} from 'gitnexus-shared';
import { findNodeAtRange, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { findReceiverTypeBinding, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SemanticModel } from '../../model/semantic-model.js';
import { goMethodValue } from './selector.js';
import type { GoDeclarationPackages } from './declaration-packages.js';
import { findGoPackageDeclaration } from './type-conversions.js';
import { namespaceTargets } from './namespace-mirror.js';
import { isExportedGoName } from './name-fallback-visibility.js';
import { GoRouteBindings } from './route-bindings.js';

const integers = new Set([
  'int',
  'int8',
  'int16',
  'int32',
  'int64',
  'uint',
  'uint8',
  'uint16',
  'uint32',
  'uint64',
  'uintptr',
  'byte',
  'rune',
]);
const iteratorArity = new Map([
  ['Seq', 1],
  ['Seq2', 2],
]);

type Doc = { parsed: ParsedFile; root: SyntaxNode; module: Scope };
type Written = { node: SyntaxNode; doc: Doc };
type Slot = string | SyntaxNode;
type Slots = { types: readonly Slot[]; doc: Doc };
export interface GoRangeContext {
  indexes: ScopeResolutionIndexes;
  model?: SemanticModel;
  modules: ReadonlyMap<string, Scope>;
  packages: GoDeclarationPackages;
  read(file: string): Doc | undefined;
  declaration(file: string, parsed?: Doc): Doc | undefined;
}

function formalTypes(list: SyntaxNode | null): SyntaxNode[] | undefined {
  if (list?.hasError !== false) return undefined;
  const types: SyntaxNode[] = [];
  for (const param of list.namedChildren) {
    if (param.type === 'comment') continue;
    const type = param.childForFieldName('type');
    if (param.type !== 'parameter_declaration' || !type) return undefined;
    const width = Math.max(1, param.childrenForFieldName('name').length);
    for (let i = 0; i < width; i++) types.push(type);
  }
  return types;
}

function packageTypeRanges(root: SyntaxNode): Map<string, Range | undefined> {
  const types = new Map<string, Range | undefined>();
  const declarations = root.namedChildren.filter((child) => child.type === 'type_declaration');
  for (const spec of declarations.flatMap((decl) => decl.namedChildren)) {
    const name = spec.childForFieldName('name')?.text;
    if (name) types.set(name, types.has(name) ? undefined : syntheticCapture('', spec, '').range);
  }
  return types;
}

/** Project actual Go syntax. The only declarations recovered from syntax by
 * name are TypeSpecs such as named channels that the graph does not publish. */
export class GoRangeSource {
  private readonly locals = new WeakMap<Doc, GoRouteBindings>();
  private readonly packageTypes = new Map<string, Map<string, Range | undefined>>();
  private readonly projected = new WeakMap<Doc, Map<TypeRef, Written>>();
  private readonly positions = new WeakMap<Doc, ReturnType<typeof buildPositionIndex>>();

  constructor(private readonly ctx: GoRangeContext) {}

  private writtenBinding(doc: Doc, node: SyntaxNode): TypeRef {
    let positions = this.positions.get(doc);
    if (!positions) {
      positions = buildPositionIndex(doc.parsed.scopes);
      this.positions.set(doc, positions);
    }
    const { row, column } = node.startPosition;
    return {
      rawName: node.text,
      source: 'annotation',
      declaredAtScope: positions.atPosition(doc.parsed.filePath, row + 1, column) ?? doc.module.id,
      lookupPosition: { startLine: row + 1, startCol: column },
      lookupPurpose: 'type',
    };
  }

  private local(doc: Doc, node: SyntaxNode) {
    let locals = this.locals.get(doc);
    if (!locals) {
      locals = new GoRouteBindings(doc.root);
      this.locals.set(doc, locals);
    }
    return locals.lookup(node);
  }

  private typeInFile(file: string, name: string, current: Doc) {
    let doc = file === current.parsed.filePath ? current : undefined;
    let types = this.packageTypes.get(file);
    if (!types) {
      doc ??= this.ctx.read(file);
      if (!doc) return undefined;
      types = packageTypeRanges(doc.root);
      this.packageTypes.set(file, types);
    }
    if (!types.has(name)) return undefined;
    const range = types.get(name);
    if (!range) return null;
    doc = this.ctx.declaration(file, doc);
    const node = doc && findNodeAtRange(doc.root, range);
    return node && doc ? { node, doc } : null;
  }

  private files(doc: Doc, qualifier: SyntaxNode | null, name: string) {
    if (!qualifier) return this.ctx.packages.filesFor(doc.parsed.filePath);
    if (this.local(doc, qualifier) || !isExportedGoName(name)) return undefined;
    const files = namespaceTargets(doc.module, this.ctx.indexes).get(qualifier.text);
    return files && this.ctx.packages.onePackage(files) ? files : undefined;
  }

  private typeInPackage(doc: Doc, name: string, files: ReadonlySet<string>) {
    let selected: Written | undefined;
    for (const file of files) {
      const candidate = this.typeInFile(file, name, doc);
      if (candidate === undefined) continue;
      if (selected || !candidate) return null;
      selected = candidate;
    }
    return selected;
  }

  private declaration(doc: Doc, node: SyntaxNode, findType = false): Written | null | undefined {
    const qualifier = node.childForFieldName('package') ?? node.childForFieldName('operand');
    const name = node.childForFieldName('name') ?? node.childForFieldName('field') ?? node;
    if (!qualifier) {
      const local = this.local(doc, node);
      if (local) {
        const decl = doc.root.namedDescendantForIndex(local.visibleFrom - 1).parent;
        return decl && ['type_spec', 'type_alias'].includes(decl.type) ? { node: decl, doc } : null;
      }
    }
    const files = this.files(doc, qualifier, name.text);
    if (!files) return null;
    return this.packageDeclaration(doc, name.text, files, findType);
  }

  private packageDeclaration(
    doc: Doc,
    name: string,
    files: ReadonlySet<string>,
    findType: boolean,
  ) {
    const def = findGoPackageDeclaration(name, files, this.ctx.modules);
    if (def?.declarationRange) {
      const source =
        def.filePath === doc.parsed.filePath ? doc : this.ctx.declaration(def.filePath);
      if (!source) return null;
      const value = def.type === 'Variable' || def.type === 'Const';
      const named =
        value && def.nameRange
          ? findNodeAtRange(source.root, def.nameRange)?.parent
          : findNodeAtRange(source.root, def.declarationRange);
      return named ? { node: named, doc: source } : null;
    }
    return findType ? this.typeInPackage(doc, name, files) : undefined;
  }

  private underlying(type: Written, aliasesOnly = false): Written | undefined {
    const seen = new Set<string>();
    while (type.node.type === 'type_identifier' || type.node.type === 'qualified_type') {
      const decl = this.declaration(type.doc, type.node, true);
      if (decl === undefined) break;
      if (aliasesOnly && decl?.node.type !== 'type_alias') return undefined;
      const next = decl?.node.childForFieldName('type');
      if (!decl || !next) return undefined;
      const key = decl.doc.parsed.filePath + ':' + next.startIndex;
      if (seen.has(key)) return undefined;
      seen.add(key);
      type = { node: next, doc: decl.doc };
    }
    return type.node.hasError || type.node.isMissing ? undefined : type;
  }

  private iterator(fn: SyntaxNode, doc: Doc): Slots | undefined {
    if (fn.childForFieldName('result')) return undefined;
    const args = formalTypes(fn.childForFieldName('parameters'));
    if (args?.length !== 1) return undefined;
    const callback = this.underlying({ node: args[0], doc });
    if (callback?.node.type !== 'function_type') return undefined;
    const result = callback.node.childForFieldName('result');
    if (!result) return undefined;
    const results = result.type === 'parameter_list' ? formalTypes(result) : [result];
    if (
      results?.length !== 1 ||
      this.underlying({ node: results[0], doc: callback.doc }, true)?.node.text !== 'bool'
    )
      return undefined;
    const types = formalTypes(callback.node.childForFieldName('parameters'));
    if (!types) return undefined;
    return types.length <= 2 ? { types, doc: callback.doc } : undefined;
  }

  private libraryIterator(node: SyntaxNode, doc: Doc) {
    const type = node.childForFieldName('type');
    const pkg = type?.childForFieldName('package');
    if (!pkg || this.local(doc, pkg)) return undefined;
    const standard = doc.parsed.parsedImports.some(
      (imp) => imp.kind === 'namespace' && imp.targetRaw === 'iter' && imp.localName === pkg.text,
    );
    const name = type?.childForFieldName('name')?.text;
    const args = node
      .childForFieldName('type_arguments')
      ?.namedChildren.filter((n) => n.type !== 'comment');
    if (!standard || !name || args?.length !== iteratorArity.get(name)) return undefined;
    // The grammar wraps arguments in type_elem. A pointer or identifier is already the type.
    return args?.map((arg) => {
      if (arg.type !== 'type_elem') return arg;
      const types = arg.namedChildren.filter((child) => child.type !== 'comment');
      return types.length === 1 ? types[0] : null;
    });
  }

  private slots(written: Written): Slots | undefined {
    const base = this.underlying(written);
    if (!base) return undefined;
    const { node, doc } = base;
    const field = (name: string) => node.childForFieldName(name);
    const slot = (...types: (Slot | null)[]): Slots | undefined =>
      types.every((type): type is Slot => type !== null) ? { types, doc } : undefined;
    switch (node.type) {
      case 'slice_type':
      case 'array_type':
      case 'implicit_length_array_type':
        return slot('int', field('element'));
      case 'map_type':
        return slot(field('key'), field('value'));
      case 'channel_type':
        return node.children.filter((c) => !c.isNamed)[1]?.type === '<-'
          ? undefined
          : slot(field('value'));
      case 'pointer_type':
        if (node.firstNamedChild?.type !== 'array_type') return undefined;
        return this.slots({ node: node.firstNamedChild, doc });
      case 'function_declaration':
      case 'func_literal':
      case 'function_type':
        return this.iterator(node, doc);
      case 'generic_type': {
        const types = this.libraryIterator(node, doc);
        return types && slot(...types);
      }
      case 'type_identifier':
        if (integers.has(node.text)) return { types: [written.node], doc: written.doc };
        return node.text === 'string' ? slot('int', 'rune') : undefined;
      default:
        return undefined;
    }
  }

  private localOperand(doc: Doc, node: SyntaxNode, scope: Scope): Slots | undefined {
    const local = this.local(doc, node);
    if (local?.type) return this.slots({ node: local.type, doc });
    const initial = local?.values[0];
    if (initial?.type === 'call_expression' || initial?.type === 'composite_literal')
      return this.operand(doc, initial, scope);
    const ref = scope.parent && findReceiverTypeBinding(scope.parent, node.text, this.ctx.indexes);
    const projected = ref && this.projected.get(doc)?.get(ref);
    return projected ? this.slots(projected) : undefined;
  }

  private methodIterator(doc: Doc, node: SyntaxNode, scope: Scope): Slots | undefined {
    const receiver = node.childForFieldName('operand');
    const member = node.childForFieldName('field');
    const { model, indexes } = this.ctx;
    if (!model || !scope.parent || receiver?.type !== 'identifier' || !member) return undefined;
    const { row, column } = receiver.startPosition;
    const ref = findReceiverTypeBinding(scope.parent, receiver.text, indexes, {
      purpose: 'value',
      position: { startLine: row + 1, startCol: column },
    });
    if (!ref) return undefined;
    const method = goMethodValue(ref, member.text, doc.parsed.filePath, indexes, model);
    if (!method?.declarationRange) return undefined;
    const source = this.ctx.declaration(method.filePath);
    if (!source) return undefined;
    const declaration = findNodeAtRange(source.root, method.declarationRange);
    return declaration?.type === 'method_declaration'
      ? this.iterator(declaration, source)
      : undefined;
  }

  private operand(doc: Doc, node: SyntaxNode, scope: Scope): Slots | undefined {
    if (node.hasError || node.isMissing) return undefined;
    if (node.type === 'int_literal') return { types: ['int'], doc };
    if (node.type === 'rune_literal') return { types: ['rune'], doc };
    if (node.type === 'raw_string_literal' || node.type === 'interpreted_string_literal')
      return { types: ['int', 'rune'], doc };
    if (node.type === 'identifier') {
      const local = this.localOperand(doc, node, scope);
      if (local) return local;
    }
    if (node.type === 'func_literal') return this.slots({ node, doc });
    if (node.type === 'selector_expression')
      return this.methodIterator(doc, node, scope) ?? this.namedOperand(doc, node);
    if (node.type === 'composite_literal') {
      const type = node.childForFieldName('type');
      return type ? this.slots({ node: type, doc }) : undefined;
    }
    if (node.type === 'type_conversion_expression') {
      const type = node.childForFieldName('type');
      return type ? this.slots({ node: type, doc }) : undefined;
    }
    return this.namedOperand(doc, node);
  }

  private conversionSlots(doc: Doc, name: SyntaxNode, declaration?: Written): Slots | undefined {
    if (!declaration) {
      if (name.type !== 'identifier') return undefined;
      if (name.text === 'string') return { types: ['int', 'rune'], doc };
      return integers.has(name.text) ? { types: [name.text], doc } : undefined;
    }
    const type = declaration.node.childForFieldName('type');
    if (!type) return undefined;
    const written = { node: type, doc: declaration.doc };
    const base = this.underlying(written);
    // Ranging over a typed integer preserves the named operand type.
    if (base?.node.type === 'type_identifier' && integers.has(base.node.text)) {
      return { types: [name], doc };
    }
    return this.slots(written);
  }

  private namedOperand(doc: Doc, node: SyntaxNode): Slots | undefined {
    const call = node.type === 'call_expression';
    const name = call ? node.childForFieldName('function') : node;
    if (!name || (name.type !== 'identifier' && name.type !== 'selector_expression'))
      return undefined;
    const decl = this.declaration(doc, name, call);
    if (call && name.text === 'make' && decl === undefined) {
      const type = node.childForFieldName('arguments')?.firstNamedChild;
      return type ? this.slots({ node: type, doc }) : undefined;
    }
    if (call && (!decl || decl.node.type === 'type_spec' || decl.node.type === 'type_alias')) {
      const args = node
        .childForFieldName('arguments')
        ?.namedChildren.filter((child) => !child.isExtra);
      return decl !== null && args?.length === 1
        ? this.conversionSlots(doc, name, decl)
        : undefined;
    }
    if (!decl) return undefined;
    const type = call
      ? decl.node.childForFieldName('result')
      : (decl.node.childForFieldName('type') ?? decl.node);
    return type ? this.slots({ node: type, doc: decl.doc }) : undefined;
  }

  bind(doc: Doc, scope: Scope, clause: SyntaxNode): void {
    const left = clause.childForFieldName('left');
    const right = clause.childForFieldName('right');
    if (clause.hasError || !left || !right || !clause.children.some((c) => c.type === ':=')) return;
    const values = this.operand(doc, right, scope);
    const names = left.namedChildren.filter((c) => c.type !== 'comment');
    if (!values || names.length > values.types.length) return;
    const types = scope.typeBindings as Map<string, TypeRef>;
    const projected = this.projected.get(doc) ?? new Map<TypeRef, Written>();
    this.projected.set(doc, projected);
    names.forEach((name, i) => {
      if (name.type !== 'identifier' || name.text === '_') return;
      const slot = values.types[i];
      // An implicit index or rune always has the universe type. Looking up
      // that spelling in a package that redeclares it would add false methods.
      if (
        typeof slot === 'string' &&
        lookupNameClaim(scope.id, slot, this.ctx.indexes, {
          purpose: 'type',
          position: { startLine: name.startPosition.row + 1, startCol: name.startPosition.column },
        }).status !== 'absent'
      )
        return;
      const ref: TypeRef =
        typeof slot === 'string'
          ? { rawName: slot, declaredAtScope: scope.id, source: 'annotation' }
          : this.writtenBinding(values.doc, slot);
      types.set(name.text, ref);
      if (typeof slot !== 'string') projected.set(ref, { node: slot, doc: values.doc });
    });
  }
}
