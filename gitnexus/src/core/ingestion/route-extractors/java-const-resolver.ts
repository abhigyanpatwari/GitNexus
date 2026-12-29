/**
 * Java binding for the language-agnostic constant resolver (#2391 core).
 *
 * Supplies the two Java-specific pieces the shared fold in
 * `constant-resolver.ts` needs — {@link resolveJavaImport} (import-specifier →
 * file, honoring JVM package/classpath rules) and
 * {@link extractJavaModuleConstants} (tree → {@link ModuleConstants}) — plus a
 * pre-bound {@link resolveJavaConstant} wrapper. Java keeps a lexical owner for
 * each field and route expression, so an initializer resolves names in the type
 * that declared it even when a sibling or nested type declares the same name.
 *
 *   public class ApiPathConstants {
 *       public static final String DIAGNOSIS_SAVE_V1 = "/api/v1/diagnosis/add";
 *       public static final String API_CIS_SAVE_SUMMARY = API_CIS_V1 + "summary/save";
 *   }
 *
 * Reference shapes at annotation sites this binding resolves:
 *   @PostMapping(ApiPathConstants.DIAGNOSIS_SAVE_V1)      // qualified
 *   @PostMapping(com.winning.opt.X.ApiPathConstants.Y)    // FQN-qualified
 *   @PostMapping(DIAGNOSIS_SAVE_V1)                       // static-imported
 *   @PostMapping(API_CIS_V1 + "summary/save")             // inline concat
 *
 * Which ANNOTATIONS count as routes is a separate question this module has no
 * say in: `spring-shared.ts` holds an exact-name map, so a vendor alias like
 * `@WinPostMapping` yields no route on this base regardless of how its value
 * folds (#2883). Folding and alias recognition compose; neither implies the
 * other.
 *
 * Import shapes consumed:
 *   import com.winning.opt.diagnosis.api.constants.ApiPathConstants;
 *   import static com.winning.opt.diagnosis.api.constants.ApiPathConstants.API_CIS_V1;
 *   import com.winning.opt.diagnosis.api.constants.*;
 *
 * Keying (KTD4 parity with the Python binding): the repo map is keyed by
 * unique POSIX file path. A Java import `com.a.b.CONSTS` resolves to the file
 * whose path ends with `com/a/b/CONSTS.java`; when 2+ files share that suffix
 * the import is ambiguous and returns null (skip floor), never a wrong path.
 */

import type Parser from 'tree-sitter';
import { unquoteSpringLiteral } from './spring-shared.js';
import {
  MAX_FOLD_LENGTH,
  type ImportBinding,
  type ImportResolver,
  type ModuleConstants,
  type Operand,
  type RepoConstants,
  unfoldableDeclarationsOf,
} from './constant-resolver.js';

export type {
  ImportBinding,
  ModuleConstants,
  Operand,
  RepoConstants,
} from './constant-resolver.js';

export interface JavaModuleConstants extends ModuleConstants {
  /** Declaration keys whose initializer exists but cannot be folded. */
  readonly unfoldableDeclarations: ReadonlySet<string>;
  /** The file's declared `package`, or `''` when it declares none (the default package). */
  readonly javaPackage: string;
  /** Simple names of the file's top-level types: the members it adds to its package. */
  readonly javaTopLevelTypes: ReadonlySet<string>;
  /** Those another package can import. */
  readonly javaPublicTypes: ReadonlySet<string>;
  /** What `import a.b.*;` names, without `.*`: a package, or a type that matches none. */
  readonly javaPackageImports: readonly string[];
  /** The worker retains declaration-only entries under this shared key. */
  readonly topLevelDeclarations: ReadonlySet<string>;
  /** Simple names for callers without a reference site. */
  readonly javaDeclaredTypes: ReadonlySet<string>;
  /** Full type path → fields. A non-constant field still shadows an outer field. */
  readonly javaTypes: ReadonlyMap<string, ReadonlyMap<string, readonly Operand[] | null>>;
  /** Full type path → what decides which member types it has and hands down. */
  readonly javaHierarchy: ReadonlyMap<string, JavaTypeHeader>;
}

interface JavaTypeHeader {
  /** Superclass and interfaces as written, without type arguments. */
  readonly supertypes: readonly string[];
  /** Whether a subtype inherits it as a member type (JLS 8.5). */
  readonly inherited: 'always' | 'same-package' | 'never';
}

const JAVA_TYPE_DECLARATIONS = new Set([
  'class_declaration',
  'interface_declaration',
  'enum_declaration',
  'record_declaration',
  'annotation_type_declaration',
]);

interface JavaDeclarations {
  javaPackage: string;
  readonly javaTopLevelTypes: Set<string>;
  readonly javaPublicTypes: Set<string>;
  readonly javaDeclaredTypes: Set<string>;
}

function newJavaDeclarations(): JavaDeclarations {
  return {
    javaPackage: '',
    javaTopLevelTypes: new Set(),
    javaPublicTypes: new Set(),
    javaDeclaredTypes: new Set(),
  };
}

const NAME_PARTS = new Set([
  'identifier',
  'type_identifier',
  'scoped_identifier',
  'scoped_type_identifier',
  'generic_type',
]);

/** The dotted name of a package, an import or a type, without the comments,
 * annotations and type arguments that can stand between its segments. */
function qualifiedName(node: Parser.SyntaxNode): string {
  const parts = node.namedChildren.filter((child) => NAME_PARTS.has(child.type));
  return parts.length ? parts.map((part) => qualifiedName(part)).join('.') : node.text;
}

const JAVA_SUPERTYPE_CLAUSES = new Set(['superclass', 'super_interfaces', 'extends_interfaces']);

function javaTypeHeader(type: Parser.SyntaxNode): JavaTypeHeader {
  const supertypes = type.namedChildren
    .filter((clause) => JAVA_SUPERTYPE_CLAUSES.has(clause.type))
    .flatMap((clause) => clause.namedChildren)
    .flatMap((child) => (child.type === 'type_list' ? child.namedChildren : [child]))
    .filter((child) => !child.isExtra)
    .map((child) => qualifiedName(child));
  const outer = type.parent?.type;
  const modifiers = type.namedChildren.find((c) => c.type === 'modifiers')?.children ?? [];
  const has = (...names: string[]) => modifiers.some((c) => names.includes(c.type));
  let inherited: JavaTypeHeader['inherited'] = has('private') ? 'never' : 'same-package';
  if (outer === 'interface_body' || outer === 'annotation_type_body' || has('public', 'protected'))
    inherited = 'always';
  return { supertypes, inherited };
}

/** Only declarations directly under the compilation unit contribute to its package. */
function recordJavaDeclaration(
  node: Parser.SyntaxNode,
  into: JavaDeclarations,
  atTopLevel: boolean,
): string | undefined {
  if (node.type === 'package_declaration') {
    const id = node.namedChildren.find(
      (c) => c.type === 'scoped_identifier' || c.type === 'identifier',
    );
    if (atTopLevel && id) into.javaPackage = qualifiedName(id);
    return;
  }
  if (!JAVA_TYPE_DECLARATIONS.has(node.type)) return;
  const typeName = node.childForFieldName('name')?.text;
  if (!typeName) return;
  into.javaDeclaredTypes.add(typeName);
  if (atTopLevel) {
    into.javaTopLevelTypes.add(typeName);
    const modifiers = node.namedChildren.find((c) => c.type === 'modifiers');
    if (modifiers?.children.some((c) => c.type === 'public')) into.javaPublicTypes.add(typeName);
  }
  return typeName;
}

// Use Java's lexical whitespace. JavaScript's \s also matches U+FEFF, which
// would let whitespace and identifier runs backtrack over the same character.
const STRING_FIELD_RE =
  /\bString(?:[ \t\r\n\f]+[\p{ID_Continue}\p{Sc}\p{Cf}]+[ \t\r\n\f]*[,=/[]|[ \t\r\n\f]*\/)/u;

/**
 * Cheap definition gate shared by the group prepass and ingestion. Annotations,
 * comments and modifier order make adjacency unreliable. The tree checks the
 * actual field, including implicit static final fields in interfaces.
 */
export function isJavaConstantFile(source: string): boolean {
  return (
    source.includes('=') &&
    STRING_FIELD_RE.test(source) &&
    (/\binterface\b/.test(source) || (/\bstatic\b/.test(source) && /\bfinal\b/.test(source)))
  );
}

/**
 * The Java {@link ImportResolver}: map a fully-qualified import specifier to
 * the unique file key it refers to, or null when it cannot be pinned to
 * exactly one file.
 *
 * `com.winning.opt.X.ApiPathConstants` → the file key ending in
 * `com/winning/opt/X/ApiPathConstants.java`. Because the repo map is
 * file-path-keyed and Maven multi-module trees repeat package roots across
 * modules (`winning-opt-a/.../api/constants/ApiPathConstants.java` and
 * `winning-opt-b/.../api/constants/ApiPathConstants.java`), suffix matching
 * stays UNIQUE-suffix: an import whose full package+class path matches N files
 * in N different modules cannot be pinned, so it returns null — the skip floor
 * this module promises, never a wrong path.
 *
 * A nearest-shared-directory tie-break was tried here and removed on review:
 * javac resolves duplicate FQNs by CLASSPATH ORDER, not directory proximity, so
 * a `src/test` fixture copy or a module that merely sits closer in the tree can
 * outrank the real dependency and yield a silently wrong literal. In a resolver
 * whose whole contract is skip-or-correct, a plausible guess is the one answer
 * that cannot be allowed.
 */
export const resolveJavaImport: ImportResolver = (_importingFileKey, moduleSpec, repoKeys) => {
  // A static import `a.b.C.CONST` names the class as all-but-last segment;
  // a plain import `a.b.C` names the class as last segment. Both resolve to
  // a file ending `a/b/C.java`; treating the whole spec as a path and
  // trimming the last segment when the direct hit fails covers both shapes.
  const asPath = moduleSpec.replace(/\./g, '/');
  const classFile = `${asPath}.java`;

  // Compare in POSIX space: on Windows the repo keys can carry backslash
  // separators, which would otherwise never match a '/'-joined class file
  // (observed as 675 calls with zero hits on a backslash-keyed repo).
  const toPosix = (p: string): string => p.replace(/\\/g, '/');

  // Exact package-path suffix match, unique or nothing.
  let hit: string | null = null;
  for (const key of repoKeys) {
    const posixKey = toPosix(key);
    if (posixKey === classFile || posixKey.endsWith(`/${classFile}`)) {
      if (hit !== null) return null; // 2+ modules carry this FQN — unresolvable
      hit = key;
    }
  }
  return hit;
};

/**
 * Is `node` a Java string literal (`"..."`), and if so what value does the
 * route layer give it?
 *
 * tree-sitter-java splits a `string_literal` AROUND its `escape_sequence`
 * children, so joining `string_fragment`s alone silently DELETES every escape:
 * `"/user/{id:\\d+}"` — the standard Spring path-variable regex constraint —
 * folded to `/user/{id:d+}`, and a pure-escape literal (`"\\t"`) folded to the
 * empty string. Slicing the quotes off the raw text keeps the source spelling,
 * which is precisely what the LITERAL path does
 * ({@link unquoteSpringLiteral}) — so `@GetMapping(ApiPaths.USER_REGEX)` and
 * `@GetMapping("/user/{id:\\d+}")` now emit the same path for the same Java
 * source instead of two spellings the graph cannot reconcile. Same
 * `string_fragment`-join trap as the NestJS one in #3017.
 */
function stringLiteralValue(node: Parser.SyntaxNode): string | null {
  if (node.type !== 'string_literal') return null;
  // A Java text block is also a `string_literal` here, and `unquoteSpringLiteral`
  // has a `"""` arm that would hand back the raw block — leading newline and
  // incidental indentation included, both of which Java strips. Nothing
  // downstream normalizes that, so it would publish a Route at a path like
  // "\n      /api/v1/x\n    ". The old fragment-join returned '' here, which
  // floored to skip; keep that floor rather than trade it for a wrong path.
  if (node.text.startsWith('"""')) return null;
  return unquoteSpringLiteral(node.text);
}

export { stringLiteralValue as javaRouteStringLiteral };

/**
 * Flatten a qualified-name expression (`ApiPaths`, `com.example.ApiPaths`) to
 * its dotted text, or null when any segment is not a plain identifier (calls,
 * `this`, array access, generics — not a static constant shape).
 */
function flattenQualifiedIdentifier(node: Parser.SyntaxNode): string | null {
  if (node.type === 'identifier') return node.text;
  if (node.type === 'field_access') {
    const object = node.childForFieldName('object');
    const field = node.childForFieldName('field');
    if (object && field) {
      const head = flattenQualifiedIdentifier(object);
      return head === null ? null : `${head}.${field.text}`;
    }
  }
  return null;
}

/**
 * Parse a Java constant initializer into an operand list, or null when it is
 * not a foldable string expression. Handles a bare string literal, a bare
 * identifier (`X = Y`), qualified/static-import-free references
 * (`X = CONSTS.Y` — recorded as ONE ref named `CONSTS.Y`), and
 * left-associative `+` chains of the three. Everything else — numbers, calls,
 * ternaries, method refs, `String.format`, enum constants — returns null,
 * which makes the constant unresolvable (→ skip floor), never a wrong value.
 */
export function parseJavaConstOperands(
  node: Parser.SyntaxNode | null | undefined,
  depth = 0,
): Operand[] | null {
  if (!node) return null;
  if (depth > 64) return null;
  if (node.type === 'string_literal') {
    const value = stringLiteralValue(node);
    return value === null ? null : [{ kind: 'literal', value }];
  }
  if (node.type === 'identifier') {
    return [{ kind: 'ref', name: node.text }];
  }
  // `CONSTS.FIELD` — field_access in tree-sitter-java for expressions. The
  // object side may itself be a chain (`com.example.ApiPaths` parses as
  // nested field_access), so flatten recursively: every segment must be a
  // plain identifier/keyword to qualify (a call `f().X`, `this.X`, or an
  // array access object side is not a constant shape → null, skip floor).
  if (node.type === 'field_access') {
    const object = node.childForFieldName('object');
    const field = node.childForFieldName('field');
    if (object && field) {
      const objectName = flattenQualifiedIdentifier(object);
      if (objectName !== null) return [{ kind: 'ref', name: `${objectName}.${field.text}` }];
    }
    return null;
  }
  if (node.type === 'binary_expression') {
    const isPlus = (node.children ?? []).some((c) => c.type === '+');
    if (!isPlus) return null;
    const left = parseJavaConstOperands(node.childForFieldName('left'), depth + 1);
    const right = parseJavaConstOperands(node.childForFieldName('right'), depth + 1);
    if (left === null || right === null) return null;
    return [...left, ...right];
  }
  return null;
}

/** A route crosses the parse-worker boundary before it is folded. Keep its
 * enclosing type on references, without changing other languages' operands. */
type JavaOperand = Operand & { readonly javaOwner?: string };

export function parseJavaRouteOperands(node: Parser.SyntaxNode | undefined): JavaOperand[] | null {
  const operands = parseJavaConstOperands(node);
  if (!node || !operands?.some((op) => op.kind === 'ref')) return operands;
  const names: string[] = [];
  const types = [...JAVA_TYPE_DECLARATIONS];
  for (let type = node.closest(types); type; type = type.closest(types)) {
    const name = type.childForFieldName('name')?.text;
    if (!name) return null;
    names.push(name);
  }
  names.reverse();
  const javaOwner = names.join('.');
  return operands.map((op) => (op.kind === 'ref' ? { ...op, javaOwner } : op));
}

/** Retain both the public file-level aliases and the exact owner of each field. */
export function extractJavaModuleConstants(tree: Parser.Tree): JavaModuleConstants {
  const literals = new Map<string, string>();
  const exprs = new Map<string, readonly Operand[]>();
  const imports = new Map<string, ImportBinding>();
  const unfoldableDeclarations = new Set<string>();

  // On-demand static imports (`import static a.b.C.*`) — expanded post-map
  // by expandJavaWildcardStaticImports below.
  const wildcardImports: string[] = [];
  const javaPackageImports: string[] = [];

  const declarations = newJavaDeclarations();
  const javaTypes = new Map<string, Map<string, readonly Operand[] | null>>();
  const javaHierarchy = new Map<string, JavaTypeHeader>();

  // Imports are direct children of the compilation unit.
  const walkImports = (node: Parser.SyntaxNode): void => {
    if (node.type === 'import_declaration') {
      // import a.b.C;  |  import static a.b.C;  |  import static a.b.C.F;
      // import static a.b.C.*;  — asterisk is a sibling of scoped_identifier
      // (tree-sitter-java), not the last path segment. Same detection as
      // import-decomposer.ts (`static-wildcard`).
      const isStatic = node.children.some((c) => c.type === 'static' && c.text === 'static');
      const isWildcard = node.children.some((c) => c.type === 'asterisk');
      const scoped =
        node.children.find((c) => c.type === 'scoped_identifier') ??
        node.children.find((c) => c.type === 'identifier');
      if (scoped) {
        const text = qualifiedName(scoped);
        if (isStatic && isWildcard) {
          // Class FQN only — members are materialized post-map.
          if (text.length > 0 && !wildcardImports.includes(text)) {
            wildcardImports.push(text);
          }
        } else if (isWildcard) {
          javaPackageImports.push(text);
        } else {
          const lastDot = text.lastIndexOf('.');
          const fqn = text.slice(0, lastDot);
          const name = text.slice(lastDot + 1);
          if (isStatic) {
            // Preserve the declaring type in the target lookup. Constants from
            // multiple types share one file-level map, so a bare `F` could
            // otherwise resolve to a sibling type's flattened field.
            const declaringClass = fqn.slice(fqn.lastIndexOf('.') + 1);
            imports.set(name, {
              module: fqn,
              originalName: `${declaringClass}.${name}`,
            });
          } else {
            // import a.b.C → module IS the class FQN; originalName is the class
            // simple name. resolveJavaImport maps `a.b.C` → `a/b/C.java`.
            imports.set(name, { module: text, originalName: name });
          }
        }
      }
    }
  };
  for (const child of tree.rootNode.namedChildren) walkImports(child);

  // Pass 2: constants. A field declaration is a constant when it is
  // `static final` (explicit) or inside an interface (implicit).
  const isStaticFinal = (modifiers: Parser.SyntaxNode | null | undefined): boolean => {
    if (!modifiers) return false;
    let sawStatic = false;
    let sawFinal = false;
    for (const m of modifiers.children ?? []) {
      if (m.type === 'static') sawStatic = true;
      if (m.type === 'final') sawFinal = true;
    }
    return sawStatic && sawFinal;
  };

  const collectFieldConstants = (
    member: Parser.SyntaxNode,
    declaringClass: string,
    fields: Map<string, readonly Operand[] | null>,
  ): void => {
    const type = member.childForFieldName('type');
    const typeName = type && qualifiedName(type);
    const constant =
      (typeName === 'String' || typeName === 'java.lang.String') &&
      (member.type === 'constant_declaration' ||
        isStaticFinal(member.children.find((c) => c.type === 'modifiers')));
    for (const decl of member.namedChildren) {
      if (decl.type !== 'variable_declarator') continue;
      const name = decl.childForFieldName('name')?.text;
      if (!name) continue;
      const operands = constant ? parseJavaConstOperands(decl.childForFieldName('value')) : null;
      fields.set(name, operands);
      if (!constant) continue;

      // Keep legacy aliases for file-level callers. The last declaration replaces
      // both maps, including a non-foldable rebind that shadows a static import.
      if (!operands) imports.delete(name);
      for (const key of [name, `${declaringClass}.${name}`]) {
        literals.delete(key);
        exprs.delete(key);
        if (!operands) {
          unfoldableDeclarations.add(key);
          continue;
        }
        unfoldableDeclarations.delete(key);
        if (operands.length === 1 && operands[0].kind === 'literal') {
          literals.set(key, operands[0].value);
        } else {
          exprs.set(key, operands);
        }
      }
    }
  };

  const walkEnumConstantBodies = (body: Parser.SyntaxNode, owner: string): void => {
    for (const item of body.namedChildren) {
      if (item.type !== 'enum_constant') continue;
      const itemBody = item.childForFieldName('body');
      if (itemBody) walkTypes(itemBody, `${owner}.${item.childForFieldName('name')?.text}`);
    }
  };

  // Only member types are visible through their enclosing type. Method-local
  // classes cannot shadow another method's mapping, so skip method bodies.
  const walkTypes = (node: Parser.SyntaxNode, enclosing: string): void => {
    for (const child of node.namedChildren) {
      const name = recordJavaDeclaration(child, declarations, !enclosing);
      if (!name) continue;
      const body = child.childForFieldName('body');
      if (!body) continue;
      const owner = enclosing ? `${enclosing}.${name}` : name;
      const fields = new Map<string, readonly Operand[] | null>();
      javaTypes.set(owner, fields);
      javaHierarchy.set(owner, javaTypeHeader(child));
      const members = body.namedChildren.find((c) => c.type === 'enum_body_declarations') ?? body;
      for (const member of members.namedChildren) {
        if (member.type === 'field_declaration' || member.type === 'constant_declaration') {
          collectFieldConstants(member, name, fields);
        }
      }
      walkTypes(members, owner);
      if (child.type === 'enum_declaration') walkEnumConstantBodies(body, owner);
    }
  };
  walkTypes(tree.rootNode, '');

  return {
    literals,
    exprs,
    imports,
    wildcardImports,
    unfoldableDeclarations,
    ...declarations,
    javaPackageImports,
    topLevelDeclarations: declarations.javaTopLevelTypes,
    javaTypes,
    javaHierarchy,
  };
}

/**
 * Per-fold state. Mirrors the guards the agnostic core carries in `foldName`,
 * which this binding stopped delegating to once it had to resolve qualified
 * operands itself:
 *
 *  - `memo` caches SUCCESSES only and is never popped. Without it a
 *    shared-descendant DAG (`X_k = X_{k+1} + X_{k+1}`) re-folds each child once
 *    per reference — O(2^depth) — and {@link MAX_FOLD_LENGTH} cannot save it,
 *    because a chain whose intermediate values are the empty string never
 *    accumulates any output. Measured before this state existed: one route over
 *    a 31-line constants file took 2.7 s at 26 levels and 11 s at 28, on the
 *    main thread, per file. A `null` may be transient (a name that cycles on one
 *    branch can resolve on another), so caching it would be unsound.
 *  - `visited` is the ACTIVE resolution stack, popped on unwind, so diamonds
 *    fold instead of false-cycling while true cycles still terminate.
 *
 * The repository index is shared. Only the recursion guards and successful
 * values belong to this one expression.
 */
interface JavaFoldState {
  readonly repo: RepoConstants;
  readonly index: JavaConstantIndex;
  readonly visited: Set<string>;
  readonly memo: Map<string, string>;
  /** Member types looked up so far. An entry is null while its own lookup runs. */
  readonly memberTypes: Map<string, JavaTypeRef | null | undefined>;
}

/** A type declaration: its file and its full path there. */
interface JavaTypeRef {
  readonly file: string;
  readonly path: string;
}

// An index belongs to one prepared snapshot. An unprepared map may still gain
// competing declarations between calls, so keep those lookups fresh.
const preparedIndexes = new WeakMap<RepoConstants, JavaConstantIndex>();

function newFoldState(
  repo: RepoConstants,
  index = preparedIndexes.get(repo) ?? buildJavaConstantIndex(repo),
): JavaFoldState {
  return { repo, index, visited: new Set(), memo: new Map(), memberTypes: new Map() };
}

/** Missing facts mean unknown. Kotlin requires its own `packageName` before
 * indexing top-level declarations, so keep the package key Java-specific. */
function javaDeclarationsOf(mc: ModuleConstants | undefined): JavaModuleConstants | null {
  const facts = mc as Partial<JavaModuleConstants> | undefined;
  if (
    typeof facts?.javaPackage !== 'string' ||
    !(facts.javaTopLevelTypes instanceof Set) ||
    !(facts.javaPublicTypes instanceof Set) ||
    !(facts.javaDeclaredTypes instanceof Set) ||
    !(facts.javaTypes instanceof Map) ||
    !(facts.javaHierarchy instanceof Map) ||
    !Array.isArray(facts.javaPackageImports)
  ) {
    return null;
  }
  return facts as JavaModuleConstants;
}

/** Count declarations before looking at fields. Even an empty or int-only
 * type can hide a string constant in another module. Null marks ambiguity. */
function packageTypesOf(repo: RepoConstants): JavaConstantIndex['byPackage'] {
  const byPackage = new Map<string, Map<string, string | null>>();
  for (const [key, mc] of repo) {
    const facts = javaDeclarationsOf(mc);
    if (!facts || facts.javaPackage === '') continue;
    let types = byPackage.get(facts.javaPackage);
    if (!types) {
      types = new Map();
      byPackage.set(facts.javaPackage, types);
    }
    for (const typeName of facts.javaTopLevelTypes) {
      types.set(typeName, types.has(typeName) ? null : key);
    }
  }
  return byPackage;
}

/** The type that encloses `path`, or `''` for a top-level one. */
const enclosingType = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('.')));

/** Whether a subtype declared in `javaPackage` inherits `member`. */
function handsDown(member: JavaTypeRef, javaPackage: string, state: JavaFoldState): boolean {
  const facts = javaDeclarationsOf(state.repo.get(member.file));
  const inherited = facts?.javaHierarchy.get(member.path)?.inherited;
  return (
    inherited === 'always' || (inherited === 'same-package' && facts?.javaPackage === javaPackage)
  );
}

/**
 * The member type `name` that `type` inherits (JLS 8.5). Null when it cannot be told: two
 * supertypes hand down different ones, or a supertype is not indexed while some indexed type has a
 * member of that name.
 */
function inheritedType(
  type: JavaTypeRef,
  name: string,
  state: JavaFoldState,
): JavaTypeRef | null | undefined {
  if (!state.index.memberTypeNames.has(name)) return undefined;
  const facts = javaDeclarationsOf(state.repo.get(type.file));
  const header = facts?.javaHierarchy.get(type.path);
  if (!facts || !header) return null;
  let found: JavaTypeRef | undefined;
  let unknown = false;
  for (const written of header.supertypes) {
    const supertype = typeNamed(type.file, enclosingType(type.path), written, state);
    const member = supertype ? memberType(supertype, name, state) : null;
    if (member === null) unknown = true;
    if (!member || !handsDown(member, facts.javaPackage, state)) continue;
    if (found && (found.file !== member.file || found.path !== member.path)) return null;
    found = member;
  }
  return found ?? (unknown ? null : undefined);
}

/** The member type `name` of `type`: its own, else the one it inherits. */
function memberType(
  type: JavaTypeRef,
  name: string,
  state: JavaFoldState,
): JavaTypeRef | null | undefined {
  const path = `${type.path}.${name}`;
  if (javaDeclarationsOf(state.repo.get(type.file))?.javaHierarchy.has(path)) {
    return { file: type.file, path };
  }
  const key = `${type.file}::${path}`;
  if (state.memberTypes.has(key)) return state.memberTypes.get(key);
  state.memberTypes.set(key, null);
  const inherited = inheritedType(type, name, state);
  state.memberTypes.set(key, inherited);
  return inherited;
}

/** The type a supertype clause names, seen from inside `scope`. */
function typeNamed(
  file: string,
  scope: string,
  name: string,
  state: JavaFoldState,
): JavaTypeRef | null | undefined {
  const facts = javaDeclarationsOf(state.repo.get(file));
  if (!facts) return undefined;
  const [head, ...members] = name.split('.');
  let type: JavaTypeRef | null | undefined;
  for (let at = scope; at && type === undefined; at = enclosingType(at)) {
    type = memberType({ file, path: at }, head, state);
  }
  if (type === undefined && facts.javaTopLevelTypes.has(head)) type = { file, path: head };
  if (type !== undefined) return memberPath(type, members, state);
  const imported = facts.imports.get(head);
  if (imported) {
    // A static import names the member after its class: `a.b.C` and `C.Member`.
    const member = imported.originalName.indexOf('.');
    const suffix = member < 0 ? '' : imported.originalName.slice(member);
    return typeOfFullName(`${imported.module}${suffix}.${members.join('.')}`, state);
  }
  const packaged = packageType(facts, head, state);
  if (packaged === undefined) return typeOfFullName(name, state);
  return packaged && memberPath({ file: packaged, path: head }, members, state);
}

/** Follow `members` from `type`, inherited ones included. */
function memberPath(
  type: JavaTypeRef | null | undefined,
  members: readonly string[],
  state: JavaFoldState,
): JavaTypeRef | null | undefined {
  return members.reduce((outer, name) => outer && memberType(outer, name, state), type);
}

function typeOfFullName(name: string, state: JavaFoldState): JavaTypeRef | null | undefined {
  const parts = name.split('.').filter(Boolean);
  for (let cut = 1; cut < parts.length; cut++) {
    const types = state.index.byPackage.get(parts.slice(0, cut).join('.'));
    const file = types?.get(parts[cut]);
    if (file === undefined) continue;
    return file && memberPath({ file, path: parts[cut] }, parts.slice(cut + 1), state);
  }
  return undefined;
}

/** Whether a type around the name may inherit `head`, which would come before a package import. */
function mayInherit(
  fileKey: string,
  facts: JavaModuleConstants,
  owner: string | undefined,
  head: string,
  state: JavaFoldState,
): boolean {
  // Without a lexical site, the name can be in any type of the file.
  const around = owner === undefined ? [...facts.javaHierarchy.keys()] : [];
  for (let scope = owner; scope; scope = enclosingType(scope)) around.push(scope);
  return around.some((path) => inheritedType({ file: fileKey, path }, head, state) !== undefined);
}

/**
 * Match a declared package and top-level name, independent of the source path. A type of the
 * file's own package shadows one that a package import supplies (JLS 6.4.1), and that import
 * supplies public types only (JLS 7.5.2).
 */
function packageType(
  facts: JavaModuleConstants,
  typeName: string,
  state: JavaFoldState,
): string | null | undefined {
  // Types of the unnamed package are not indexed, so a competing one would go unseen.
  if (facts.javaPackage === '') return undefined;
  const { byPackage } = state.index;
  const own = byPackage.get(facts.javaPackage)?.get(typeName);
  if (own !== undefined) return own;
  const imported = new Set<string | null>();
  for (const name of facts.javaPackageImports) {
    const file = byPackage.get(name)?.get(typeName);
    if (file === undefined) continue;
    const types = file === null ? null : javaDeclarationsOf(state.repo.get(file));
    if (!types || types.javaPublicTypes.has(typeName)) imported.add(file);
  }
  return imported.size > 1 ? null : [...imported][0];
}

function packageTypeFile(
  fileKey: string,
  typeName: string,
  state: JavaFoldState,
  owner: string | undefined,
): string | null | undefined {
  const mc = state.repo.get(fileKey);
  const facts = javaDeclarationsOf(mc);
  if (!mc || !facts || facts.javaPackage === '') return undefined;
  // A caller without a lexical site cannot rule out a same-file shadow.
  if (
    owner === undefined &&
    (facts.javaDeclaredTypes.has(typeName) ||
      mc.literals.has(typeName) ||
      mc.exprs.has(typeName) ||
      unfoldableDeclarationsOf(mc).has(typeName))
  )
    return undefined;
  const target = packageType(facts, typeName, state);
  const own = state.index.byPackage.get(facts.javaPackage)?.has(typeName);
  return target && !own && mayInherit(fileKey, facts, owner, typeName, state) ? null : target;
}

/** An explicit import binds the head even when the member cannot be folded. */
function resolveImportedMember(
  fileKey: string,
  head: string,
  tail: string,
  state: JavaFoldState,
  depth: number,
): string | null | undefined {
  const imp = state.repo.get(fileKey)?.imports.get(head);
  if (!imp) return undefined;
  const targetFile = state.index.byModule.get(imp.module);
  if (!targetFile) return null;
  return resolveWithState(targetFile, `${head}.${tail}`, state, depth + 1);
}

/** Keep the complete owner: Paths.Api.X and Paths.Internal.Api.X are distinct. */
function resolvePackageMember(
  fileKey: string,
  head: string,
  tail: string,
  state: JavaFoldState,
  depth: number,
  owner: string | undefined,
): string | null | undefined {
  const target = packageTypeFile(fileKey, head, state, owner);
  if (target === undefined || target === null) return target;
  return resolveWithState(target, `${head}.${tail}`, state, depth + 1);
}

/**
 * Search from the innermost type out. A field can obscure a type name (null).
 * Only an unbound name (undefined) can be looked up outside these scopes.
 */
function localFieldOwner(
  fileKey: string,
  facts: JavaModuleConstants,
  owner: string | undefined,
  name: string,
  state: JavaFoldState,
): JavaTypeRef | null | undefined {
  const dot = name.indexOf('.');
  const head = dot < 0 ? name : name.slice(0, dot);
  const qualifier = name.slice(0, name.lastIndexOf('.'));
  for (let scope = owner; scope; scope = enclosingType(scope)) {
    const type = { file: fileKey, path: scope };
    if (facts.javaTypes.get(scope)?.has(head)) return dot < 0 ? type : null;
    const member = dot > 0 && memberType(type, head, state);
    if (member) return { ...member, path: member.path + qualifier.slice(head.length) };
  }
  if (dot > 0 && facts.javaTopLevelTypes.has(head)) return { file: fileKey, path: qualifier };
  return undefined;
}

/**
 * Resolve a single Java constant referenced in `fileKey` to its literal string
 * value, folding `+` concatenation and following import chains via
 * {@link resolveJavaImport}, or null when it cannot be fully folded.
 *
 * `name` may be simple (`DIAGNOSIS_SAVE_V1`, resolved via static import or
 * same-file constant) or qualified (`ApiPathConstants.DIAGNOSIS_SAVE_V1`,
 * resolved via the class import + the target file's qualified alias).
 */
export function resolveJavaConstant(
  fileKey: string,
  name: string,
  repo: RepoConstants,
  depth = 0,
): string | null {
  return resolveWithState(fileKey, name, newFoldState(repo), depth);
}

function resolveWithState(
  fileKey: string,
  name: string,
  state: JavaFoldState,
  depth: number,
  owner?: string,
): string | null {
  if (depth > 32) return null;
  const guard = `${fileKey}::${owner ?? ''}::${name}`;
  const memoized = state.memo.get(guard);
  if (memoized !== undefined) return memoized;
  if (state.visited.has(guard)) return null; // cycle: `name` is on the active stack
  state.visited.add(guard);
  try {
    const result = computeJavaFold(fileKey, name, state, depth, owner);
    if (result !== null) state.memo.set(guard, result);
    return result;
  } finally {
    state.visited.delete(guard);
  }
}

function computeJavaFold(
  fileKey: string,
  name: string,
  state: JavaFoldState,
  depth: number,
  owner?: string,
): string | null {
  const mc = state.repo.get(fileKey);
  const facts = javaDeclarationsOf(mc);
  if (facts) {
    const declaring = localFieldOwner(fileKey, facts, owner, name, state);
    if (declaring === null) return null;
    if (declaring !== undefined) {
      const { file, path } = declaring;
      const field = name.slice(name.lastIndexOf('.') + 1);
      const operands = javaDeclarationsOf(state.repo.get(file))?.javaTypes.get(path)?.get(field);
      if (!operands) return null;
      if (operands.length === 1 && operands[0].kind === 'literal') return operands[0].value;
      return foldOperands(file, operands, state, depth + 1, path);
    }
  }

  const dot = name.indexOf('.');
  if (dot > 0) {
    const head = name.slice(0, dot);
    const tail = name.slice(dot + 1);
    const imported = resolveImportedMember(fileKey, head, tail, state, depth);
    if (imported !== undefined) return imported;
    const packaged = resolvePackageMember(fileKey, head, tail, state, depth, owner);
    if (packaged !== undefined) return packaged;

    // Try the longest class prefix of a fully qualified reference.
    const parts = name.split('.');
    for (let cut = parts.length - 2; cut >= 1; cut--) {
      const fqn = parts.slice(0, cut + 1).join('.');
      const target = state.index.byModule.get(fqn);
      if (target === null) return null;
      if (target !== undefined) {
        return resolveWithState(target, parts.slice(cut).join('.'), state, depth + 1);
      }
    }
  }

  if (!mc) return null;
  // File-level aliases can name a sibling's field. Use them only when the
  // caller supplied no lexical site or the entry predates scope information.
  if (owner === undefined || !facts) {
    const literal = mc.literals.get(name);
    if (literal !== undefined) return literal;
    const expr = mc.exprs.get(name);
    if (expr !== undefined) return foldOperands(fileKey, expr, state, depth + 1);
    if (unfoldableDeclarationsOf(mc).has(name)) return null;
  }
  const imp = mc.imports.get(name);
  if (!imp) return null;
  const target = state.index.byModule.get(imp.module);
  return target ? resolveWithState(target, imp.originalName, state, depth + 1) : null;
}

/**
 * Concatenate an operand list, resolving each `ref` through the qualified-aware
 * walk so `Class.CONST` works at every position, not just at the entry point.
 *
 * Bounded by {@link MAX_FOLD_LENGTH}: the depth cap bounds RECURSION but not
 * OUTPUT, which grows multiplicatively (`X = A + A; A = B + B; …`), so a
 * pathological chain would build a gigabyte-scale string before any cap fired.
 * Overrun floors to null (#2393).
 */
function foldOperands(
  fileKey: string,
  operands: readonly JavaOperand[],
  state: JavaFoldState,
  depth: number,
  owner?: string,
): string | null {
  let out = '';
  for (const op of operands) {
    if (op.kind === 'literal') {
      out += op.value;
    } else {
      const piece = resolveWithState(fileKey, op.name, state, depth, op.javaOwner ?? owner);
      if (piece === null) return null;
      out += piece;
    }
    if (out.length > MAX_FOLD_LENGTH) return null;
  }
  return out;
}

/**
 * Fold an inline operand list (e.g. `API_CIS_V1 + "summary/save"`) against
 * `fileKey`, or null when any piece is unresolvable (skip floor).
 *
 * A resolved empty string is a valid method path. An empty operand list is unresolved.
 */
export function foldJavaOperands(
  fileKey: string,
  operands: readonly Operand[],
  repo: RepoConstants,
  index?: JavaConstantIndex,
): string | null {
  if (operands.length === 0) return null;
  return foldOperands(fileKey, operands, newFoldState(repo, index), 0);
}

/**
 * Constant-defining file keys used by Java import resolution.
 *
 * Build once per repo pass. Recomputing this set for every wildcard-importing
 * controller makes expansion quadratic in controller count.
 */
export function buildJavaConstantKeys(repo: RepoConstants): ReadonlySet<string> {
  const repoKeys = new Set<string>();
  for (const [key, target] of repo) {
    if (target.literals.size > 0 || target.exprs.size > 0) repoKeys.add(key);
  }
  return repoKeys;
}

/** Direct static members owned by `classSimple`, excluding nested-type members. */
function directJavaMembers(target: ModuleConstants, classSimple: string): Set<string> {
  const members = new Set<string>();
  const prefix = `${classSimple}.`;
  for (const map of [target.literals, target.exprs]) {
    for (const key of map.keys()) {
      if (!key.startsWith(prefix)) continue;
      const member = key.slice(prefix.length);
      if (member.length > 0 && !member.includes('.')) members.add(member);
    }
  }
  return members;
}

export interface JavaConstantIndex {
  readonly keys: ReadonlySet<string>;
  readonly byPackage: ReadonlyMap<string, ReadonlyMap<string, string | null>>;
  /** Simple names of the types declared inside another one. */
  readonly memberTypeNames: ReadonlySet<string>;
  /** Every resolvable path suffix as a dotted module name; null means ambiguous. */
  readonly byModule: ReadonlyMap<string, string | null>;
  /** Direct members by constant-defining file, built once for all importers. */
  readonly membersByFile: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Build all Java import suffixes once, turning repeated wildcard target lookup
 * from O(importers × constant files) into O(path segments + importers).
 */
export function buildJavaConstantIndex(repo: RepoConstants): JavaConstantIndex {
  const keys = buildJavaConstantKeys(repo);
  const byModule = new Map<string, string | null>();
  const membersByFile = new Map<string, ReadonlySet<string>>();
  for (const key of keys) {
    const normalized = key.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!normalized.endsWith('.java')) continue;
    const segments = normalized.slice(0, -'.java'.length).split('/');
    const classSimple = segments[segments.length - 1];
    const constants = repo.get(key);
    if (constants) membersByFile.set(key, directJavaMembers(constants, classSimple));
    // As with resolveJavaImport, every dot in a specifier denotes a path
    // separator. A directory named `a.b` cannot satisfy `import a.b.C`.
    for (let start = segments.length - 1; start >= 0; start--) {
      if (segments[start].includes('.')) break;
      const moduleName = segments.slice(start).join('.');
      const existing = byModule.get(moduleName);
      if (existing === undefined) byModule.set(moduleName, key);
      else if (existing !== key) byModule.set(moduleName, null);
    }
  }
  return {
    keys,
    byModule,
    membersByFile,
    byPackage: packageTypesOf(repo),
    memberTypeNames: memberTypeNamesOf(repo),
  };
}

function memberTypeNamesOf(repo: RepoConstants): Set<string> {
  const names = new Set<string>();
  for (const mc of repo.values()) {
    for (const path of javaDeclarationsOf(mc)?.javaHierarchy.keys() ?? []) {
      const dot = path.lastIndexOf('.');
      if (dot > 0) names.add(path.slice(dot + 1));
    }
  }
  return names;
}

export function expandJavaWildcardStaticImports(
  mc: ModuleConstants,
  _fileKey: string,
  repo: RepoConstants,
  index: JavaConstantIndex = buildJavaConstantIndex(repo),
): ModuleConstants {
  const wildcards = mc.wildcardImports;
  if (!wildcards || wildcards.length === 0) return mc;
  // Resolve targets against constant-DEFINING files only. Ingestion's harvest
  // also admits import-only files; measuring uniqueness over every key made
  // a duplicate empty FQN floor ingestion to skip while group still folded
  // (#2980 R4).
  const explicitImports = new Set(mc.imports.keys());
  const pending = new Map<string, ImportBinding | null>();
  for (const fqn of wildcards) {
    const targetKey = index.byModule.get(fqn) ?? null;
    if (targetKey === null) continue;
    const classSimple = fqn.slice(fqn.lastIndexOf('.') + 1);
    const members = index.membersByFile.get(targetKey);
    if (!members) continue;
    for (const name of members) {
      // Same-file declarations and explicit imports have higher precedence
      // than on-demand imports. An unfoldable declaration must remain a skip,
      // not be resurrected from a wildcard target.
      if (
        mc.literals.has(name) ||
        mc.exprs.has(name) ||
        unfoldableDeclarationsOf(mc).has(name) ||
        explicitImports.has(name)
      ) {
        continue;
      }
      const binding = { module: fqn, originalName: `${classSimple}.${name}` };
      const previous = pending.get(name);
      if (previous === undefined) pending.set(name, binding);
      else if (previous !== null && previous.module !== fqn) pending.set(name, null);
    }
  }
  for (const [name, binding] of pending) {
    if (binding !== null) mc.imports.set(name, binding);
  }
  return mc;
}

/** Ingestion prepares a language slice, then folds against a stable combined
 * repository. Index that second view once for the entire parse pass. */
export function foldPreparedJavaOperands(
  fileKey: string,
  operands: readonly Operand[],
  repo: RepoConstants,
): string | null {
  if (!preparedIndexes.has(repo)) preparedIndexes.set(repo, buildJavaConstantIndex(repo));
  return foldJavaOperands(fileKey, operands, repo);
}

/** Prepare or refresh every Java entry after assembling a repository. */
export function prepareJavaRouteConstants(repo: RepoConstants): JavaConstantIndex {
  const index = buildJavaConstantIndex(repo);
  preparedIndexes.set(repo, index);
  for (const [fileKey, mc] of repo) {
    expandJavaWildcardStaticImports(mc, fileKey, repo, index);
  }
  return index;
}
