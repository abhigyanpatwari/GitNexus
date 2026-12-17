import type { Capture, CaptureMatch, NodeLabel, ParsedFile } from 'gitnexus-shared';
import { EdgeConfidence, SupportedLanguages } from 'gitnexus-shared';
import type Parser from 'tree-sitter';
import { generateId } from '../../../../lib/utils.js';
import type {
  ProviderSemanticGraph,
  ProviderSemanticNode,
  ProviderSemanticRelationship,
  ProviderSemanticSymbol,
} from '../../language-provider.js';
import { nodeToCapture, walkNamedTree, type SyntaxNode } from '../../utils/ast-helpers.js';

export const OBJECTIVE_C_PROVIDER_VERSION = '0.1.13';
export const OBJECTIVE_C_GRAMMAR_PACKAGE = 'tree-sitter-objc';
export const OBJECTIVE_C_GRAMMAR_VERSION = '3.0.2';

export type ObjCMethodKind = '-' | '+';
export type ObjCContainerKind = 'class' | 'protocol' | 'category' | 'extension';

export interface ObjCTypeInfo {
  readonly kind: 'class' | 'protocol' | 'dynamic' | 'class-object' | 'unknown';
  readonly name?: string;
  readonly raw: string;
}

export interface ObjCContainerFact {
  readonly kind: ObjCContainerKind;
  readonly declarationRole: 'interface' | 'implementation';
  readonly name: string;
  readonly qualifiedName: string;
  readonly nodeId: string;
  readonly label: 'Class' | 'Protocol' | 'Category';
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly superclass?: string;
  readonly protocols: readonly string[];
  readonly hostClass?: string;
  readonly categoryName?: string;
}

export interface ObjCMethodFact {
  readonly name: string;
  readonly selector: string;
  readonly methodKind: ObjCMethodKind;
  readonly ownerQualifiedName: string;
  readonly ownerName: string;
  readonly ownerKind: ObjCContainerKind;
  readonly hostClass?: string;
  readonly qualifiedName: string;
  readonly nodeId: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly declarationRole: 'declaration' | 'implementation';
  readonly returnType?: string;
  readonly parameterTypes: readonly string[];
  readonly parameterNames: readonly string[];
}

export interface ObjCMemberFact {
  readonly kind: 'property' | 'ivar';
  readonly name: string;
  readonly qualifiedName: string;
  readonly nodeId: string;
  readonly ownerQualifiedName: string;
  readonly ownerName: string;
  readonly ownerKind: ObjCContainerKind;
  readonly ownerLabel: 'Class' | 'Protocol' | 'Category';
  readonly hostClass?: string;
  readonly declaredType?: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly accessors?: {
    readonly getter: string;
    readonly setter?: string;
    readonly custom: boolean;
    readonly methodKind: ObjCMethodKind;
  };
}

export interface ObjCMemberAccessFact extends ObjCMessageFact {
  readonly accessKind: 'property' | 'ivar';
}

export interface ObjCPropertyImplementationFact {
  readonly ownerQualifiedName: string;
  readonly property: string;
  readonly ivar?: string;
  readonly dynamic: boolean;
}

export interface ObjCFunctionFact {
  readonly name: string;
  readonly linkage: 'external' | 'internal';
  readonly qualifiedName: string;
  readonly nodeId: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly returnType?: string;
  readonly parameterTypes: readonly string[];
}

export interface ObjCImportFact {
  readonly kind: 'import' | 'include' | 'module';
  readonly raw: string;
  readonly targetRaw: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly endLine: number;
}

export interface ObjCMessageFact {
  readonly selector: string;
  readonly receiverText: string;
  readonly receiverKind:
    | 'self'
    | 'super'
    | 'class'
    | 'local'
    | 'property'
    | 'ivar'
    | 'dynamic'
    | 'unknown';
  readonly receiverType?: ObjCTypeInfo;
  /** Member name retained when its type must be resolved across files. */
  readonly receiverMemberName?: string;
  /** Statically written property/ivar hops after the classified receiver. */
  readonly receiverMemberPath?: readonly string[];
  readonly sourceMethodQualifiedName: string;
  readonly sourceMethodId: string;
  /** C functions can send messages but have no implicit Objective-C receiver. */
  readonly sourceOwnerQualifiedName?: string;
  readonly sourceOwnerName?: string;
  readonly sourceMethodKind?: ObjCMethodKind;
  readonly filePath: string;
  readonly startLine: number;
  readonly startCol: number;
}

export interface ObjCUnresolvedMessageFact {
  readonly selector: string;
  readonly receiverText: string;
  readonly reason: string;
  readonly sourceMethodQualifiedName: string;
  readonly sourceMethodId: string;
  readonly filePath: string;
  readonly startLine: number;
  readonly startCol: number;
}

export interface ObjCFileFacts {
  readonly providerVersion: string;
  readonly grammarPackage: string;
  readonly grammarVersion: string;
  readonly filePath: string;
  readonly containers: readonly ObjCContainerFact[];
  readonly methods: readonly ObjCMethodFact[];
  readonly members: readonly ObjCMemberFact[];
  readonly functions: readonly ObjCFunctionFact[];
  readonly imports: readonly ObjCImportFact[];
  readonly messages: readonly ObjCMessageFact[];
  readonly unresolvedMessages: readonly ObjCUnresolvedMessageFact[];
  readonly memberAccesses?: readonly ObjCMemberAccessFact[];
  /** Field tokens with a statically known C record receiver, for rename. */
  readonly cFieldOffsets?: readonly number[];
  readonly propertyImplementations?: readonly ObjCPropertyImplementationFact[];
}

export interface ObjCCaptureSideChannel {
  readonly kind: 'objective-c';
  readonly facts: ObjCFileFacts;
}

const factsByFile = new Map<string, ObjCFileFacts>();

export function setObjectiveCFileFacts(facts: ObjCFileFacts): void {
  factsByFile.set(facts.filePath, facts);
}

export function getObjectiveCFileFacts(filePath: string): ObjCFileFacts | undefined {
  return factsByFile.get(filePath);
}

/** Drop process-local facts before a new workspace pass (Java/Kotlin analog). */
export function clearObjectiveCFileFacts(): void {
  factsByFile.clear();
}

export function collectObjectiveCCaptureSideChannel(
  filePath: string,
): ObjCCaptureSideChannel | undefined {
  const facts = factsByFile.get(filePath);
  return facts === undefined ? undefined : { kind: 'objective-c', facts };
}

export function applyObjectiveCCaptureSideChannel(parsed: ParsedFile): void {
  const payload = parsed.captureSideChannel;
  if (!isObjectiveCSideChannel(payload)) return;
  factsByFile.set(payload.facts.filePath, payload.facts);
}

export function objectiveCFactsFromParsedFiles(
  parsedFiles: readonly ParsedFile[],
): ObjCFileFacts[] {
  const facts: ObjCFileFacts[] = [];
  const seen = new Set<string>();
  for (const parsed of parsedFiles) {
    const payload = parsed.captureSideChannel;
    const fromPayload = isObjectiveCSideChannel(payload) ? payload.facts : undefined;
    const fact = fromPayload ?? factsByFile.get(parsed.filePath);
    if (fact === undefined || seen.has(fact.filePath)) continue;
    seen.add(fact.filePath);
    facts.push(fact);
  }
  return facts;
}

function isObjectiveCSideChannel(value: unknown): value is ObjCCaptureSideChannel {
  if (value === null || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.kind === 'objective-c' && record.facts !== null && typeof record.facts === 'object';
}

export const objcClassQualifiedName = (name: string): string => `objc:class:${name}`;
export const objcProtocolQualifiedName = (name: string): string => `objc:protocol:${name}`;
export const objcCategoryQualifiedName = (hostClass: string, categoryName: string): string =>
  `objc:category:${hostClass}:${categoryName}`;
export const objcMethodQualifiedName = (
  ownerQualifiedName: string,
  methodKind: ObjCMethodKind,
  selector: string,
): string => `objc:method:${ownerQualifiedName}:${methodKind}:${selector}`;
export const objcPropertyQualifiedName = (ownerQualifiedName: string, name: string): string =>
  `objc:property:${ownerQualifiedName}:${name}`;
export const objcIvarQualifiedName = (ownerQualifiedName: string, name: string): string =>
  `objc:ivar:${ownerQualifiedName}:${name}`;
export const objcFunctionQualifiedName = (
  name: string,
  linkage: 'external' | 'internal' = 'external',
  filePath?: string,
): string =>
  linkage === 'internal' && filePath !== undefined
    ? `objc:function:static:${filePath}:${name}`
    : `objc:function:${name}`;

/** True for C functions this provider models as translation-unit local. */
export function isInternalObjectiveCFunctionDef(def: {
  readonly nodeId?: string;
  readonly qualifiedName?: string;
}): boolean {
  const qualifiedName = def.qualifiedName ?? '';
  const nodeId = def.nodeId ?? '';
  return (
    qualifiedName.startsWith('objc:function:static:') || nodeId.includes('objc:function:static:')
  );
}
export const objcUnresolvedMessageQualifiedName = (
  filePath: string,
  startLine: number,
  startCol: number,
  selector: string,
): string => `objc:unresolved:${filePath}:${startLine}:${startCol}:${selector}`;

const graphNodeId = (label: NodeLabel, qualifiedName: string): string =>
  generateId(label, qualifiedName);

function ownerLabel(kind: ObjCContainerKind): 'Class' | 'Protocol' | 'Category' {
  return kind === 'class' ? 'Class' : kind === 'protocol' ? 'Protocol' : 'Category';
}

const range = (node: SyntaxNode) => ({
  startLine: node.startPosition.row,
  endLine: node.endPosition.row,
});

function directNamedChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i);
    if (child !== null) out.push(child);
  }
  return out;
}

function directChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child !== null) out.push(child);
  }
  return out;
}

function directIdentifiers(node: SyntaxNode): SyntaxNode[] {
  return directNamedChildren(node).filter((child) => child.type === 'identifier');
}

function logicalTopLevelNodes(root: SyntaxNode): SyntaxNode[] {
  const nodes: SyntaxNode[] = [];
  const visit = (node: SyntaxNode): void => {
    for (const child of directNamedChildren(node)) {
      if (
        child.type === 'preproc_if' ||
        child.type === 'preproc_ifdef' ||
        child.type === 'preproc_else' ||
        child.type === 'preproc_elif'
      ) {
        visit(child);
      } else {
        nodes.push(child);
      }
    }
  };
  visit(root);
  return nodes;
}

function containerMemberNodes(containerNode: SyntaxNode): SyntaxNode[] {
  const members: SyntaxNode[] = [];
  const visit = (node: SyntaxNode): void => {
    for (const child of directNamedChildren(node)) {
      if (child.type === 'qualified_protocol_interface_declaration') {
        visit(child);
      } else {
        members.push(child);
      }
    }
  };
  visit(containerNode);
  return members;
}

function stripQuotes(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith('<') && trimmed.endsWith('>'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isSystemHeaderSpelling(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.startsWith('<') && trimmed.endsWith('>');
}

function cleanType(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const text = raw
    .replace(/^\(/, '')
    .replace(/\)$/, '')
    .replace(/\b(?:nullable|nonnull|__nullable|__nonnull|_Nullable|_Nonnull|const)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length === 0) return undefined;
  return text;
}

const cTag = /^(?:struct|union|enum)\b/;

export function parseObjCType(raw: string | undefined): ObjCTypeInfo | undefined {
  const text = cleanType(raw);
  if (text === undefined) return undefined;
  if (text === 'id' || text === 'instancetype') return { kind: 'dynamic', raw: text };
  if (text === 'Class') return { kind: 'class-object', raw: text };
  // C tags live in a separate namespace. A pointer to struct Foo can
  // coexist with an Objective-C class named Foo in the same file.
  if (cTag.test(text)) return { kind: 'unknown', raw: text };

  const protocolMatch = text.match(/^id\s*<\s*([A-Za-z_][A-Za-z0-9_]*)\s*>/);
  if (protocolMatch !== null) {
    return { kind: 'protocol', name: protocolMatch[1], raw: text };
  }

  const classMatch = text.match(/([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]+>)?\s*\*?$/);
  if (classMatch !== null) {
    return { kind: 'class', name: classMatch[1], raw: text };
  }
  return { kind: 'unknown', raw: text };
}

function methodKind(node: SyntaxNode): ObjCMethodKind {
  const first = node.child(0)?.text;
  return first === '+' ? '+' : '-';
}

function methodTypeText(node: SyntaxNode): string | undefined {
  const typeNode = directNamedChildren(node).find((child) => child.type === 'method_type');
  return cleanType(typeNode?.text);
}

/** Written selector pieces shared by graph extraction and source refactoring. */
export function objectiveCSelectorParts(
  node: SyntaxNode,
): readonly { node: SyntaxNode; colon: boolean }[] {
  const children = directChildren(node);
  if (node.type === 'message_expression') {
    const parts: { node: SyntaxNode; colon: boolean }[] = [];
    for (let i = 2; i < children.length; i++) {
      const child = children[i];
      if (child.type !== 'identifier' && child.type !== 'field_identifier') continue;
      if (children[i + 1]?.text === ':') parts.push({ node: child, colon: true });
      else if (parts.length === 0 && children[i + 1]?.text === ']')
        parts.push({ node: child, colon: false });
    }
    return parts;
  }
  const keywordDeclarators = children.filter((child) => child.type === 'keyword_declarator');
  if (keywordDeclarators.length > 0) {
    return keywordDeclarators
      .map((declarator) => directIdentifiers(declarator)[0])
      .filter((name): name is SyntaxNode => name !== undefined)
      .map((node) => ({ node, colon: true }));
  }
  const pieces: { node: SyntaxNode; colon: boolean }[] = [];
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.type !== 'identifier') continue;
    const next = children[i + 1];
    if (next?.type === 'method_parameter') {
      pieces.push({ node: child, colon: true });
      continue;
    }
    if (pieces.length === 0) pieces.push({ node: child, colon: false });
  }
  return pieces;
}

const methodSelector = (node: SyntaxNode): string =>
  objectiveCSelectorParts(node)
    .map((part) => `${part.node.text}${part.colon ? ':' : ''}`)
    .join('');
const messageSelector = methodSelector;

function methodParameterInfo(node: SyntaxNode): {
  parameterTypes: string[];
  parameterNames: string[];
  typeBindings: Map<string, ObjCTypeInfo>;
} {
  const parameterTypes: string[] = [];
  const parameterNames: string[] = [];
  const typeBindings = new Map<string, ObjCTypeInfo>();
  for (const child of directNamedChildren(node)) {
    if (child.type !== 'method_parameter' && child.type !== 'keyword_declarator') continue;
    const named = directNamedChildren(child);
    const typeNode = named.find((n) => n.type === 'method_type');
    const nameNode = [...named].reverse().find((n) => n.type === 'identifier');
    const typeText = cleanType(typeNode?.text);
    if (typeText !== undefined) parameterTypes.push(typeText);
    if (nameNode !== undefined) {
      parameterNames.push(nameNode.text);
      const parsed = parseObjCType(typeText);
      if (parsed !== undefined) typeBindings.set(nameNode.text, parsed);
    }
  }
  return { parameterTypes, parameterNames, typeBindings };
}

function propertyInfos(
  node: SyntaxNode,
): Array<{ name: string; type?: string; accessors: NonNullable<ObjCMemberFact['accessors']> }> {
  const structDecl = directNamedChildren(node).find((child) => child.type === 'struct_declaration');
  if (structDecl === undefined) return [];
  const attributes = directNamedChildren(node).find(
    (child) => child.type === 'property_attributes_declaration',
  );
  const values = new Map(
    attributes?.namedChildren.map((attribute) => {
      const ids = directIdentifiers(attribute);
      return [ids[0]?.text ?? attribute.text, ids[1]?.text];
    }),
  );
  return declarationNamesAndType(structDecl).map((property) => ({
    ...property,
    accessors: {
      getter: values.get('getter') ?? property.name,
      ...(values.has('readonly')
        ? {}
        : {
            setter: values.has('setter')
              ? `${values.get('setter')}:`
              : `set${property.name[0].toUpperCase()}${property.name.slice(1)}:`,
          }),
      custom: values.has('getter') || values.has('setter'),
      methodKind: values.has('class') ? '+' : '-',
    },
  }));
}

function declarationNamesAndType(node: SyntaxNode): Array<{ name: string; type?: string }> {
  const type = cleanType(firstTypeNode(node)?.text);
  return declaratorNames(node).map((name) => (type !== undefined ? { name, type } : { name }));
}

/** The declared identifier, excluding initializer and nested prototype names. */
export function objectiveCDeclaratorName(node: SyntaxNode): SyntaxNode | undefined {
  if (node.type === 'identifier') return node;
  const child =
    node.childForFieldName('declarator') ??
    (node.type === 'parenthesized_declarator' ? node.firstNamedChild : null);
  return child ? objectiveCDeclaratorName(child) : undefined;
}

function declaratorNames(node: SyntaxNode): string[] {
  const names: string[] = [];
  collectDeclaratorNames(node, names);
  return names;
}

function collectDeclaratorNames(node: SyntaxNode, out: string[]): void {
  if (node.type === 'identifier') {
    out.push(node.text);
    return;
  }
  if (
    node.type === 'init_declarator' ||
    node.type === 'pointer_declarator' ||
    node.type === 'array_declarator' ||
    node.type === 'function_declarator' ||
    node.type === 'parenthesized_declarator' ||
    node.type === 'struct_declarator'
  ) {
    for (const child of directNamedChildren(node)) collectDeclaratorNames(child, out);
    return;
  }

  for (const child of directNamedChildren(node)) {
    if (
      child.type === 'identifier' ||
      child.type === 'init_declarator' ||
      child.type === 'pointer_declarator' ||
      child.type === 'array_declarator' ||
      child.type === 'function_declarator' ||
      child.type === 'parenthesized_declarator' ||
      child.type === 'struct_declarator' ||
      child.type === 'struct_declaration'
    ) {
      collectDeclaratorNames(child, out);
    }
  }
}

function declaratorName(node: SyntaxNode): string | undefined {
  if (node.type === 'identifier') return node.text;
  if (node.type === 'init_declarator') {
    for (const child of directNamedChildren(node)) {
      const name = declaratorName(child);
      if (name !== undefined) return name;
    }
    return undefined;
  }
  if (
    node.type === 'pointer_declarator' ||
    node.type === 'array_declarator' ||
    node.type === 'function_declarator' ||
    node.type === 'parenthesized_declarator' ||
    node.type === 'struct_declarator'
  ) {
    for (const child of directNamedChildren(node)) {
      const name = declaratorName(child);
      if (name !== undefined) return name;
    }
    return undefined;
  }

  for (const child of directNamedChildren(node)) {
    if (
      child.type === 'identifier' ||
      child.type === 'init_declarator' ||
      child.type === 'pointer_declarator' ||
      child.type === 'array_declarator' ||
      child.type === 'function_declarator' ||
      child.type === 'parenthesized_declarator' ||
      child.type === 'struct_declarator' ||
      child.type === 'struct_declaration'
    ) {
      const name = declaratorName(child);
      if (name !== undefined) return name;
    }
  }
  return undefined;
}

function firstTypeNode(node: SyntaxNode): SyntaxNode | undefined {
  if (
    node.type === 'struct_specifier' ||
    node.type === 'union_specifier' ||
    node.type === 'enum_specifier' ||
    node.type === 'type_identifier' ||
    node.type === 'primitive_type' ||
    node.type === 'typedefed_specifier'
  ) {
    return node;
  }
  for (const child of directNamedChildren(node)) {
    const found = firstTypeNode(child);
    if (found !== undefined) return found;
  }
  return undefined;
}

// A class pointer can be spelled at the use or in a typedef. Even an
// unknown local still shadows a same-named class.
function functionBindingType(
  name: SyntaxNode,
  type: ObjCTypeInfo,
  aliases: ReturnType<typeof recordAliases> | undefined,
): ObjCTypeInfo {
  // Array parameters decay to pointers, and function declarators describe
  // the return type. Neither is an instance of the written type.
  let parent = name.parent;
  let pointers = 0;
  while (parent?.type === 'pointer_declarator' || parent?.type === 'parenthesized_declarator') {
    if (parent.type === 'pointer_declarator') pointers++;
    parent = parent.parent;
  }
  if (
    parent?.type !== 'declaration' &&
    parent?.type !== 'parameter_declaration' &&
    parent?.type !== 'init_declarator'
  )
    return { kind: 'unknown', raw: type.raw };
  if (type.kind !== 'class') return type;
  const alias = aliases?.(type.name ?? type.raw, name.startIndex);
  pointers += alias?.pointers ?? 0;
  if (pointers === 1 && !alias) return type;
  if (pointers === 1 && alias?.target) return alias.target;
  return { kind: 'unknown', raw: type.raw };
}

function functionInfos(
  node: SyntaxNode,
  aliases?: ReturnType<typeof recordAliases>,
): Array<{
  name: string;
  linkage: 'external' | 'internal';
  returnType?: string;
  parameterTypes: string[];
  typeBindings: Map<string, ObjCTypeInfo>;
}> {
  const declarators: SyntaxNode[] = [];
  const collect = (current: SyntaxNode): void => {
    for (const child of directNamedChildren(current)) {
      if (child.type === 'compound_statement') continue;
      if (child.type === 'function_declarator') {
        declarators.push(child);
        continue;
      }
      collect(child);
    }
  };
  collect(node);

  const returnType = cleanType(
    directNamedChildren(node).find(
      (child) =>
        child.type === 'type_identifier' ||
        child.type === 'primitive_type' ||
        child.type === 'typedefed_specifier',
    )?.text,
  );
  const linkage = directNamedChildren(node).some(
    (child) => child.type === 'storage_class_specifier' && child.text === 'static',
  )
    ? 'internal'
    : 'external';

  return declarators.flatMap((declarator) => {
    // `int (*callback)(int)` is a function pointer declaration, not a callable
    // definition. A pointer return (`int *func(void)`) remains a C function.
    if (declarator.childForFieldName('declarator')?.type === 'parenthesized_declarator') {
      return [];
    }
    const name = declaratorName(declarator);
    if (name === undefined) return [];
    const parameterTypes: string[] = [];
    const typeBindings = new Map<string, ObjCTypeInfo>();
    // A nested callback prototype does not introduce names in this body.
    const parameters = declarator.childForFieldName('parameters');
    for (const child of parameters?.namedChildren ?? []) {
      if (child?.type !== 'parameter_declaration') continue;
      const typeText = cleanType(child.childForFieldName('type')?.text);
      if (typeText !== undefined) parameterTypes.push(typeText);
      const parameter = objectiveCDeclaratorName(child);
      const type = parseObjCType(typeText);
      if (parameter && type)
        typeBindings.set(parameter.text, functionBindingType(parameter, type, aliases));
    }
    return [{ name, linkage, returnType, parameterTypes, typeBindings }];
  });
}

function directProtocolNames(node: SyntaxNode): string[] {
  const out: string[] = [];
  for (const child of directNamedChildren(node)) {
    if (child.type === 'protocol_reference_list') {
      out.push(...directIdentifiers(child).map((id) => id.text));
    } else if (child.type === 'parameterized_arguments') {
      for (const named of directNamedChildren(child)) {
        if (named.type !== 'type_name') continue;
        const id = directNamedChildren(named).find((n) => n.type === 'type_identifier');
        if (id !== undefined) out.push(id.text);
      }
    }
  }
  return Array.from(new Set(out));
}

export function parseContainer(node: SyntaxNode, filePath: string): ObjCContainerFact | null {
  if (
    node.type !== 'class_interface' &&
    node.type !== 'class_implementation' &&
    node.type !== 'protocol_declaration'
  ) {
    return null;
  }
  const ids = directIdentifiers(node);
  const first = ids[0];
  if (first === undefined) return null;
  const { startLine, endLine } = range(node);
  if (node.type === 'protocol_declaration') {
    const qualifiedName = objcProtocolQualifiedName(first.text);
    return {
      kind: 'protocol',
      declarationRole: 'interface',
      name: first.text,
      qualifiedName,
      nodeId: graphNodeId('Protocol', qualifiedName),
      label: 'Protocol',
      filePath,
      startLine,
      endLine,
      protocols: directProtocolNames(node).filter((name) => name !== first.text),
    };
  }

  const children = directChildren(node);
  const openParenIndex = children.findIndex((child) => child.text === '(');
  if (openParenIndex !== -1) {
    const categoryIdentifier = children
      .slice(openParenIndex + 1)
      .find((child) => child.type === 'identifier');
    const categoryName = categoryIdentifier?.text ?? '__extension__';
    const kind: ObjCContainerKind = categoryIdentifier === undefined ? 'extension' : 'category';
    const qualifiedName = objcCategoryQualifiedName(first.text, categoryName);
    return {
      kind,
      declarationRole: node.type === 'class_interface' ? 'interface' : 'implementation',
      name: `${first.text} (${categoryIdentifier?.text ?? ''})`,
      qualifiedName,
      nodeId: graphNodeId('Category', qualifiedName),
      label: 'Category',
      filePath,
      startLine,
      endLine,
      protocols: directProtocolNames(node),
      hostClass: first.text,
      categoryName,
    };
  }

  const colonIndex = children.findIndex((child) => child.text === ':');
  const superclass =
    colonIndex !== -1
      ? children.slice(colonIndex + 1).find((child) => child.type === 'identifier')?.text
      : undefined;
  const qualifiedName = objcClassQualifiedName(first.text);
  return {
    kind: 'class',
    declarationRole: node.type === 'class_interface' ? 'interface' : 'implementation',
    name: first.text,
    qualifiedName,
    nodeId: graphNodeId('Class', qualifiedName),
    label: 'Class',
    filePath,
    startLine,
    endLine,
    ...(superclass !== undefined ? { superclass } : {}),
    protocols: directProtocolNames(node),
  };
}

interface ObjCBinding {
  readonly name: string;
  readonly type: ObjCTypeInfo;
  readonly declarationIndex: number;
  readonly scopeStartIndex: number;
  readonly scopeEndIndex: number;
}

function enclosingCompoundScope(node: SyntaxNode, methodBody: SyntaxNode): SyntaxNode {
  let current = node.parent;
  while (current !== null && current !== methodBody) {
    if (current.type === 'compound_statement' || current.type === 'for_statement') return current;
    current = current.parent;
  }
  return methodBody;
}

function collectMethodBindings(
  methodNode: SyntaxNode,
  parameterTypes: ReadonlyMap<string, ObjCTypeInfo>,
  aliases: ReturnType<typeof recordAliases>,
): ObjCBinding[] {
  const methodBody = directNamedChildren(methodNode).find(
    (child) => child.type === 'compound_statement',
  );
  if (methodBody === undefined) return [];

  const bindings: ObjCBinding[] = [...parameterTypes].map(([name, type]) => ({
    name,
    type,
    declarationIndex: methodBody.startIndex,
    scopeStartIndex: methodBody.startIndex,
    scopeEndIndex: methodBody.endIndex,
  }));
  walkNamedTree(methodBody, (node) => {
    if (node.type !== 'declaration' && node.type !== 'parameter_declaration') return;
    let scope: SyntaxNode | undefined;
    if (node.type === 'parameter_declaration') {
      // Block parameters own the block body; names in a function-pointer type
      // only describe its prototype and cannot shadow enclosing values.
      for (let parent = node.parent; parent && parent !== methodBody; parent = parent.parent) {
        if (parent.type === 'function_declarator') return;
        if (parent.type === 'block_literal') {
          scope = parent;
          break;
        }
      }
      if (!scope) return;
    } else scope = enclosingCompoundScope(node, methodBody);
    const type = parseObjCType(firstTypeNode(node)?.text) ?? {
      kind: 'unknown' as const,
      raw: node.text,
    };
    for (const declarator of node.childrenForFieldName('declarator')) {
      const name = objectiveCDeclaratorName(declarator);
      if (!name) continue;
      bindings.push({
        name: name.text,
        type:
          methodNode.type === 'function_definition'
            ? functionBindingType(name, type, aliases)
            : type,
        declarationIndex: name.endIndex,
        scopeStartIndex: scope.startIndex,
        scopeEndIndex: scope.endIndex,
      });
    }
  });
  return bindings;
}

function bindingAt(
  bindings: readonly ObjCBinding[],
  name: string,
  sourceIndex: number,
): ObjCBinding | undefined {
  const matches = bindings.filter(
    (binding) =>
      binding.name === name &&
      binding.declarationIndex <= sourceIndex &&
      binding.scopeStartIndex <= sourceIndex &&
      sourceIndex <= binding.scopeEndIndex,
  );
  matches.sort((left, right) => {
    const leftScope = left.scopeEndIndex - left.scopeStartIndex;
    const rightScope = right.scopeEndIndex - right.scopeStartIndex;
    return leftScope - rightScope || right.declarationIndex - left.declarationIndex;
  });
  return matches[0];
}

function isReflectionSelector(selector: string, receiverText: string): boolean {
  return (
    selector.startsWith('performSelector:') ||
    selector === 'methodForSelector:' ||
    selector === 'forwardInvocation:' ||
    receiverText === 'NSInvocation'
  );
}

function isPascalCaseLike(text: string): boolean {
  if (!/^[A-Z][A-Za-z0-9]*$/.test(text)) return false;
  return text.length === 1 || /[a-z0-9]/.test(text.slice(1));
}

function messageReceiver(node: SyntaxNode): SyntaxNode | null {
  return directNamedChildren(node)[0] ?? null;
}

function macroName(node: SyntaxNode): string | undefined {
  return node.childForFieldName('name')?.text ?? directIdentifiers(node)[0]?.text;
}

function classifyReceiver(
  receiver: SyntaxNode,
  selector: string,
  method: ObjCMethodFact | undefined,
  methodBindings: readonly ObjCBinding[],
  membersByOwner: ReadonlyMap<string, Map<string, ObjCTypeInfo>>,
  macroNames: ReadonlySet<string>,
  classNames: ReadonlySet<string>,
): {
  kind: ObjCMessageFact['receiverKind'];
  type?: ObjCTypeInfo;
  declarationIndex?: number;
  memberName?: string;
  memberPath?: readonly string[];
  unresolvedReason?: string;
} {
  const text = receiver.text;
  if (isReflectionSelector(selector, text)) {
    return {
      kind: 'dynamic',
      unresolvedReason: 'reflection selector dispatch is dynamic',
    };
  }
  const receiverMacroName =
    receiver.type === 'call_expression'
      ? receiver.childForFieldName('function')?.text
      : receiver.type === 'identifier'
        ? text
        : undefined;
  if (receiverMacroName !== undefined && macroNames.has(receiverMacroName)) {
    return {
      kind: 'dynamic',
      type: { kind: 'dynamic', raw: text },
      unresolvedReason: `macro receiver ${receiverMacroName} is dynamic`,
    };
  }
  if (receiver.type === 'identifier') {
    if (method && text === 'self') return { kind: 'self' };
    if (method && text === 'super') return { kind: 'super' };
    const binding = bindingAt(methodBindings, text, receiver.startIndex);
    if (binding !== undefined) {
      const bound = binding.type;
      if (bound.kind === 'dynamic' || bound.kind === 'class-object') {
        return {
          kind: 'dynamic',
          type: bound,
          unresolvedReason: `${bound.raw} receiver is dynamic`,
        };
      }
      return { kind: 'local', type: bound, declarationIndex: binding.declarationIndex };
    }
    if (method) {
      const hostOwner = method.hostClass
        ? objcClassQualifiedName(method.hostClass)
        : method.ownerQualifiedName;
      const memberType = membersByOwner.get(hostOwner)?.get(text);
      if (memberType !== undefined) return { kind: 'ivar', type: memberType };
    }
    if (classNames.has(text) || isPascalCaseLike(text)) {
      return { kind: 'class', type: { kind: 'class', name: text, raw: text } };
    }
    return { kind: 'unknown', memberName: text };
  }

  if (receiver.type === 'field_expression') {
    const base = receiver.childForFieldName('argument');
    const field = receiver.childForFieldName('field');
    if (method && base?.text === 'self' && field) {
      const hostOwner = method.hostClass
        ? objcClassQualifiedName(method.hostClass)
        : method.ownerQualifiedName;
      const type = membersByOwner.get(hostOwner)?.get(field.text);
      return type ? { kind: 'property', type } : { kind: 'property', memberName: field.text };
    }
    if (base && field) {
      const classified = classifyReceiver(
        base,
        selector,
        method,
        methodBindings,
        membersByOwner,
        macroNames,
        classNames,
      );
      return { ...classified, memberPath: [...(classified.memberPath ?? []), field.text] };
    }
  }
  return {
    kind: 'unknown',
    unresolvedReason: 'receiver expression is not statically typed',
  };
}

interface CTypedef {
  start: number;
  end: number;
  record: boolean;
  pointers: number;
  target?: ObjCTypeInfo;
}

// Count only pointers on the alias itself. A callback or array declarator
// does not make its element type the receiver.
function typedefDeclarator(node: SyntaxNode) {
  let name: SyntaxNode | null = node;
  let pointers = 0;
  while (name?.type === 'pointer_declarator') {
    pointers++;
    name = name.childForFieldName('declarator');
  }
  if (name?.type === 'type_identifier') return { name, pointers };
}

// C aliases are lexical. A pointer to a record can itself have a typedef,
// and an inner typedef for an Objective-C pointer can hide that name.
function recordAliases(root: SyntaxNode) {
  const aliases = new Map<string, CTypedef[]>();
  const lookup = (name: string, at: number) =>
    aliases.get(name)?.find(({ start, end }) => start <= at && at < end);
  for (const node of root.descendantsOfType('type_definition')) {
    const type = node.childForFieldName('type');
    if (!type || node.hasError) continue;
    const identifier = type.type === 'type_identifier' ? type.text : undefined;
    const base = identifier ? lookup(identifier, node.startIndex) : undefined;
    const record =
      type.type === 'struct_specifier' || type.type === 'union_specifier' || base?.record === true;
    const target = base ? base.target : parseObjCType(identifier);
    const end = enclosingCompoundScope(node, root).endIndex;
    for (const declarator of node.childrenForFieldName('declarator')) {
      const alias = typedefDeclarator(declarator);
      if (!alias) continue;
      const { name, pointers } = alias;
      const entries = aliases.get(name.text) ?? [];
      entries.unshift({
        start: name.endIndex,
        end,
        record,
        pointers: (base?.pointers ?? 0) + pointers,
        target,
      });
      aliases.set(name.text, entries);
    }
  }
  return lookup;
}

function collectMethodMessages(
  methodNode: SyntaxNode,
  method: ObjCMethodFact | ObjCFunctionFact,
  parameterTypes: ReadonlyMap<string, ObjCTypeInfo>,
  membersByOwner: ReadonlyMap<string, Map<string, ObjCTypeInfo>>,
  macroNames: ReadonlySet<string>,
  classNames: ReadonlySet<string>,
  messages: ObjCMessageFact[],
  unresolvedMessages: ObjCUnresolvedMessageFact[],
  fields: {
    memberAccesses: ObjCMemberAccessFact[];
    cFieldOffsets: number[];
    aliases: ReturnType<typeof recordAliases>;
  },
): void {
  const owner = 'methodKind' in method ? method : undefined;
  const source = {
    sourceMethodQualifiedName: method.qualifiedName,
    sourceMethodId: method.nodeId,
    ...(owner && {
      sourceOwnerQualifiedName: owner.ownerQualifiedName,
      sourceOwnerName: owner.ownerName,
      sourceMethodKind: owner.methodKind,
    }),
    filePath: method.filePath,
  };
  const methodBindings = collectMethodBindings(methodNode, parameterTypes, fields.aliases);
  const methodBody = directNamedChildren(methodNode).find(
    (node) => node.type === 'compound_statement',
  );
  if (methodBody)
    walkNamedTree(methodBody, (node) => {
      const field = node.type === 'field_expression' ? node.childForFieldName('field') : undefined;
      // Only instance methods have an implicit instance receiver. A class
      // method's bare C names cannot refer to an instance ivar.
      const bare =
        owner?.methodKind === '-' &&
        node.type === 'identifier' &&
        !['self', 'super'].includes(node.text);
      if (!field && !bare) return;
      if (
        bare &&
        (bindingAt(methodBindings, node.text, node.startIndex) ||
          (node.parent?.type === 'message_expression' &&
            objectiveCSelectorParts(node.parent).some((part) => part.node.id === node.id)))
      )
        return;
      const token = field ?? node;
      const receiver = field ? node.childForFieldName('argument') : undefined;
      const classified = receiver
        ? classifyReceiver(
            receiver,
            token.text,
            owner,
            methodBindings,
            membersByOwner,
            macroNames,
            classNames,
          )
        : { kind: 'self' as const };
      if (field && classified.kind === 'local' && classified.type) {
        const type = classified.type;
        const name = type.kind === 'class' ? (type.name ?? type.raw) : type.raw;
        if (
          cTag.test(type.raw) ||
          fields.aliases(name, classified.declarationIndex ?? field.startIndex)?.record
        ) {
          fields.cFieldOffsets.push(field.startIndex);
          return;
        }
        if (!owner && type.kind === 'unknown') return;
      }
      fields.memberAccesses.push({
        selector: token.text,
        receiverText: receiver?.text ?? 'self',
        receiverKind: classified.kind,
        ...('type' in classified && classified.type ? { receiverType: classified.type } : {}),
        ...('memberName' in classified && classified.memberName
          ? { receiverMemberName: classified.memberName }
          : {}),
        ...('memberPath' in classified && classified.memberPath
          ? { receiverMemberPath: classified.memberPath }
          : {}),
        ...source,
        startLine: token.startPosition.row,
        startCol: token.startPosition.column,
        accessKind:
          field && node.children.some((child) => child.text === '.') ? 'property' : 'ivar',
      });
    });
  walkNamedTree(methodNode, (messageNode) => {
    if (messageNode.type !== 'message_expression') return;
    const receiver = messageReceiver(messageNode);
    if (receiver === null) return;
    const selector = messageSelector(messageNode);
    if (selector.length === 0) return;
    const classified = classifyReceiver(
      receiver,
      selector,
      owner,
      methodBindings,
      membersByOwner,
      macroNames,
      classNames,
    );
    const fact: ObjCMessageFact = {
      selector,
      receiverText: receiver.text,
      receiverKind: classified.kind,
      ...(classified.type !== undefined ? { receiverType: classified.type } : {}),
      ...(classified.memberName !== undefined ? { receiverMemberName: classified.memberName } : {}),
      ...(classified.memberPath !== undefined ? { receiverMemberPath: classified.memberPath } : {}),
      ...source,
      startLine: messageNode.startPosition.row,
      startCol: messageNode.startPosition.column,
    };
    if (classified.unresolvedReason !== undefined) {
      unresolvedMessages.push({
        selector,
        receiverText: receiver.text,
        reason: classified.unresolvedReason,
        sourceMethodQualifiedName: method.qualifiedName,
        sourceMethodId: method.nodeId,
        filePath: method.filePath,
        startLine: messageNode.startPosition.row,
        startCol: messageNode.startPosition.column,
      });
    }
    messages.push(fact);
  });
}

export function collectObjectiveCFacts(tree: Parser.Tree, filePath: string): ObjCFileFacts {
  const containers: ObjCContainerFact[] = [];
  const methods: ObjCMethodFact[] = [];
  const members: ObjCMemberFact[] = [];
  const functions: ObjCFunctionFact[] = [];
  const imports: ObjCImportFact[] = [];
  const messages: ObjCMessageFact[] = [];
  const unresolvedMessages: ObjCUnresolvedMessageFact[] = [];
  const memberAccesses: ObjCMemberAccessFact[] = [];
  const cFieldOffsets: number[] = [];
  const fields = { memberAccesses, cFieldOffsets, aliases: recordAliases(tree.rootNode) };
  const propertyImplementations: ObjCPropertyImplementationFact[] = [];
  const membersByOwner = new Map<string, Map<string, ObjCTypeInfo>>();
  const macroNames = new Set<string>();
  const classNames = new Set<string>();

  const addFunctionFact = (node: SyntaxNode): void => {
    for (const info of functionInfos(node, fields.aliases)) {
      const qualifiedName = objcFunctionQualifiedName(info.name, info.linkage, filePath);
      const { startLine, endLine } = range(node);
      const fn: ObjCFunctionFact = {
        name: info.name,
        linkage: info.linkage,
        qualifiedName,
        nodeId: graphNodeId('Function', qualifiedName),
        filePath,
        startLine,
        endLine,
        ...(info.returnType !== undefined ? { returnType: info.returnType } : {}),
        parameterTypes: info.parameterTypes,
      };
      functions.push(fn);
      if (node.type === 'function_definition') {
        collectMethodMessages(
          node,
          fn,
          info.typeBindings,
          membersByOwner,
          macroNames,
          classNames,
          messages,
          unresolvedMessages,
          fields,
        );
      }
    }
  };

  walkNamedTree(tree.rootNode, (node) => {
    if (node.type !== 'preproc_def' && node.type !== 'preproc_function_def') return;
    const name = macroName(node);
    if (name !== undefined) macroNames.add(name);
  });

  walkNamedTree(tree.rootNode, (node) => {
    const container = parseContainer(node, filePath);
    if (container?.kind === 'class') classNames.add(container.name);
  });

  const addMemberType = (
    ownerQualifiedName: string,
    name: string,
    typeText: string | undefined,
  ) => {
    const typeInfo = parseObjCType(typeText);
    if (typeInfo === undefined) return;
    let byName = membersByOwner.get(ownerQualifiedName);
    if (byName === undefined) {
      byName = new Map<string, ObjCTypeInfo>();
      membersByOwner.set(ownerQualifiedName, byName);
    }
    byName.set(name, typeInfo);
  };

  const collectContainerMemberTypes = (
    containerNode: Parser.SyntaxNode,
    container: ObjCContainerFact,
  ): void => {
    for (const inner of containerMemberNodes(containerNode)) {
      if (inner.type === 'property_declaration') {
        for (const prop of propertyInfos(inner)) {
          addMemberType(container.qualifiedName, prop.name, prop.type);
          if (container.hostClass !== undefined) {
            addMemberType(objcClassQualifiedName(container.hostClass), prop.name, prop.type);
          }
        }
      } else if (inner.type === 'instance_variables') {
        walkNamedTree(inner, (ivarNode) => {
          if (ivarNode.type !== 'instance_variable') return;
          for (const ivar of declarationNamesAndType(ivarNode)) {
            addMemberType(container.qualifiedName, ivar.name, ivar.type);
            if (container.hostClass !== undefined) {
              addMemberType(objcClassQualifiedName(container.hostClass), ivar.name, ivar.type);
            }
          }
        });
      }
    }
  };

  const topLevelNodes = logicalTopLevelNodes(tree.rootNode);
  for (const child of topLevelNodes) {
    const container = parseContainer(child, filePath);
    if (container !== null) collectContainerMemberTypes(child, container);
  }

  for (const child of topLevelNodes) {
    if (child.type === 'preproc_include') {
      const rawNode = directNamedChildren(child).find(
        (n) => n.type === 'string_literal' || n.type === 'system_lib_string',
      );
      if (rawNode !== undefined) {
        const raw = rawNode.text;
        const directive = child.text.trimStart().startsWith('#include') ? 'include' : 'import';
        const { startLine, endLine } = range(child);
        imports.push({
          kind: directive,
          raw,
          targetRaw: stripQuotes(raw),
          filePath,
          startLine,
          endLine,
        });
      }
      continue;
    }
    if (child.type === 'module_import') {
      const moduleName = directIdentifiers(child)
        .map((n) => n.text)
        .join('.');
      const { startLine, endLine } = range(child);
      imports.push({
        kind: 'module',
        raw: moduleName,
        targetRaw: moduleName,
        filePath,
        startLine,
        endLine,
      });
      continue;
    }

    const container = parseContainer(child, filePath);
    if (container !== null) {
      containers.push(container);
      for (const inner of containerMemberNodes(child)) {
        if (inner.type === 'method_declaration' || inner.type === 'method_definition') {
          const selector = methodSelector(inner);
          const { parameterTypes, parameterNames, typeBindings } = methodParameterInfo(inner);
          const kind = methodKind(inner);
          const qualifiedName = objcMethodQualifiedName(container.qualifiedName, kind, selector);
          const { startLine, endLine } = range(inner);
          const method: ObjCMethodFact = {
            name: selector,
            selector,
            methodKind: kind,
            ownerQualifiedName: container.qualifiedName,
            ownerName: container.name,
            ownerKind: container.kind,
            ...(container.hostClass !== undefined ? { hostClass: container.hostClass } : {}),
            qualifiedName,
            nodeId: graphNodeId('Method', qualifiedName),
            filePath,
            startLine,
            endLine,
            declarationRole: inner.type === 'method_definition' ? 'implementation' : 'declaration',
            ...(methodTypeText(inner) !== undefined ? { returnType: methodTypeText(inner) } : {}),
            parameterTypes,
            parameterNames,
          };
          methods.push(method);

          collectMethodMessages(
            inner,
            method,
            typeBindings,
            membersByOwner,
            macroNames,
            classNames,
            messages,
            unresolvedMessages,
            fields,
          );
        } else if (inner.type === 'property_declaration') {
          const { startLine, endLine } = range(inner);
          for (const prop of propertyInfos(inner)) {
            const qualifiedName = objcPropertyQualifiedName(container.qualifiedName, prop.name);
            members.push({
              kind: 'property',
              name: prop.name,
              qualifiedName,
              nodeId: graphNodeId('Property', qualifiedName),
              ownerQualifiedName: container.qualifiedName,
              ownerName: container.name,
              ownerKind: container.kind,
              ownerLabel: ownerLabel(container.kind),
              ...(container.hostClass !== undefined ? { hostClass: container.hostClass } : {}),
              ...(prop.type !== undefined ? { declaredType: prop.type } : {}),
              accessors: prop.accessors,
              filePath,
              startLine,
              endLine,
            });
          }
        } else if (inner.type === 'instance_variables') {
          walkNamedTree(inner, (ivarNode) => {
            if (ivarNode.type !== 'instance_variable') return;
            const { startLine, endLine } = range(ivarNode);
            for (const ivar of declarationNamesAndType(ivarNode)) {
              const qualifiedName = objcIvarQualifiedName(container.qualifiedName, ivar.name);
              members.push({
                kind: 'ivar',
                name: ivar.name,
                qualifiedName,
                nodeId: graphNodeId('Variable', qualifiedName),
                ownerQualifiedName: container.qualifiedName,
                ownerName: container.name,
                ownerKind: container.kind,
                ownerLabel: ownerLabel(container.kind),
                ...(container.hostClass !== undefined ? { hostClass: container.hostClass } : {}),
                ...(ivar.type !== undefined ? { declaredType: ivar.type } : {}),
                filePath,
                startLine,
                endLine,
              });
            }
          });
        } else if (inner.type === 'implementation_definition') {
          const propertyNode = directNamedChildren(inner).find(
            (node) => node.type === 'property_implementation',
          );
          if (propertyNode) {
            const ids = directIdentifiers(propertyNode);
            const dynamic = propertyNode.child(0)?.text === '@dynamic';
            for (let index = 0; index < ids.length; index++) {
              const property = ids[index];
              const explicitIvar = property.nextSibling?.text === '=' ? ids[++index] : undefined;
              propertyImplementations.push({
                ownerQualifiedName: container.qualifiedName,
                property: property.text,
                ...(dynamic ? {} : { ivar: explicitIvar?.text ?? property.text }),
                dynamic,
              });
            }
          }
          const functionNode = directNamedChildren(inner).find(
            (node) => node.type === 'function_definition',
          );
          if (functionNode !== undefined) {
            addFunctionFact(functionNode);
            continue;
          }
          const methodNode = directNamedChildren(inner).find((n) => n.type === 'method_definition');
          if (methodNode !== undefined) {
            const selector = methodSelector(methodNode);
            const { parameterTypes, parameterNames, typeBindings } =
              methodParameterInfo(methodNode);
            const kind = methodKind(methodNode);
            const qualifiedName = objcMethodQualifiedName(container.qualifiedName, kind, selector);
            const { startLine, endLine } = range(methodNode);
            const method: ObjCMethodFact = {
              name: selector,
              selector,
              methodKind: kind,
              ownerQualifiedName: container.qualifiedName,
              ownerName: container.name,
              ownerKind: container.kind,
              ...(container.hostClass !== undefined ? { hostClass: container.hostClass } : {}),
              qualifiedName,
              nodeId: graphNodeId('Method', qualifiedName),
              filePath,
              startLine,
              endLine,
              declarationRole: 'implementation',
              ...(methodTypeText(methodNode) !== undefined
                ? { returnType: methodTypeText(methodNode) }
                : {}),
              parameterTypes,
              parameterNames,
            };
            methods.push(method);
            collectMethodMessages(
              methodNode,
              method,
              typeBindings,
              membersByOwner,
              macroNames,
              classNames,
              messages,
              unresolvedMessages,
              fields,
            );
          }
        }
      }
      continue;
    }

    if (child.type === 'function_definition' || child.type === 'declaration') {
      addFunctionFact(child);
    }
  }

  return {
    providerVersion: OBJECTIVE_C_PROVIDER_VERSION,
    grammarPackage: OBJECTIVE_C_GRAMMAR_PACKAGE,
    grammarVersion: OBJECTIVE_C_GRAMMAR_VERSION,
    filePath,
    containers,
    methods,
    members,
    functions,
    imports,
    messages,
    unresolvedMessages,
    memberAccesses,
    ...(cFieldOffsets.length && { cFieldOffsets }),
    propertyImplementations,
  };
}

function semanticNode(
  label: NodeLabel,
  id: string,
  name: string,
  qualifiedName: string,
  filePath: string,
  startLine: number,
  endLine: number,
  extras: Record<string, unknown> = {},
): ProviderSemanticNode {
  return {
    id,
    label,
    properties: {
      name,
      filePath,
      startLine,
      endLine,
      language: SupportedLanguages.ObjectiveC,
      isExported: true,
      qualifiedName,
      objectiveCProviderVersion: OBJECTIVE_C_PROVIDER_VERSION,
      objectiveCGrammar: `${OBJECTIVE_C_GRAMMAR_PACKAGE}@${OBJECTIVE_C_GRAMMAR_VERSION}`,
      ...extras,
    },
  };
}

function relationship(
  type: 'DEFINES' | 'DECLARES' | 'HAS_METHOD' | 'HAS_PROPERTY',
  sourceId: string,
  targetId: string,
  reason: string,
): ProviderSemanticRelationship {
  return {
    id: generateId(type, `${sourceId}->${targetId}:${reason}`),
    sourceId,
    targetId,
    type,
    confidence: EdgeConfidence.declaredStructure,
    reason,
  };
}

function implementationEvidenceNode(
  qualifiedName: string,
  name: string,
  filePath: string,
  startLine: number,
  endLine: number,
  extras: Record<string, unknown>,
): ProviderSemanticNode {
  return semanticNode(
    'CodeElement',
    graphNodeId('CodeElement', qualifiedName),
    name,
    qualifiedName,
    filePath,
    startLine,
    endLine,
    {
      objectiveCKind: 'implementation-evidence',
      ...extras,
    },
  );
}

export function buildObjectiveCSemanticGraph(facts: ObjCFileFacts): ProviderSemanticGraph {
  const nodes: ProviderSemanticNode[] = [];
  const relationships: ProviderSemanticRelationship[] = [];
  const symbols: ProviderSemanticSymbol[] = [];
  const fileId = generateId('File', facts.filePath);

  for (const container of facts.containers) {
    nodes.push(
      semanticNode(
        container.label,
        container.nodeId,
        container.name,
        container.qualifiedName,
        facts.filePath,
        container.startLine,
        container.endLine,
        {
          objectiveCKind: container.kind,
          declarationRole: container.declarationRole,
          ...(container.superclass !== undefined ? { superclass: container.superclass } : {}),
          ...(container.protocols.length > 0 ? { protocols: [...container.protocols] } : {}),
          ...(container.hostClass !== undefined ? { hostClass: container.hostClass } : {}),
          ...(container.categoryName !== undefined ? { categoryName: container.categoryName } : {}),
        },
      ),
    );
    relationships.push(relationship('DEFINES', fileId, container.nodeId, 'objc-definition'));
    if (container.declarationRole === 'implementation') {
      const qualifiedName = `objc:implementation:${container.qualifiedName}:${facts.filePath}:${container.startLine}`;
      const evidenceId = graphNodeId('CodeElement', qualifiedName);
      nodes.push(
        implementationEvidenceNode(
          qualifiedName,
          `@implementation ${container.name}`,
          facts.filePath,
          container.startLine,
          container.endLine,
          {
            implementationKind: container.kind,
            targetQualifiedName: container.qualifiedName,
          },
        ),
      );
      relationships.push(
        relationship('DEFINES', fileId, evidenceId, 'objc: implementation evidence'),
      );
      relationships.push(
        relationship(
          'DECLARES',
          evidenceId,
          container.nodeId,
          'objc: implementation of merged symbol',
        ),
      );
    }
    symbols.push({
      filePath: facts.filePath,
      name: container.name,
      nodeId: container.nodeId,
      type: container.label,
      qualifiedName: container.qualifiedName,
    });
  }

  for (const method of facts.methods) {
    nodes.push(
      semanticNode(
        'Method',
        method.nodeId,
        method.selector,
        method.qualifiedName,
        facts.filePath,
        method.startLine,
        method.endLine,
        {
          selector: method.selector,
          methodKind: method.methodKind,
          objectiveCOwner: method.ownerQualifiedName,
          objectiveCOwnerName: method.ownerName,
          description: `${method.ownerName} ${method.methodKind}${method.selector}`,
          declarationRole: method.declarationRole,
          parameterCount: method.parameterTypes.length,
          parameterTypes: [...method.parameterTypes],
          ...(method.returnType !== undefined ? { returnType: method.returnType } : {}),
          ...(method.hostClass !== undefined ? { hostClass: method.hostClass } : {}),
        },
      ),
    );
    const ownerId = graphNodeId(
      method.ownerKind === 'class'
        ? 'Class'
        : method.ownerKind === 'protocol'
          ? 'Protocol'
          : 'Category',
      method.ownerQualifiedName,
    );
    relationships.push(relationship('HAS_METHOD', ownerId, method.nodeId, 'objc-owner-method'));
    if (method.declarationRole === 'implementation') {
      const qualifiedName = `objc:method-implementation:${method.qualifiedName}:${facts.filePath}:${method.startLine}`;
      const evidenceId = graphNodeId('CodeElement', qualifiedName);
      nodes.push(
        implementationEvidenceNode(
          qualifiedName,
          `${method.methodKind}[${method.ownerName} ${method.selector}] implementation`,
          facts.filePath,
          method.startLine,
          method.endLine,
          {
            implementationKind: 'method',
            targetQualifiedName: method.qualifiedName,
            selector: method.selector,
            methodKind: method.methodKind,
            objectiveCOwner: method.ownerQualifiedName,
          },
        ),
      );
      relationships.push(
        relationship('DEFINES', fileId, evidenceId, 'objc: implementation evidence'),
      );
      relationships.push(
        relationship(
          'DECLARES',
          evidenceId,
          method.nodeId,
          'objc: implementation of merged symbol',
        ),
      );
    }
    if (method.hostClass !== undefined) {
      relationships.push(
        relationship(
          'HAS_METHOD',
          graphNodeId('Class', objcClassQualifiedName(method.hostClass)),
          method.nodeId,
          'objc-category-host-method',
        ),
      );
    }
    symbols.push({
      filePath: facts.filePath,
      name: method.selector,
      nodeId: method.nodeId,
      type: 'Method',
      qualifiedName: method.qualifiedName,
      parameterCount: method.parameterTypes.length,
      requiredParameterCount: method.parameterTypes.length,
      parameterTypes: [...method.parameterTypes],
      ...(method.returnType !== undefined ? { returnType: method.returnType } : {}),
      ownerId,
      isStatic: method.methodKind === '+',
    });
  }

  for (const member of facts.members) {
    const label: NodeLabel = member.kind === 'property' ? 'Property' : 'Variable';
    nodes.push(
      semanticNode(
        label,
        member.nodeId,
        member.name,
        member.qualifiedName,
        facts.filePath,
        member.startLine,
        member.endLine,
        {
          objectiveCKind: member.kind,
          ...(member.declaredType !== undefined ? { declaredType: member.declaredType } : {}),
        },
      ),
    );
    relationships.push(
      relationship(
        member.kind === 'property' ? 'HAS_PROPERTY' : 'HAS_PROPERTY',
        graphNodeId(member.ownerLabel, member.ownerQualifiedName),
        member.nodeId,
        `objc-${member.kind}`,
      ),
    );
    if (member.hostClass !== undefined) {
      relationships.push(
        relationship(
          'HAS_PROPERTY',
          graphNodeId('Class', objcClassQualifiedName(member.hostClass)),
          member.nodeId,
          `objc-category-host-${member.kind}`,
        ),
      );
    }
    symbols.push({
      filePath: facts.filePath,
      name: member.name,
      nodeId: member.nodeId,
      type: label,
      qualifiedName: member.qualifiedName,
      ...(member.declaredType !== undefined ? { declaredType: member.declaredType } : {}),
      ownerId: graphNodeId(member.ownerLabel, member.ownerQualifiedName),
    });
  }

  for (const fn of facts.functions) {
    nodes.push(
      semanticNode(
        'Function',
        fn.nodeId,
        fn.name,
        fn.qualifiedName,
        facts.filePath,
        fn.startLine,
        fn.endLine,
        {
          parameterCount: fn.parameterTypes.length,
          parameterTypes: [...fn.parameterTypes],
          linkage: fn.linkage,
          ...(fn.returnType !== undefined ? { returnType: fn.returnType } : {}),
        },
      ),
    );
    relationships.push(relationship('DEFINES', fileId, fn.nodeId, 'objc-c-function'));
    symbols.push({
      filePath: facts.filePath,
      name: fn.name,
      nodeId: fn.nodeId,
      type: 'Function',
      qualifiedName: fn.qualifiedName,
      parameterCount: fn.parameterTypes.length,
      parameterTypes: [...fn.parameterTypes],
      ...(fn.returnType !== undefined ? { returnType: fn.returnType } : {}),
    });
  }

  for (const imp of facts.imports) {
    const qualifiedName = `objc:import:${facts.filePath}:${imp.startLine}:${imp.kind}:${imp.targetRaw}`;
    const id = graphNodeId('Import', qualifiedName);
    nodes.push(
      semanticNode(
        'Import',
        id,
        imp.targetRaw,
        qualifiedName,
        facts.filePath,
        imp.startLine,
        imp.endLine,
        {
          objectiveCKind: 'import',
          importKind: imp.kind,
          raw: imp.raw,
          targetRaw: imp.targetRaw,
        },
      ),
    );
    relationships.push(relationship('DEFINES', fileId, id, 'objc-import'));
    symbols.push({
      filePath: facts.filePath,
      name: imp.targetRaw,
      nodeId: id,
      type: 'Import',
      qualifiedName,
    });
  }

  for (const unresolved of facts.unresolvedMessages) {
    const qn = objcUnresolvedMessageQualifiedName(
      facts.filePath,
      unresolved.startLine,
      unresolved.startCol,
      unresolved.selector,
    );
    const id = graphNodeId('CodeElement', qn);
    nodes.push(
      semanticNode(
        'CodeElement',
        id,
        `[${unresolved.receiverText} ${unresolved.selector}] unresolved: ${unresolved.reason}`,
        qn,
        facts.filePath,
        unresolved.startLine,
        unresolved.startLine,
        {
          objectiveCKind: 'unresolved-message',
          selector: unresolved.selector,
          receiver: unresolved.receiverText,
          resolution: 'unresolved',
        },
      ),
    );
    relationships.push(
      relationship('DEFINES', fileId, id, `objc-unresolved-message: ${unresolved.reason}`),
    );
    symbols.push({
      filePath: facts.filePath,
      name: `[${unresolved.receiverText} ${unresolved.selector}]`,
      nodeId: id,
      type: 'CodeElement',
      qualifiedName: qn,
    });
  }

  return { nodes, relationships, symbols };
}

function captureAt(name: string, text: string, startLine: number, endLine: number): Capture {
  return {
    name,
    text,
    range: {
      startLine: startLine + 1,
      startCol: 0,
      endLine: endLine + 1,
      endCol: 0,
    },
  };
}

export function buildObjectiveCScopeCaptures(
  facts: ObjCFileFacts,
  root: SyntaxNode,
): readonly CaptureMatch[] {
  const captures: CaptureMatch[] = [
    {
      '@scope.module': nodeToCapture('@scope.module', root),
    },
  ];

  const seenDeclarations = new Set<string>();
  const functionNodes = new Map<string, { declaration: SyntaxNode; name: SyntaxNode }>();
  walkNamedTree(root, (node) => {
    if (node.type !== 'function_definition' && node.type !== 'declaration') return;
    for (const declarator of node.childrenForFieldName('declarator')) {
      const name = objectiveCDeclaratorName(declarator);
      if (name)
        functionNodes.set(`${node.startPosition.row}:${name.text}`, { declaration: node, name });
    }
  });
  for (const container of facts.containers) {
    const kind = declarationCaptureKind(container.kind);
    if (kind === undefined) continue;
    if (!seenDeclarations.add(`${kind}:${container.qualifiedName}`)) continue;
    captures.push(
      declarationMatch(
        kind,
        container.kind === 'category' || container.kind === 'extension'
          ? (container.categoryName ?? container.name)
          : container.name,
        container.qualifiedName,
        container.startLine,
        container.endLine,
      ),
    );
  }

  for (const fn of facts.functions) {
    if (!seenDeclarations.add(`function:${fn.qualifiedName}`)) continue;
    const source = functionNodes.get(`${fn.startLine}:${fn.name}`);
    captures.push({
      ...declarationMatch('function', fn.name, fn.qualifiedName, fn.startLine, fn.endLine),
      ...(source
        ? {
            '@declaration.function': nodeToCapture('@declaration.function', source.declaration),
            '@declaration.name': nodeToCapture('@declaration.name', source.name),
          }
        : {}),
    });
  }

  // C calls use the ordinary scope resolver, with lexical bindings preventing
  // a parameter or function-pointer local from borrowing a global function.
  const methodsByLocation = new Map(
    facts.methods.map((method) => [
      `${method.ownerQualifiedName}:${method.startLine}:${method.methodKind}:${method.selector}`,
      method,
    ]),
  );
  walkNamedTree(root, (node) => {
    if (
      node.type === 'function_definition' ||
      node.type === 'method_definition' ||
      node.type === 'block_literal'
    ) {
      captures.push({ '@scope.function': nodeToCapture('@scope.function', node) });
      if (node.type === 'method_definition') {
        let owner: ObjCContainerFact | null = null;
        for (let parent = node.parent; parent && !owner; parent = parent.parent)
          owner = parseContainer(parent, facts.filePath);
        const method = methodsByLocation.get(
          `${owner?.qualifiedName}:${node.startPosition.row}:${methodKind(node)}:${methodSelector(node)}`,
        );
        const name = objectiveCSelectorParts(node)[0]?.node;
        if (method && name)
          captures.push({
            '@declaration.method': nodeToCapture('@declaration.method', node),
            '@declaration.name': {
              ...nodeToCapture('@declaration.name', name),
              text: method.selector,
            },
            '@declaration.qualified_name': {
              ...nodeToCapture('@declaration.qualified_name', name),
              text: method.qualifiedName,
            },
            '@declaration.binding-name': {
              ...nodeToCapture('@declaration.binding-name', name),
              text: `${method.methodKind}${method.selector}`,
            },
          });
      }
    } else if (node.type === 'compound_statement')
      captures.push({ '@scope.block': nodeToCapture('@scope.block', node) });
    else if (
      (node.type === 'parameter_declaration' || node.type === 'declaration') &&
      functionInfos(node).length === 0
    ) {
      if (node.type === 'parameter_declaration') {
        for (let parent = node.parent; parent; parent = parent.parent) {
          if (parent.type === 'block_literal' || parent.type === 'function_definition') break;
          if (parent.type === 'declaration' || parent.type === 'parameter_declaration') return;
        }
      }
      for (const declarator of node.childrenForFieldName('declarator')) {
        const name = objectiveCDeclaratorName(declarator);
        if (name)
          captures.push({
            '@declaration.variable': nodeToCapture('@declaration.variable', name),
            '@declaration.name': nodeToCapture('@declaration.name', name),
          });
      }
    } else if (node.type === 'method_parameter' || node.type === 'keyword_declarator') {
      const name = directIdentifiers(node).at(-1);
      if (name)
        captures.push({
          '@declaration.variable': nodeToCapture('@declaration.variable', name),
          '@declaration.name': nodeToCapture('@declaration.name', name),
        });
    } else if (node.type === 'call_expression') {
      const callee = node.childForFieldName('function');
      if (callee?.type === 'identifier')
        captures.push({
          '@reference.call.free': nodeToCapture('@reference.call.free', node),
          '@reference.name': nodeToCapture('@reference.name', callee),
        });
    }
  });

  for (const imp of facts.imports) {
    const anchor = captureAt('@import.statement', imp.raw, imp.startLine, imp.endLine);
    const sourceText = isSystemHeaderSpelling(imp.raw) ? imp.raw : imp.targetRaw;
    captures.push({
      '@import.statement': anchor,
      '@import.source': {
        ...anchor,
        name: '@import.source',
        text: sourceText,
      },
      '@import.name': { ...anchor, name: '@import.name', text: sourceText },
      '@import.kind': { ...anchor, name: '@import.kind', text: imp.kind },
    });
  }

  return captures;
}

function declarationCaptureKind(
  kind: ObjCContainerKind,
): 'class' | 'protocol' | 'category' | undefined {
  if (kind === 'extension') return undefined;
  return kind;
}

function declarationMatch(
  kind: 'class' | 'protocol' | 'category' | 'function',
  name: string,
  qualifiedName: string,
  startLine: number,
  endLine: number,
): CaptureMatch {
  const anchor = captureAt(`@declaration.${kind}`, name, startLine, endLine);
  return {
    [`@declaration.${kind}`]: anchor,
    '@declaration.name': { ...anchor, name: '@declaration.name', text: name },
    '@declaration.qualified_name': {
      ...anchor,
      name: '@declaration.qualified_name',
      text: qualifiedName,
    },
  };
}
