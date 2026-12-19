import type { ParsedFile, ScopeId, SourcePosition, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { parseSourceSafe, ParseTimeoutError } from '../../../tree-sitter/safe-parse.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { goStructFields, type GoStructField } from './index-struct-fields.js';
import { getGoParser } from './query.js';
import { goPackageDir, inferGoPackageName } from './package-clause.js';

// Read a file's initializer expressions only when an array dimension actually refers to a constant.
interface SourceFiles {
  readonly fileContents: ReadonlyMap<string, string>;
  readonly treeCache?: { get(filePath: string): unknown };
}
interface GoConstant {
  readonly text: string;
  readonly beforeSpec: SourcePosition;
}
interface SourceFacts {
  readonly constants: Map<string, GoConstant>;
  readonly constraints: Map<string, string>;
  readonly structs: ReadonlyMap<string, readonly GoStructField[]>;
}
interface DeclaredMethod {
  readonly def: SymbolDefinition;
  readonly scope: ScopeId;
}
type PackageMethods = Map<string, Map<string, DeclaredMethod>>;
interface SourceConstants extends SourceFiles {
  byFile: Map<string, SourceFacts | undefined>;
  parsedFiles: readonly ParsedFile[];
  methods?: PackageMethods;
}
const sources = new WeakMap<ScopeResolutionIndexes['scopeTree'], SourceConstants>();
type GoTree = ReturnType<ReturnType<typeof getGoParser>['parse']>;

export function registerGoIndexSources(
  indexes: ScopeResolutionIndexes,
  files: SourceFiles,
  parsedFiles: readonly ParsedFile[],
): void {
  sources.set(indexes.scopeTree, { ...files, byFile: new Map(), parsedFiles });
}

function position(node: SyntaxNode): string {
  return `${node.startPosition.row + 1}:${node.startPosition.column}`;
}
function recordConstantValues(
  constants: Map<string, GoConstant>,
  spec: SyntaxNode,
  values: readonly SyntaxNode[],
): void {
  const names = spec.childrenForFieldName('name').filter((child) => child.type === 'identifier');
  // All names in a local ConstSpec enter scope together, after its initializer.
  const beforeSpec = {
    startLine: spec.startPosition.row + 1,
    startCol: spec.startPosition.column - 1,
  };
  for (const [i, name] of names.entries()) {
    const value = values[i];
    if (value && value.endIndex - value.startIndex <= 128)
      constants.set(position(name), { text: value.text, beforeSpec });
  }
}

function goConstantFacts(tree: GoTree) {
  const constants = new Map<string, GoConstant>();
  for (const group of tree.rootNode.descendantsOfType('const_declaration')) {
    let values: readonly SyntaxNode[] = [];
    for (const spec of group.namedChildren) {
      if (spec.type !== 'const_spec') continue;
      const written = spec.childForFieldName('value');
      if (written) values = written.namedChildren.filter((child) => !child.isExtra);
      recordConstantValues(constants, spec, values);
    }
  }
  return constants;
}

function goConstraintFacts(tree: GoTree) {
  const constraints = new Map<string, string>();
  for (const parameter of tree.rootNode.descendantsOfType('type_parameter_declaration')) {
    const constraint = parameter.childForFieldName('type')?.text;
    if (constraint)
      for (const name of parameter.namedChildren)
        if (name.type === 'identifier') constraints.set(position(name), constraint);
  }
  return constraints;
}

function goDeclaredStructs(tree: GoTree) {
  const structs = new Map<string, readonly GoStructField[]>();
  for (const spec of tree.rootNode.descendantsOfType('type_spec')) {
    const name = spec.childForFieldName('name');
    const body = spec.childForFieldName('type');
    if (!name || body?.type !== 'struct_type') continue;
    const fields = goStructFields(body);
    if (fields) structs.set(position(name), fields);
  }
  return structs;
}

function collectGoFacts(tree: GoTree): SourceFacts {
  return {
    constants: goConstantFacts(tree),
    constraints: goConstraintFacts(tree),
    structs: goDeclaredStructs(tree),
  };
}
function goSourceFacts(
  def: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): SourceFacts | undefined {
  const data = sources.get(indexes.scopeTree);
  if (!data) return;
  if (!data.byFile.has(def.filePath)) {
    const file = data.fileContents.get(def.filePath);
    if (!file) return;
    let facts: SourceFacts | undefined;
    try {
      const cached = data.treeCache?.get(def.filePath) as GoTree | undefined;
      const tree =
        cached ??
        parseSourceSafe(getGoParser(), file, undefined, {
          bufferSize: getTreeSitterBufferSize(file),
        });
      facts = collectGoFacts(tree);
    } catch (error) {
      if (!(error instanceof ParseTimeoutError)) throw error;
    }
    data.byFile.set(def.filePath, facts);
  }
  return data.byFile.get(def.filePath);
}

function namePosition(def: SymbolDefinition): string {
  return `${def.nameRange?.startLine}:${def.nameRange?.startCol}`;
}
export function goConstantInitializer(
  def: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): GoConstant | undefined {
  if (def.type === 'Const') return goSourceFacts(def, indexes)?.constants.get(namePosition(def));
}
export function goParameterConstraint(
  def: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  if (def.type === 'Typedef')
    return goSourceFacts(def, indexes)?.constraints.get(namePosition(def));
}
export function goDeclaredStructFields(
  def: SymbolDefinition,
  indexes: ScopeResolutionIndexes,
): readonly GoStructField[] | undefined {
  return goSourceFacts(def, indexes)?.structs.get(namePosition(def));
}
function packagePrefix(filePath: string, data: SourceFiles): string | undefined {
  const text = data.fileContents.get(filePath);
  const pkg = text && inferGoPackageName(text);
  if (pkg) return goPackageDir(filePath) + '/' + pkg + ':';
}
/** Unexported struct field names are qualified by the package where the type is written. */
export function goIndexPackage(
  filePath: string | undefined,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  const data = sources.get(indexes.scopeTree);
  return filePath && data ? packagePrefix(filePath, data) : undefined;
}
/** Methods on defined scalars and arrays have lexical self bindings, just like struct methods. */
function addGoFileMethods(file: ParsedFile, prefix: string, all: PackageMethods): void {
  for (const scope of file.scopes) {
    if (scope.kind !== 'Function') continue;
    const method = scope.ownedDefs.find((def) => def.type === 'Method');
    const name = method?.qualifiedName?.split('.').at(-1);
    if (!method || !name) continue;
    const receiver = Array.from(scope.typeBindings.values()).find(
      (ref) => ref.source === 'self',
    )?.rawName;
    if (!receiver) continue;
    const key = prefix + receiver.replace(/^\*/, '').split('[', 1)[0].trim();
    const methods = all.get(key) ?? new Map<string, DeclaredMethod>();
    const binding = { def: method, scope: scope.id };
    methods.set('*' + name, binding);
    if (!receiver.startsWith('*')) methods.set(name, binding);
    all.set(key, methods);
  }
}

function declaredGoMethods(data: SourceConstants): PackageMethods {
  const all: PackageMethods = new Map();
  for (const file of data.parsedFiles) {
    const prefix = packagePrefix(file.filePath, data);
    if (!prefix) continue;
    addGoFileMethods(file, prefix, all);
  }
  return all;
}

export function goReceiverMethod(
  def: SymbolDefinition,
  name: string,
  pointer: boolean,
  indexes: ScopeResolutionIndexes,
): DeclaredMethod | false | undefined {
  const data = sources.get(indexes.scopeTree);
  if (!data || !def.qualifiedName) return;
  const prefix = packagePrefix(def.filePath, data);
  if (!prefix) return;
  data.methods ??= declaredGoMethods(data);
  return data.methods.get(prefix + def.qualifiedName)?.get((pointer ? '*' : '') + name) ?? false;
}

export function goReceiverHasMethod(
  def: SymbolDefinition,
  name: string,
  pointer: boolean,
  indexes: ScopeResolutionIndexes,
): boolean | undefined {
  const method = goReceiverMethod(def, name, pointer, indexes);
  return method === undefined ? undefined : !!method;
}

export function integerLiteral(text: string): bigint {
  // The legacy 077 spelling is octal, as is 0o77. BigInt needs an explicit base.
  return BigInt(text.replace(/^0([0-7]+)$/, '0o$1'));
}

const GO_RUNE_ESCAPES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  "'": 39,
  '\\': 92,
};

/** One rune or Go escape sequence, as a Unicode code point. */
export function runeValue(text: string): number | undefined {
  const rune = text.slice(1, -1);
  if (!rune.startsWith('\\')) return rune.codePointAt(0);
  if (/^\\[xuU]/.test(rune)) return Number.parseInt(rune.slice(2), 16);
  if (/^\\[0-7]{3}$/.test(rune)) return Number.parseInt(rune.slice(1), 8);
  return GO_RUNE_ESCAPES[rune.slice(1)];
}

type LookupConstant = (name: string) => bigint | undefined;

function integerOperation(operator: string | undefined, a: bigint, b: bigint): bigint | undefined {
  // Array dimensions fit in an int. Leave very large intermediate constants undecided.
  const limit = 1n << 512n;
  if (a > limit || a < -limit || b > limit || b < -limit) return;
  switch (operator) {
    case '+':
      return a + b;
    case '-':
      return a - b;
    case '*':
      return a * b;
    case '/':
      return b === 0n ? undefined : a / b;
    case '%':
      return b === 0n ? undefined : a % b;
    case '<<':
      return b < 0n || b > 256n ? undefined : a << b;
    case '>>':
      return b < 0n || b > 256n ? undefined : a >> b;
  }
}

function integerExpression(node: SyntaxNode | null, lookup: LookupConstant): bigint | undefined {
  if (!node) return;
  switch (node.type) {
    case 'identifier':
      return lookup(node.text);
    case 'int_literal':
      return integerLiteral(node.text.replaceAll('_', ''));
    case 'rune_literal': {
      const rune = runeValue(node.text);
      return rune === undefined ? undefined : BigInt(rune);
    }
    case 'parenthesized_expression':
      return integerExpression(node.namedChildren.find((child) => !child.isExtra) ?? null, lookup);
    case 'unary_expression': {
      const value = integerExpression(node.childForFieldName('operand'), lookup);
      const sign = node.childForFieldName('operator')?.text;
      if (value !== undefined && (sign === '+' || sign === '-'))
        return sign === '-' ? -value : value;
      return;
    }
    case 'binary_expression': {
      const a = integerExpression(node.childForFieldName('left'), lookup);
      const b = integerExpression(node.childForFieldName('right'), lookup);
      return a === undefined || b === undefined
        ? undefined
        : integerOperation(node.childForFieldName('operator')?.text, a, b);
    }
  }
}

/** Unknown or unsupported constant expressions leave the index open. */
export function evaluateGoArrayLength(
  text: string,
  lookup: LookupConstant = () => undefined,
): bigint | undefined {
  if (!text || text.length > 128) return;
  if (/^(?:0|[1-9]\d*)$/.test(text)) return BigInt(text);
  return integerExpression(goConstantNode(text), lookup);
}

export function goConstantNode(text: string): SyntaxNode | null {
  if (!text || text.length > 128) return null;
  const root = parseSourceSafe(getGoParser(), `package p\nconst _ = ${text}`).rootNode;
  if (root.hasError) return null;
  return root.lastNamedChild?.firstNamedChild?.childForFieldName('value')?.firstNamedChild ?? null;
}
