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
  scalarConversion?: { input: string; outputs: string[] };
  partial?: boolean;
  recordKind?: 'class' | 'struct';
  bases?: readonly string[];
  type?: string;
  static?: boolean;
  visibility?: string;
  event?: 'field' | 'custom';
  getter?: string | null;
  pointer?: readonly ExtensionParameter[];
  parameters?: ExtensionParameter[];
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

/** A non-partial class, record or struct declares its direct conversions here.
 * Keep only a single built-in input so reverse conversions can also be ruled out. */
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
  return inputs.length === 1 ? { input: inputs[0], outputs } : undefined;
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

export function captureInvocationFacts(
  nodes: Record<string, SyntaxNode>,
  parametersOf: ParametersOf,
): InvocationFacts | undefined {
  // An enum's underlying integer type is not an inherited member scope.
  if (nodes['@declaration.enum']) return {};
  const owner =
    nodes['@declaration.class'] ??
    nodes['@declaration.struct'] ??
    nodes['@declaration.interface'] ??
    nodes['@declaration.record'];
  if (owner) return typeFacts(owner, parametersOf);
  const delegate = nodes['@declaration.delegate'];
  if (delegate) return { parameters: parametersOf(delegate) };
  const decl = nodes['@declaration.property'] ?? nodes['@declaration.method'];
  if (!decl) return undefined;
  const variable = decl.namedChildren.find((n) => n.type === 'variable_declaration');
  const type = (variable ?? decl).childForFieldName('type');
  const facts: InvocationFacts = {
    static: csharpConfig.isStatic(decl),
    visibility: csharpConfig.extractVisibility(decl),
    type: type?.text,
    getter: getterVisibility(decl),
  };
  if (decl.type === 'method_declaration') facts.parameters = parametersOf(decl);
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
