// gitnexus/src/core/ingestion/method-extractors/configs/swift.ts
// Verified against tree-sitter-swift 0.7.x

import { SupportedLanguages } from 'gitnexus-shared';
import type {
  MethodExtractionConfig,
  ParameterInfo,
  MethodVisibility,
} from '../../method-types.js';
import { findVisibility, hasKeyword, hasModifier } from '../../field-extractors/configs/helpers.js';
import { extractSimpleTypeName } from '../../type-extractors/shared.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { declarationParameterTypes, memoizeDeclarationFact } from '../declaration-facts.js';
import {
  hasSwiftDefault,
  isVariadicParameter,
  swiftExternalParameterLabel,
} from '../../languages/swift/parameter-shape.js';

// ---------------------------------------------------------------------------
// Swift helpers
// ---------------------------------------------------------------------------

const SWIFT_VIS = new Set<MethodVisibility>([
  'public',
  'private',
  'fileprivate',
  'internal',
  'open',
]);

/**
 * Extract the method name from a function_declaration or protocol_function_declaration.
 *
 * In tree-sitter-swift, the name is stored in a `simple_identifier` child
 * (not a 'name' field) on both function_declaration and protocol_function_declaration.
 */
function extractSwiftName(node: SyntaxNode): string | undefined {
  // Try field-based name first
  const nameField = node.childForFieldName('name');
  if (nameField) return nameField.text;

  // Walk named children for simple_identifier (the function name)
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child?.type === 'simple_identifier') return child.text;
  }
  return undefined;
}

/**
 * Extract the return type from a Swift function declaration.
 *
 * In tree-sitter-swift, the return type appears in a `type_annotation` child
 * that follows the parameter list (after `->` in source). It may also appear
 * as a direct type child (user_type, optional_type, tuple_type, array_type).
 */
function extractSwiftReturnType(node: SyntaxNode): string | undefined {
  // Look for the return type — typically the last type_annotation or a type node
  // that appears after the parameter list.
  // tree-sitter-swift places the return type inside a type child after '->'
  let seenParams = false;
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (!child) continue;
    if (child.type === 'parameter') {
      seenParams = true;
      continue;
    }
    // The parameter list may be unnamed children; track when we pass ')'
    if (seenParams || child.type === 'type_annotation') {
      if (child.type === 'type_annotation') {
        const inner = child.firstNamedChild;
        if (inner) return inner.text?.trim();
      }
      if (
        child.type === 'user_type' ||
        child.type === 'optional_type' ||
        child.type === 'tuple_type' ||
        child.type === 'array_type' ||
        child.type === 'dictionary_type' ||
        child.type === 'function_type'
      ) {
        return child.text?.trim();
      }
    }
  }

  // Fallback: scan all children (named + unnamed) for '->' then grab the next named child
  let seenArrow = false;
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child) continue;
    if (!child.isNamed && child.text.trim() === '->') {
      seenArrow = true;
      continue;
    }
    if (seenArrow && child.isNamed) {
      return child.text?.trim();
    }
  }

  return undefined;
}

/**
 * Extract parameters from a Swift function declaration.
 *
 * In tree-sitter-swift, parameters are `parameter` named children directly on
 * the function_declaration node. Each parameter has:
 *   - An external name (label) and/or internal name as simple_identifier children
 *   - A type_annotation child containing the type
 *   - An optional default value after '='
 *   - A possible `...` for variadic parameters
 */
function extractSwiftParameters(node: SyntaxNode): ParameterInfo[] {
  const params: ParameterInfo[] = [];

  // In tree-sitter-swift, parameters are direct children of function_declaration.
  // Default value tokens ('=', literal) are siblings of the parameter node at the
  // function_declaration level, not children of the parameter node.
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child?.isNamed || child.type !== 'parameter') continue;

    // Extract parameter name — the last simple_identifier is the internal name
    let paramName: string | undefined;
    for (let j = 0; j < child.namedChildCount; j++) {
      const part = child.namedChild(j);
      if (part?.type === 'simple_identifier') {
        paramName = part.text;
      }
    }
    if (!paramName) continue;

    // Extract type — tree-sitter-swift uses user_type (not type_annotation)
    let typeName: string | null = null;
    let rawTypeName: string | null = null;
    for (let j = 0; j < child.namedChildCount; j++) {
      const part = child.namedChild(j);
      if (part?.type === 'user_type' || part?.type === 'type_annotation') {
        rawTypeName = part.text?.trim() ?? null;
        const inner = part.firstNamedChild;
        if (inner) {
          typeName = extractSimpleTypeName(inner) ?? inner.text?.trim() ?? null;
        } else {
          typeName = rawTypeName;
        }
        break;
      }
      // Handle built-in types (array_type, dictionary_type, optional_type, tuple_type)
      if (part?.type.endsWith('_type') && part.type !== 'simple_identifier') {
        rawTypeName = part.text?.trim() ?? null;
        typeName = extractSimpleTypeName(part) ?? rawTypeName;
        break;
      }
    }

    params.push({
      name: paramName,
      type: typeName,
      rawType: rawTypeName,
      isOptional: hasSwiftDefault(child),
      isVariadic: isVariadicParameter(child),
    });
  }

  return params;
}

/**
 * Check if a method is inside a protocol.
 *
 * A protocol_function_declaration is always abstract. For function_declaration
 * inside a protocol_body (if it appears there), it's also abstract when it has
 * no body.
 */
function isSwiftAbstract(node: SyntaxNode, ownerNode: SyntaxNode): boolean {
  // protocol_function_declaration nodes are inherently abstract
  if (node.type === 'protocol_function_declaration') return true;

  // function_declaration inside a protocol is abstract if it has no body
  if (ownerNode.type === 'protocol_declaration') {
    const body = node.childForFieldName('body');
    if (!body) {
      // Also check for function_body named child
      for (let i = 0; i < node.namedChildCount; i++) {
        const child = node.namedChild(i);
        if (child?.type === 'function_body') return false;
      }
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Collect attribute nodes from a Swift function declaration.
 *
 * In tree-sitter-swift, attributes appear as `attribute` named children
 * directly on the function_declaration node, or inside a `modifiers` wrapper.
 * Each attribute node text starts with '@'.
 */
function extractSwiftAnnotations(node: SyntaxNode): string[] {
  const annotations: string[] = [];

  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (!child) continue;

    if (child.type === 'attribute') {
      const text = child.text?.trim();
      if (text) {
        // Normalize: strip arguments, keep just the name
        // e.g. "@objc(myMethod)" -> "@objc", "@available(iOS 13, *)" -> "@available"
        const match = text.match(/^@(\w+)/);
        if (match) {
          annotations.push('@' + match[1]);
        } else {
          annotations.push(text);
        }
      }
    }

    // Also check inside modifiers wrapper
    if (child.type === 'modifiers') {
      for (let j = 0; j < child.namedChildCount; j++) {
        const mod = child.namedChild(j);
        if (mod?.type === 'attribute') {
          const text = mod.text?.trim();
          if (text) {
            const match = text.match(/^@(\w+)/);
            if (match) {
              annotations.push('@' + match[1]);
            } else {
              annotations.push(text);
            }
          }
        }
      }
    }
  }

  return annotations;
}

// ---------------------------------------------------------------------------
// Swift config
// ---------------------------------------------------------------------------

const parametersOf = memoizeDeclarationFact(extractSwiftParameters);
const returnTypeOf = memoizeDeclarationFact(extractSwiftReturnType);
const nameOf = memoizeDeclarationFact(extractSwiftName);

// The worker uses the same suffix for a declaration and for its outgoing calls.
// Refine colliding IDs by labels, results and finally the full parameter types.
const fileSuffixes = new WeakMap<object, ReadonlyMap<number, string>>();

function parameterSuffix(node: SyntaxNode): string {
  const parameters = parametersOf(node);
  const types = declarationParameterTypes(parameters);
  const typeTag = types.length ? `~${types.join(',')}` : '';
  return `#${parameters.length}${typeTag}`;
}

function groupSwiftOverloads(
  functions: readonly SyntaxNode[],
  keyOf: (fn: SyntaxNode) => string,
): Map<string, SyntaxNode[]> {
  const groups = new Map<string, SyntaxNode[]>();
  for (const fn of functions) {
    const tag = keyOf(fn);
    const group = groups.get(tag);
    if (group) group.push(fn);
    else groups.set(tag, [fn]);
  }
  return groups;
}

function swiftLabelGroups(functions: readonly SyntaxNode[]): Map<string, SyntaxNode[]> {
  return groupSwiftOverloads(functions, (fn) => {
    const labels = fn.namedChildren
      .filter((child) => child.type === 'parameter')
      .map(swiftExternalParameterLabel);
    return labels.length === parametersOf(fn).length &&
      !labels.includes(undefined) &&
      labels.some(Boolean)
      ? `~labels:${labels.join(',')}`
      : '';
  });
}

function recordSwiftTypeSuffixes(
  group: readonly SyntaxNode[],
  suffix: string,
  suffixes: Map<number, string>,
): void {
  if (group.length < 2) return;
  // The ordinary type tag erases generic arguments (Box<Int> and Box<String>
  // both become Box). Keep existing IDs whenever they already identify a function.
  const types = group.map((fn) =>
    parametersOf(fn)
      .map((param) => param.rawType ?? param.type ?? '')
      .join(','),
  );
  if (new Set(types).size === 1) return;
  group.forEach((fn, i) => suffixes.set(fn.id, `${suffix}~types:${types[i]}`));
}

function recordSwiftResultSuffixes(
  group: readonly SyntaxNode[],
  suffix: string,
  suffixes: Map<number, string>,
): void {
  if (group.length < 2) return;
  const results = groupSwiftOverloads(group, (fn) => returnTypeOf(fn) ?? 'Void');
  for (const [result, overloads] of results) {
    const id = results.size > 1 ? `${suffix}~returns:${result}` : suffix;
    if (results.size > 1) {
      for (const fn of overloads) suffixes.set(fn.id, id);
    }
    recordSwiftTypeSuffixes(overloads, id, suffixes);
  }
}

function recordSwiftLabelSuffixes(
  functions: readonly SyntaxNode[],
  suffix: string,
  suffixes: Map<number, string>,
): void {
  if (functions.length < 2) return;
  const labels = swiftLabelGroups(functions);
  for (const [tag, overloads] of labels) {
    const labelTag = labels.size > 1 ? tag : '';
    if (labelTag) {
      for (const fn of overloads) suffixes.set(fn.id, suffix + labelTag);
    }
    recordSwiftResultSuffixes(overloads, suffix + labelTag, suffixes);
  }
}

function topLevelSuffixes(file: SyntaxNode): ReadonlyMap<number, string> {
  const suffixes = new Map<number, string>();
  const groups = new Map<string, { suffix: string; functions: SyntaxNode[] }>();
  for (const fn of file.namedChildren) {
    if (fn.type !== 'function_declaration') continue;
    const suffix = parameterSuffix(fn);
    const key = nameOf(fn) + '\0' + suffix;
    const group = groups.get(key);
    if (group) group.functions.push(fn);
    else groups.set(key, { suffix, functions: [fn] });
  }
  for (const { suffix, functions: group } of groups.values()) {
    recordSwiftLabelSuffixes(group, suffix, suffixes);
  }
  return suffixes;
}

function swiftFreeFunctionIdSuffix(node: SyntaxNode): string | undefined {
  const file = node.parent;
  if (file?.type !== 'source_file' || node.type !== 'function_declaration') return undefined;
  // Native IDs survive fresh JS wrappers. Cache no syntax nodes beyond this pass.
  let suffixes = fileSuffixes.get(file.tree);
  if (!suffixes) {
    suffixes = topLevelSuffixes(file);
    fileSuffixes.set(file.tree, suffixes);
  }
  return suffixes.get(node.id);
}

export const swiftMethodConfig: MethodExtractionConfig = {
  language: SupportedLanguages.Swift,

  // tree-sitter-swift collapses class / struct / enum / extension / actor into a
  // single `class_declaration` node (distinguished by the `declaration_kind`
  // field) — verified by real parse. There is NO separate `enum_declaration`
  // node type, so it must NOT be listed here (it would fail the grammar-drift
  // gate). The enum's owner node is therefore already covered by
  // `class_declaration`; F79 only needed the enum BODY node added below.
  // protocol_declaration is a separate, confirmed node type.
  typeDeclarationNodes: ['class_declaration', 'protocol_declaration'],

  // function_declaration for class/struct methods, protocol_function_declaration for protocol methods
  methodNodeTypes: ['function_declaration', 'protocol_function_declaration'],

  // class_body for class/struct/extension/actor, protocol_body for protocols,
  // enum_class_body for enums (F79). Without enum_class_body the factory only
  // reached enum methods via the generic findBodies fallback, which logs a
  // dev-mode "body field type not in bodyNodeTypes" warning.
  bodyNodeTypes: ['class_body', 'protocol_body', 'enum_class_body'],

  extractName: nameOf,
  extractReturnType: returnTypeOf,
  extractParameters: parametersOf,
  extractGraphIdSuffix: swiftFreeFunctionIdSuffix,

  extractVisibility(node) {
    return findVisibility(node, SWIFT_VIS, 'internal', 'modifiers');
  },

  isStatic(node) {
    return (
      hasKeyword(node, 'static') ||
      hasKeyword(node, 'class') ||
      hasModifier(node, 'modifiers', 'static') ||
      hasModifier(node, 'modifiers', 'class')
    );
  },

  isAbstract: isSwiftAbstract,

  isFinal(node) {
    return hasKeyword(node, 'final') || hasModifier(node, 'modifiers', 'final');
  },

  isAsync(node) {
    return hasKeyword(node, 'async') || hasModifier(node, 'modifiers', 'async');
  },

  isOverride(node) {
    return hasKeyword(node, 'override') || hasModifier(node, 'modifiers', 'override');
  },

  extractAnnotations: extractSwiftAnnotations,
};
