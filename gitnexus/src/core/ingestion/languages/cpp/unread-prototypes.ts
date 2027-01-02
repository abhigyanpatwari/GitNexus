import type { SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { parameterShapeIdTag } from '../../utils/method-props.js';
import { type CppArityInfo, computeCppDeclarationArity } from './arity-metadata.js';

/** A function whose prototype has no readable name. The parser takes API for the
 * type in "API Status open(int);" and reads "Status open" as a qualified name
 * without its "::". The file still declares open. */
export interface CppUnreadPrototype {
  /** With its namespaces, as in "app.open". */
  readonly name: string;
  readonly signature?: string;
  readonly count?: number;
}

const prototypesByFile = new Map<string, readonly CppUnreadPrototype[]>();
const filesByName = new Map<string, Set<string>>();

export function clearCppUnreadPrototypes(): void {
  prototypesByFile.clear();
  filesByName.clear();
}

export function cppUnreadPrototypes(filePath: string): readonly CppUnreadPrototype[] {
  return prototypesByFile.get(filePath) ?? [];
}

const pathOf = ({ namespacePrefix: path, qualifiedName: name = '' }: SymbolDefinition) =>
  path ? `${path}.${name}` : name;

const signatureOf = ({ parameterTypes: types, parameterTypeClasses }: CppArityInfo) =>
  types && types.join() + parameterShapeIdTag(types, parameterTypeClasses, true);

/** The functions that an unread prototype in a visible file declares. Another
 * spelling of a parameter type still counts if no function has the exact types. */
export function declaredByUnreadPrototype(
  functions: readonly SymbolDefinition[],
  isVisible: (filePath: string) => boolean,
): Set<SymbolDefinition> {
  const declared = new Set<SymbolDefinition>();
  for (const path of new Set(functions.map(pathOf))) {
    const files = [...(filesByName.get(path) ?? [])].filter(isVisible);
    const named = files.length ? functions.filter((def) => pathOf(def) === path) : [];
    for (const { name, signature, count } of files.flatMap(cppUnreadPrototypes)) {
      if (name !== path) continue;
      const exact = named.filter((def) => signatureOf(def) === signature);
      const similar = named.filter((def) => def.parameterTypes?.length === count);
      for (const def of exact.length ? exact : similar) declared.add(def);
    }
  }
  return declared;
}

function isUnreadPrototype(value: unknown): value is CppUnreadPrototype {
  if (!value || typeof value !== 'object') return false;
  const { name, signature, count } = value as Partial<CppUnreadPrototype>;
  return (
    typeof name === 'string' &&
    (signature === undefined || typeof signature === 'string') &&
    (count === undefined || typeof count === 'number')
  );
}

export function setCppUnreadPrototypes(filePath: string, prototypes: unknown): void {
  for (const { name } of cppUnreadPrototypes(filePath)) filesByName.get(name)?.delete(filePath);
  prototypesByFile.delete(filePath);
  if (!Array.isArray(prototypes) || !prototypes.every(isUnreadPrototype)) return;
  if (!prototypes.length) return;
  prototypesByFile.set(filePath, prototypes);
  for (const { name } of prototypes) {
    const files = filesByName.get(name) ?? new Set();
    filesByName.set(name, files.add(filePath));
  }
}

function unreadName(node: SyntaxNode): string | undefined {
  if (!node.children.some((part) => part.type === '::' && part.isMissing)) return;
  const name = node.childForFieldName('name');
  if (name?.type === 'identifier') return name.text;
  // In "API Status* open(int);" the name is inside the pointer declarator.
  const [fn] = name?.descendantsOfType('function_declarator') ?? [];
  return fn?.childForFieldName('declarator')?.text;
}

function unreadPrototype(node: SyntaxNode): CppUnreadPrototype[] {
  const name = unreadName(node);
  if (!name) return [];
  const path = [name];
  let declaration = node;
  for (let parent = node.parent; parent; parent = parent.parent) {
    // A member is visible wherever its class is.
    if (parent.type === 'field_declaration_list') return [];
    if (parent.type === 'declaration') declaration = parent;
    const namespace = parent.type === 'namespace_definition' && parent.childForFieldName('name');
    if (namespace) path.unshift(...namespace.text.split('::').map((part) => part.trim()));
  }
  const arity = computeCppDeclarationArity(declaration);
  const count = arity.parameterTypes?.length;
  return [{ name: path.join('.'), signature: signatureOf(arity), count }];
}

export function captureCppUnreadPrototypes(root: SyntaxNode, filePath: string): void {
  const names = root.hasError ? root.descendantsOfType('qualified_identifier') : [];
  setCppUnreadPrototypes(filePath, names.flatMap(unreadPrototype));
}
