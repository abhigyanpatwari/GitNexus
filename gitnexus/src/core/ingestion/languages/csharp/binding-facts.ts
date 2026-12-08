import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { collectModifierTexts } from '../../field-extractors/configs/helpers.js';
import type { ExtensionParameter } from './extension-facts.js';
import { csharpConfig } from '../../field-extractors/configs/csharp.js';

export interface InvocationFacts {
  partial?: boolean;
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

function typeFacts(decl: SyntaxNode): InvocationFacts {
  const bases = decl.namedChildren.find((n) => n.type === 'base_list');
  const partial = decl.children.some(
    (child) => child.type === 'partial' || (child.type === 'modifier' && child.text === 'partial'),
  );
  return {
    partial,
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
  parametersOf: (decl: SyntaxNode) => ExtensionParameter[],
): InvocationFacts | undefined {
  // An enum's underlying integer type is not an inherited member scope.
  if (nodes['@declaration.enum']) return {};
  const owner =
    nodes['@declaration.class'] ??
    nodes['@declaration.struct'] ??
    nodes['@declaration.interface'] ??
    nodes['@declaration.record'];
  if (owner) return typeFacts(owner);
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
