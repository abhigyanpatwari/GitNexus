import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { collectModifierTexts } from '../../field-extractors/configs/helpers.js';
import type { ExtensionParameter } from './extension-facts.js';
import { csharpConfig } from '../../field-extractors/configs/csharp.js';

import {
  canonicalName,
  isCsharpNativeInteger,
  isCsharpReservedTypeKeyword,
} from './identifiers.js';

export interface InvocationFacts {
  /** A null input preserves an implicit conversion whose full signature is unknown. */
  implicitNativeInputs?: (string | null)[];
  hasImplicitConversion?: true;
  scalarConversion?: { input?: string; outputs: string[] };
  partial?: boolean;
  implicitDefaultConstructor?: true;
  readonly abstract?: true;
  recordKind?: 'class' | 'struct';
  topLevelVisibility?: 'public' | 'internal' | 'file';
  bases?: readonly string[];
  type?: string;
  static?: boolean;
  visibility?: string;
  event?: 'field' | 'custom';
  getter?: string | null;
  pointer?: readonly ExtensionParameter[];
  parameters?: ExtensionParameter[];
  constraints?: string[];
  enumMembers?: string[];
  explicitInterface?: boolean;
}

const ACCESS_MODIFIERS = new Set(['private', 'protected', 'internal', 'public']);
const PARAMETER_MODES = new Set(['in', 'ref', 'out']);

type ParametersOf = (decl: SyntaxNode) => ExtensionParameter[];

function nativeConversionInput(
  op: SyntaxNode,
  name: string,
  parametersOf: ParametersOf,
): string | null | undefined {
  const target = canonicalName(op.childForFieldName('type')?.text ?? '');
  const source = parametersOf(op)[0]?.type;
  // A conversion from the enclosing type cannot also be a conversion into it.
  if (target && target !== name && source && canonicalName(source) === name) return undefined;
  if (
    target !== name ||
    !csharpConfig.isStatic(op) ||
    csharpConfig.extractVisibility(op) !== 'public'
  )
    return null;
  return source || null;
}

function implicitNativeInputs(
  decl: SyntaxNode,
  parametersOf: ParametersOf,
): (string | null)[] | undefined {
  const name = canonicalName(decl.childForFieldName('name')?.text ?? '');
  if (!isCsharpNativeInteger(name)) return undefined;
  const body = decl.childForFieldName('body');
  return body?.namedChildren
    .filter(
      (op) =>
        op.type === 'conversion_operator_declaration' &&
        op.children.some((c) => c.text === 'implicit'),
    )
    .map((op) => nativeConversionInput(op, name, parametersOf))
    .filter((input) => input !== undefined);
}

/** A class gets an implicit constructor only in the absence of instance constructors.
 * A struct keeps one alongside parameterized overloads, but an explicit parameterless
 * constructor supplies the sole target for new S(). The expression default(S) always
 * produces the zero-initialized value without calling a constructor. */
function hasImplicitDefaultConstructor(decl: SyntaxNode): boolean {
  const record = decl.type === 'record_declaration';
  const struct =
    decl.type === 'struct_declaration' ||
    (record && decl.children.some((c) => c.type === 'struct'));
  if ((!struct && !record && decl.type !== 'class_declaration') || decl.hasError) return false;
  const modifiers = collectModifierTexts(decl);
  if (modifiers.has('abstract') || modifiers.has('static')) return false;
  const suppressesDefault = (parameters: SyntaxNode | null | undefined) =>
    !struct || !parameters?.namedChildren.some((node) => node.type !== 'comment');
  const primary = decl.namedChildren.find((node) => node.type === 'parameter_list');
  if (primary && suppressesDefault(primary)) return false;
  const body = decl.childForFieldName('body');
  if (!body) return record;
  return !body.namedChildren.some(
    (node) =>
      node.type.startsWith('preproc_') ||
      (node.type === 'constructor_declaration' &&
        !collectModifierTexts(node).has('static') &&
        suppressesDefault(node.childForFieldName('parameters'))),
  );
}

/** Whether a type is declared in a namespace or in the file, not inside another type. */
export function isTopLevelType(decl: SyntaxNode): boolean {
  const parent = decl.parent;
  return (
    parent?.type === 'compilation_unit' ||
    parent?.type === 'file_scoped_namespace_declaration' ||
    parent?.parent?.type === 'namespace_declaration'
  );
}

function topLevelVisibility(decl: SyntaxNode): InvocationFacts['topLevelVisibility'] {
  if (!isTopLevelType(decl)) return undefined;
  const modifiers = collectModifierTexts(decl);
  if (modifiers.has('file')) return 'file';
  return modifiers.has('public') ? 'public' : 'internal';
}

/** Preserve known outputs even on types with no inbound conversion.
 * Reverse overload checks still require exactly one built-in input. */
function scalarConversion(
  decl: SyntaxNode,
  parametersOf: ParametersOf,
): InvocationFacts['scalarConversion'] {
  if (
    !['class_declaration', 'record_declaration', 'struct_declaration'].includes(decl.type) ||
    decl.namedChildren.some((n) => n.type === 'type_parameter_list')
  )
    return;
  const name = canonicalName(decl.childForFieldName('name')?.text ?? '');
  const inputs: string[] = [];
  const outputs: string[] = [];
  for (const op of decl.childForFieldName('body')?.namedChildren ?? []) {
    if (
      op.type !== 'conversion_operator_declaration' ||
      !op.children.some((c) => c.text === 'implicit')
    )
      continue;
    const target = op.childForFieldName('type')?.text ?? '';
    const params = parametersOf(op);
    const source = params[0]?.type;
    if (
      params.length !== 1 ||
      !source ||
      params[0].mode ||
      !csharpConfig.isStatic(op) ||
      csharpConfig.extractVisibility(op) !== 'public'
    )
      return;
    if (canonicalName(target) === name && isCsharpReservedTypeKeyword(source)) inputs.push(source);
    else if (canonicalName(source) === name && isCsharpReservedTypeKeyword(target))
      outputs.push(target);
    else return;
  }
  return { input: inputs.length === 1 ? inputs[0] : undefined, outputs };
}

function typeFacts(decl: SyntaxNode, parametersOf: ParametersOf): InvocationFacts {
  const bases = decl.namedChildren.find((n) => n.type === 'base_list');
  const partial = decl.children.some(
    (child) => child.type === 'partial' || (child.type === 'modifier' && child.text === 'partial'),
  );
  const inputs = implicitNativeInputs(decl, parametersOf);
  const hasImplicitConversion = decl
    .childForFieldName('body')
    ?.namedChildren.some(
      (member) =>
        member.type === 'conversion_operator_declaration' &&
        member.children.some((token) => token.text === 'implicit'),
    );
  return {
    partial,
    ...(hasImplicitConversion && { hasImplicitConversion: true }),
    ...(hasImplicitConversion &&
      !partial && { scalarConversion: scalarConversion(decl, parametersOf) }),
    ...(partial && collectModifierTexts(decl).has('abstract') && { abstract: true }),
    topLevelVisibility: topLevelVisibility(decl),
    ...(decl.namedChildren.some((node) => node.type === 'type_parameter_list') && {
      constraints: csharpMethodConstraints(decl),
    }),
    static: csharpConfig.isStatic(decl),
    ...(hasImplicitDefaultConstructor(decl) && { implicitDefaultConstructor: true }),
    ...(decl.type === 'record_declaration' && {
      recordKind: decl.children.some((node) => node.type === 'struct')
        ? ('struct' as const)
        : ('class' as const),
    }),
    implicitNativeInputs: inputs,
    visibility: inputs ? csharpConfig.extractVisibility(decl) : undefined,
    bases: bases?.namedChildren
      .filter((n) => n.type !== 'comment' && n.type !== 'argument_list')
      .map((n) =>
        n.type === 'primary_constructor_base_type' ? (n.firstNamedChild?.text ?? n.text) : n.text,
      ),
  };
}

function getterVisibility(property: SyntaxNode): string | null | undefined {
  const list = property.childForFieldName('accessors');
  if (property.type !== 'property_declaration' || !list) return undefined;
  const getter = list.namedChildren.find((n) => n.childForFieldName('name')?.type === 'get');
  if (!getter) return null;
  return collectModifierTexts(getter).size ? csharpConfig.extractVisibility(getter) : undefined;
}

export function csharpMethodConstraints(method: SyntaxNode): string[] {
  return method.namedChildren
    .filter((child) => child.type === 'type_parameter_constraints_clause')
    .map((child) => child.text.replace(/\s+/gu, ''));
}

export function captureInvocationFacts(
  nodes: Record<string, SyntaxNode>,
  parametersOf: ParametersOf,
): InvocationFacts | undefined {
  // An enum's underlying integer type is not an inherited member scope.
  const enumeration = nodes['@declaration.enum'];
  if (enumeration)
    return {
      topLevelVisibility: topLevelVisibility(enumeration),
      enumMembers: enumeration
        .childForFieldName('body')
        ?.namedChildren.flatMap((member) => member.childForFieldName('name')?.text ?? []),
    };
  const owner =
    nodes['@declaration.class'] ??
    nodes['@declaration.struct'] ??
    nodes['@declaration.interface'] ??
    nodes['@declaration.record'];
  if (owner) return typeFacts(owner, parametersOf);
  const delegate = nodes['@declaration.delegate'];
  if (delegate) return { parameters: parametersOf(delegate) };
  const decl =
    nodes['@declaration.property'] ??
    nodes['@declaration.method'] ??
    nodes['@declaration.constructor'];
  if (!decl) return undefined;
  const variable = decl.namedChildren.find((n) => n.type === 'variable_declaration');
  const type = (variable ?? decl).childForFieldName('type');
  const facts: InvocationFacts = {
    static: csharpConfig.isStatic(decl),
    visibility: csharpConfig.extractVisibility(decl),
    type: type?.text,
    getter: getterVisibility(decl),
  };
  if (decl.type === 'constructor_declaration') facts.parameters = parametersOf(decl);
  if (decl.type === 'method_declaration') {
    facts.parameters = parametersOf(decl);
    if (decl.childForFieldName('type_parameters'))
      facts.constraints = csharpMethodConstraints(decl);
  }
  if (
    decl.parent?.parent?.type === 'interface_declaration' &&
    ![...collectModifierTexts(decl)].some((m) => ACCESS_MODIFIERS.has(m))
  )
    facts.visibility = 'public';
  if (decl.namedChildren.some((n) => n.type === 'explicit_interface_specifier'))
    facts.explicitInterface = true;
  if (decl.type === 'event_field_declaration') facts.event = 'field';
  if (decl.type === 'event_declaration') facts.event = 'custom';
  if (type?.type === 'function_pointer_type')
    facts.pointer = type.namedChildren
      .filter((n) => n.type === 'function_pointer_parameter')
      .map((n) => ({
        type: n.childForFieldName('type')?.text ?? '',
        name: '',
        mode: n.children.find((child) => PARAMETER_MODES.has(child.type))?.type,
        optional: false,
        variadic: false,
      }));
  return facts;
}
