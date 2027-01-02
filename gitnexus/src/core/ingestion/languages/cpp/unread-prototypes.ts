import type { SourcePosition, SymbolDefinition } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { parameterShapeIdTag } from '../../utils/method-props.js';
import { type CppArityInfo, computeCppDeclarationArity, typeSpelling } from './arity-metadata.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';

/** A function whose prototype has no readable name. The parser takes API for the
 * type in "API Status open(int);" and reads "Status open" as a qualified name
 * without its "::". The file still declares open. */
export interface CppUnreadPrototype {
  /** With its namespaces, as in "app.open". */
  readonly name: string;
  readonly at: SourcePosition;
  readonly signature?: string;
  /** The template arguments of its parameter types. */
  readonly templateArguments?: string;
  /** Each parameter as in "int|const:pointer:1". */
  readonly types?: readonly string[];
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

const templateArgumentsOf = ({ parameterTypeClasses }: CppArityInfo) =>
  JSON.stringify(parameterTypeClasses?.map((type) => type?.templateArguments ?? []));

const shapedTypesOf = ({ parameterTypes, parameterTypeClasses }: CppArityInfo) =>
  parameterTypes?.map((type, i) => {
    const shape = parameterTypeClasses?.[i];
    const name = typeSpelling(shape?.typeIdentity ?? shape?.base ?? type);
    if (!shape || shape.indirection === 'value') return name + '|';
    const cv = shape.cvLevels?.join('/') ?? shape.cv;
    const { indirection, pointerDepth, referenceKind } = shape;
    return name + '|' + [cv, indirection, pointerDepth, referenceKind].join(':');
  });

/** Num can be an alias of int or of const int*, but int and long are two types, and so
 * are int* and const int*. */
function possiblySameType(a: string, b: string) {
  const [name, other] = [a, b].map((type) => type.slice(0, type.indexOf('|')));
  if (name === other) return a === b;
  return ![name, other].every((type) => CPP_FUNDAMENTAL_POINTEE.test(type));
}

const possiblySameTypes = (a: readonly string[] = [], b: readonly string[] = []) =>
  a.length === b.length && a.every((type, i) => possiblySameType(type, b[i]));

/** Box<int> and Box<long> are two types, but Box<Num> can be each of them. */
function possiblySameArguments(a = '[]', b = '[]'): boolean {
  const [own, others] = [a, b].map((list) => JSON.parse(list) as string[][]);
  return own.every((args, i) =>
    args.every((arg, j) => possiblySameType(arg + '|', (others[i]?.[j] ?? arg) + '|')),
  );
}

/** The functions that a visible unread prototype declares. Another
 * spelling of a parameter type still counts if no function has the exact types.
 * "isMissing" is set if a prototype declares none of them, but another function. */
export function declaredByUnreadPrototype(
  functions: readonly SymbolDefinition[],
  isVisible: (filePath: string, at: SourcePosition) => boolean,
): { readonly declared: ReadonlySet<SymbolDefinition>; readonly isMissing: boolean } {
  const declared = new Set<SymbolDefinition>();
  let isMissing = false;
  for (const path of new Set(functions.map(pathOf))) {
    const prototypes = [...(filesByName.get(path) ?? [])].flatMap((file) =>
      cppUnreadPrototypes(file).filter(({ name, at }) => name === path && isVisible(file, at)),
    );
    const named = prototypes.length ? functions.filter((def) => pathOf(def) === path) : [];
    for (const prototype of prototypes) {
      const similar = named.filter(
        (def) =>
          possiblySameTypes(shapedTypesOf(def), prototype.types) &&
          possiblySameArguments(templateArgumentsOf(def), prototype.templateArguments),
      );
      const sameTypes = similar.filter((def) => signatureOf(def) === prototype.signature);
      const exact = sameTypes.filter(
        (def) => templateArgumentsOf(def) === prototype.templateArguments,
      );
      const closest = [exact, sameTypes, similar].find((defs) => defs.length) ?? [];
      if (!closest.length) isMissing = true;
      for (const def of closest) declared.add(def);
    }
  }
  return { declared, isMissing };
}

function isUnreadPrototype(value: unknown): value is CppUnreadPrototype {
  if (!value || typeof value !== 'object') return false;
  const { name, at, signature, templateArguments, types } = value as Partial<CppUnreadPrototype>;
  return (
    typeof name === 'string' &&
    typeof at?.startLine === 'number' &&
    typeof at.startCol === 'number' &&
    (signature === undefined || typeof signature === 'string') &&
    (templateArguments === undefined || typeof templateArguments === 'string') &&
    (types === undefined ||
      (Array.isArray(types) && types.every((type) => typeof type === 'string')))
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

function unreadFunction(node: SyntaxNode) {
  if (!node.children.some((part) => part.type === '::' && part.isMissing)) return;
  const name = node.childForFieldName('name');
  if (name?.type === 'identifier') return { name: name.text };
  // In "API Status* open(int);" the pointer declarator contains the name and
  // the parameters.
  const [declarator] = name?.descendantsOfType('function_declarator') ?? [];
  const inner = declarator?.childForFieldName('declarator')?.text;
  return inner ? { name: inner, declarator } : undefined;
}

function unreadPrototype(node: SyntaxNode): CppUnreadPrototype[] {
  const fn = unreadFunction(node);
  if (!fn) return [];
  const path = [fn.name];
  let declaration = node;
  for (let parent = node.parent; parent; parent = parent.parent) {
    // A member is visible wherever its class is, and a local prototype only in its block.
    if (/^(?:field_declaration_list|compound_statement)$/.test(parent.type)) return [];
    if (parent.type === 'declaration') declaration = parent;
    const namespace = parent.type === 'namespace_definition' && parent.childForFieldName('name');
    if (namespace) path.unshift(...namespace.text.split('::').map((part) => part.trim()));
  }
  const { row, column } = declaration.startPosition;
  const arity = computeCppDeclarationArity(fn.declarator ?? declaration);
  return [
    {
      name: path.join('.'),
      at: { startLine: row + 1, startCol: column },
      signature: signatureOf(arity),
      templateArguments: templateArgumentsOf(arity),
      types: shapedTypesOf(arity),
    },
  ];
}

export function captureCppUnreadPrototypes(root: SyntaxNode, filePath: string): void {
  const names = root.hasError ? root.descendantsOfType('qualified_identifier') : [];
  setCppUnreadPrototypes(filePath, names.flatMap(unreadPrototype));
}
