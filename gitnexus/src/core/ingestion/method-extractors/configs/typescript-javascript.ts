// gitnexus/src/core/ingestion/method-extractors/configs/typescript-javascript.ts
// Verified against tree-sitter-typescript ^0.23.2, tree-sitter-javascript ^0.23.0

import { SupportedLanguages } from 'gitnexus-shared';
import type {
  MethodExtractionConfig,
  ParameterInfo,
  MethodVisibility,
} from '../../method-types.js';
import { extractSimpleTypeName } from '../../type-extractors/shared.js';
import { classNameAnchor } from '../../class-extractors/configs/typescript-javascript.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { memoizeDeclarationFact } from '../declaration-facts.js';
import {
  callableFieldSignature,
  closureFieldInitializer,
  hasMethodModifier,
  isClassField,
} from '../../languages/typescript/callable-fields.js';
import {
  methodPropertyName,
  primitiveInitializerType,
} from '../../languages/typescript/identifiers.js';
import { declaredSymbolKey } from '../../languages/typescript/index-values.js';
import { callableKinds } from '../../languages/typescript/default-factory.js';
import { callableFlowName } from '../../languages/typescript/unbound-callables.js';

// ---------------------------------------------------------------------------
// TS/JS helpers
// ---------------------------------------------------------------------------

const VISIBILITY_KEYWORDS = new Set<MethodVisibility>(['public', 'private', 'protected']);

function typedParameterInfo(param: SyntaxNode): ParameterInfo | undefined {
  const pattern = param.childForFieldName('pattern');
  const required = param.type === 'required_parameter';
  // A TypeScript `this` parameter constrains the receiver and consumes no argument.
  if (!pattern || (required && pattern.type === 'this')) return;
  // The TypeScript grammar can wrap a rest pattern in a required parameter.
  const nestedRest = required && pattern.type === 'rest_pattern';
  const name = nestedRest ? pattern.firstNamedChild : pattern;
  if (!name) return;
  const typeNode = param.childForFieldName('type')?.firstNamedChild;
  const rawType = typeNode?.text?.trim() ?? null;
  const initializer = required ? param.childForFieldName('value') : null;
  return {
    name: name.text,
    type: typeNode
      ? (extractSimpleTypeName(typeNode) ?? rawType)
      : (primitiveInitializerType(initializer) ?? null),
    rawType,
    isOptional: param.type === 'optional_parameter' || !!initializer,
    isVariadic: nestedRest,
  };
}

function untypedParameterInfo(param: SyntaxNode): ParameterInfo | undefined {
  let name: SyntaxNode | null;
  switch (param.type) {
    case 'identifier':
    case 'undefined':
    case 'object_pattern':
    case 'array_pattern':
      name = param;
      break;
    case 'assignment_pattern':
      name = param.childForFieldName('left');
      break;
    case 'rest_pattern':
      name = param.firstNamedChild;
      break;
    default:
      return;
  }
  if (!name) return;
  return {
    name: name.text,
    type: null,
    rawType: null,
    isOptional: param.type === 'assignment_pattern',
    isVariadic: param.type === 'rest_pattern',
  };
}

function extractTsJsParameters(node: SyntaxNode): ParameterInfo[] {
  const paramList = node.childForFieldName('parameters');
  if (!paramList) {
    const single = node.childForFieldName('parameter');
    return single ? [{ name: single.text, type: null, isOptional: false, isVariadic: false }] : [];
  }
  const params: ParameterInfo[] = [];
  let requiredPrefix = 0;
  for (const param of paramList.namedChildren) {
    const typedParameter =
      param.type === 'required_parameter' || param.type === 'optional_parameter';
    const info = typedParameter ? typedParameterInfo(param) : untypedParameterInfo(param);
    if (!info) continue;
    params.push(info);
    if (typedParameter && !info.isOptional && !info.isVariadic) requiredPrefix = params.length;
  }
  // Graph metadata omits null types. Preserve each unknown slot preceding a
  // typed parameter so an annotation never moves onto another formal.
  let typed = false;
  for (let i = params.length - 1; i >= 0; i--) {
    const param = params[i];
    // A typed default before a required parameter accepts undefined but
    // still occupies an argument position. Rest parameters add no minimum.
    if (i < requiredPrefix && param.isOptional) {
      param.isOptional = false;
      const type = param.rawType ?? param.type;
      if (type) param.rawType = '(' + type + ') | undefined';
    }
    if (param.type !== null) typed = true;
    else if (typed) param.type = '';
  }
  return params;
}

/** Regex to extract @returns or @return from JSDoc comments: `@returns {Type}` */
const JSDOC_RETURN_RE = /@returns?\s*\{([^}]+)\}/;

/**
 * Minimal sanitization for JSDoc return types — preserves generic wrappers
 * (e.g. `Promise<User>`) so that extractReturnTypeName in call-processor
 * can apply WRAPPER_GENERICS unwrapping. Only strips JSDoc-specific syntax markers.
 */
function sanitizeJsDocReturnType(raw: string): string | undefined {
  let type = raw.trim();
  // Strip JSDoc nullable/non-nullable prefixes: ?User → User, !User → User
  if (type.startsWith('?') || type.startsWith('!')) type = type.slice(1);
  // Strip module: prefix — module:models.User → models.User
  if (type.startsWith('module:')) type = type.slice(7);
  // Reject unions (ambiguous)
  if (type.includes('|')) return undefined;
  if (!type) return undefined;
  return type;
}

/**
 * Walk backwards through preceding siblings looking for a JSDoc comment containing
 * `@returns {Type}` or `@return {Type}`. Stops at the first non-comment named node
 * (excluding decorators, which precede methods in TS/JS).
 */
function extractJsDocReturnType(node: SyntaxNode): string | undefined {
  let sibling = node.previousSibling;
  while (sibling) {
    if (sibling.type === 'comment') {
      const match = JSDOC_RETURN_RE.exec(sibling.text);
      if (match) return sanitizeJsDocReturnType(match[1]);
    } else if (sibling.isNamed && sibling.type !== 'decorator') break;
    sibling = sibling.previousSibling;
  }
  return undefined;
}

/**
 * Extract return type from return_type field, unwrapping type_annotation.
 * Falls back to JSDoc `@returns {Type}` when the AST has no return type annotation.
 *
 * tree-sitter-typescript uses `return_type` as the field name (not `type` like JVM).
 * The return_type field points to a type_annotation node that must be unwrapped.
 */
function extractTsJsReturnType(node: SyntaxNode): string | undefined {
  const returnType = node.childForFieldName('return_type');
  if (returnType) {
    if (returnType.type === 'type_annotation') {
      const inner = returnType.firstNamedChild;
      if (inner) return inner.text?.trim();
    }
    return returnType.text?.trim();
  }
  // AST has no return type annotation — try JSDoc fallback
  return extractJsDocReturnType(node);
}

/**
 * Extract visibility from accessibility_modifier or #private name.
 *
 * tree-sitter-typescript emits accessibility_modifier as a named child of method nodes
 * (not as a modifiers wrapper like JVM). Pass 1 scans for that child; pass 2 checks for
 * ES2022 private_property_identifier (#name). Default: public.
 */
function extractTsJsVisibility(node: SyntaxNode): MethodVisibility {
  // Pass 1: check for accessibility_modifier named child (TS-specific)
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child && child.type === 'accessibility_modifier') {
      const t = child.text.trim();
      if (VISIBILITY_KEYWORDS.has(t as MethodVisibility)) return t as MethodVisibility;
    }
  }
  // Pass 2: ES2022 private methods (#name) are inherently private
  const nameNode = node.childForFieldName('name') ?? node.childForFieldName('property');
  if (nameNode && nameNode.type === 'private_property_identifier') return 'private';
  // No accessibility_modifier found — default to public.
  // Note: tree-sitter-typescript does not wrap modifiers in a 'modifiers' node
  // (unlike JVM), so there is no wrapper to scan.
  return 'public';
}

/**
 * Extract decorator names, prefixed with '@'.
 *
 * In tree-sitter-typescript, decorators are **siblings** of the method_definition in the
 * class_body — they are NOT children of the method node. We find them by walking backwards
 * from the method node through its preceding siblings in the parent body.
 */
function extractTsJsDecorators(node: SyntaxNode): string[] {
  const decorators: string[] = [];
  // Walk backwards via previousNamedSibling to collect consecutive decorator siblings.
  // This avoids the O(N) index-finding scan through the parent's children.
  let sibling = node.previousNamedSibling;
  while (sibling && sibling.type === 'decorator') {
    const name = extractDecoratorName(sibling);
    if (name) decorators.unshift(name);
    sibling = sibling.previousNamedSibling;
  }
  return decorators;
}

function extractDecoratorName(decorator: SyntaxNode): string | undefined {
  const expr = decorator.firstNamedChild;
  if (!expr) return undefined;
  if (expr.type === 'call_expression') {
    const fn = expr.childForFieldName('function');
    return fn ? '@' + fn.text : undefined;
  }
  if (expr.type === 'identifier') return '@' + expr.text;
  if (expr.type === 'member_expression') return '@' + expr.text;
  return undefined;
}

function fieldSignature(node: SyntaxNode): SyntaxNode | undefined {
  const initializer = closureFieldInitializer(node);
  if (!initializer) return node;
  return node.type === 'field_definition' ? initializer : callableFieldSignature(node, initializer);
}

const parameters = memoizeDeclarationFact(extractTsJsParameters);

// TS and JS share the same config base. TS-only node types (abstract_class_declaration,
// interface_declaration, abstract_method_signature, method_signature, interface_body) are
// included because the JS grammar never produces these nodes — they are harmless no-ops.
// This mirrors the field extractor's typescript-javascript.ts shared pattern.
//
// TypeScript adds object type aliases below so overloads share one owner.
const shared: Omit<MethodExtractionConfig, 'language'> = {
  typeDeclarationNodes: [
    'class',
    'class_declaration',
    'abstract_class_declaration',
    'interface_declaration',
  ],
  // Note: TS constructors are method_definition nodes (name = 'constructor'), so no
  // explicit constructor_declaration entry is needed (unlike JVM/C# configs).
  // Known gaps:
  //   - call_signature and construct_signature (e.g., interface Fn { (x: string): void; })
  //     are not extracted — they have no name field and are uncommon in practice.
  //   - declare module / declare global augmentations — methods inside ambient_module_declaration
  //     wrappers are not surfaced because the top-level walker doesn't descend into them.
  methodNodeTypes: [
    'method_definition',
    'method_signature',
    'abstract_method_signature',
    'public_field_definition',
    'field_definition',
    'function_declaration',
    'generator_function_declaration',
    'function_signature',
    ...callableKinds,
  ],
  bodyNodeTypes: ['class_body', 'interface_body'],

  // Static and instance methods on a bound class can share the same signature.
  extractOwnerName(node) {
    return classNameAnchor(node)?.text;
  },
  extractLiteralName(node, filePath) {
    if (!isClassField(node)) {
      const key = node.childForFieldName('name');
      return (
        methodPropertyName(key, filePath) ??
        (declaredSymbolKey(key) !== undefined ? key?.text : undefined)
      );
    }
    if (!closureFieldInitializer(node)) return;
    const key = node.childForFieldName('name') ?? node.childForFieldName('property');
    return (
      methodPropertyName(key, filePath) ??
      (key?.type === 'computed_property_name' ? undefined : key?.text)
    );
  },
  extractName(node) {
    if (callableKinds.has(node.type)) return callableFlowName(node);
    // A non-callable field or an unknown computed key has no method name.
    if (isClassField(node)) return;
    const key = node.childForFieldName('name');
    return key?.type === 'computed_property_name' ? undefined : key?.text;
  },
  extractGraphIdSuffix(node) {
    return isClassField(node) || callableKinds.has(node.type) ? '' : undefined;
  },
  signatureNode: fieldSignature,
  extractReturnType(node, signature = fieldSignature(node)) {
    if (!signature) return;
    return (
      extractTsJsReturnType(signature) ??
      (signature === node ? undefined : extractJsDocReturnType(node))
    );
  },
  extractParameters(node) {
    // The declaration itself is also read for position-qualified IDs during rename.
    if (!isClassField(node)) return parameters(node);
    return parameters(fieldSignature(node) ?? closureFieldInitializer(node) ?? node);
  },

  extractVisibility: extractTsJsVisibility,

  isStatic(node) {
    return hasMethodModifier(node, 'static');
  },

  isAbstract(node, ownerNode) {
    // Explicit abstract keyword on the method itself
    if (hasMethodModifier(node, 'abstract')) return true;
    // Interface methods are implicitly abstract — TS interfaces never have method bodies
    // (unlike Java default methods), so no !body check needed
    if (ownerNode.type === 'interface_declaration') return true;
    return false;
  },

  isFinal(_node) {
    return false; // TS/JS has no final/sealed methods
  },

  extractAnnotations: extractTsJsDecorators,

  isAsync(node) {
    return hasMethodModifier(closureFieldInitializer(node) ?? node, 'async');
  },

  isOverride(node) {
    return hasMethodModifier(node, 'override_modifier');
  },
};

export const typescriptMethodConfig: MethodExtractionConfig = {
  ...shared,
  typeDeclarationNodes: [...shared.typeDeclarationNodes, 'type_alias_declaration'],
  bodyNodeTypes: [...shared.bodyNodeTypes, 'object_type'],
  language: SupportedLanguages.TypeScript,
};

export const javascriptMethodConfig: MethodExtractionConfig = {
  ...shared,
  language: SupportedLanguages.JavaScript,
};
