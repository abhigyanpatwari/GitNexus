import type Parser from 'tree-sitter';
import { SupportedLanguages, type NameClaim } from 'gitnexus-shared';
import type { RenameOccurrence, RenameProvider, RenameSource } from '../../rename-provider.js';
import {
  createTreeSitterRenameSource,
  innermostRenameScope,
  nodeRange,
} from '../rename-tree-sitter.js';
import { graphRenameFamily } from '../rename-family.js';
import { simpleQualifiedName } from '../../scope-resolution/graph-bridge/ids.js';
import {
  buildGraphNodeLookup,
  qualifiedKey,
} from '../../scope-resolution/graph-bridge/node-lookup.js';
import { isExportedGoName } from './name-fallback-visibility.js';
import { goPackageDir, inferGoPackageName } from './package-clause.js';

const keywords = new Set(
  'break default func interface select case defer go map struct chan else goto package switch const fallthrough if range type continue for import return var'.split(
    ' ',
  ),
);
const names = new Set([
  'identifier',
  'type_identifier',
  'field_identifier',
  'package_identifier',
  'label_name',
]);
function role(node: Parser.SyntaxNode): RenameOccurrence['role'] {
  const parent = node.parent;
  if (node.type === 'label_name' || parent?.type === 'package_clause') return 'unrelated';
  if (parent?.type === 'import_spec') return 'alias';
  if (
    parent &&
    [
      'parameter_declaration',
      'variadic_parameter_declaration',
      'type_parameter_declaration',
    ].includes(parent.type) &&
    node.type === 'identifier'
  )
    return 'binding';
  return 'name';
}

const parseSource = createTreeSitterRenameSource({
  isName: (node) => names.has(node.type),
  skip: (node) => node.type === 'comment',
  role,
  reference,
});

function withLexicalClaims(source: RenameSource): RenameSource {
  const parameters = new Map<string, NameClaim[]>();
  for (const occurrence of source.occurrences) {
    if (occurrence.role !== 'binding' || !occurrence.node) continue;
    const scope = innermostRenameScope(source.parsed, occurrence.node);
    if (scope)
      parameters.set(scope, [
        ...(parameters.get(scope) ?? []),
        {
          name: occurrence.name,
          range: occurrence.range,
          kind: 'binding',
          purpose: occurrence.node.parent?.type === 'type_parameter_declaration' ? 'both' : 'value',
          hoisted: true,
        },
      ]);
  }
  return {
    ...source,
    parsed: {
      ...source.parsed,
      scopes: source.parsed.scopes.map((scope) => {
        const claims: NameClaim[] = [
          ...(scope.nameClaims ?? []),
          ...(parameters.get(scope.id) ?? []),
        ];
        for (const [name, bindings] of scope.bindings)
          for (const binding of bindings) {
            const { def } = binding;
            if (
              binding.origin !== 'local' ||
              !['Variable', 'Const'].includes(def.type) ||
              !def.declarationRange
            )
              continue;
            claims.push({
              name,
              range: def.declarationRange,
              kind: 'binding',
              purpose: 'value',
              ...(scope.kind === 'Module'
                ? { hoisted: true }
                : {
                    inactive: 'outer',
                    availableFrom: {
                      startLine: def.declarationRange.endLine,
                      startCol: def.declarationRange.endCol,
                    },
                  }),
            });
          }
        return { ...scope, nameClaims: claims };
      }),
    },
  };
}
function reference(node: Parser.SyntaxNode, source: RenameSource) {
  const parent = node.parent;
  if (
    !parent ||
    node.type === 'field_identifier' ||
    node.type === 'label_name' ||
    parent.type === 'import_spec' ||
    parent.type === 'package_clause'
  )
    return undefined;
  if (
    parent.childForFieldName('name')?.id === node.id &&
    ['function_declaration', 'method_declaration', 'var_spec', 'const_spec', 'type_spec'].includes(
      parent.type,
    )
  )
    return undefined;
  const inScope = innermostRenameScope(source.parsed, node);
  if (!inScope) return undefined;
  const range = nodeRange(node);
  return {
    name: node.text,
    nameRange: range,
    atRange: range,
    inScope,
    kind: 'read' as const,
    ...(node.type === 'type_identifier' ? { lookupPurpose: 'type' as const } : {}),
  };
}

type GoSourceFile = Pick<RenameSource, 'path' | 'content'>;

const packageKeys = new WeakMap<GoSourceFile, string | undefined>();

/**
 * A Go package is a directory plus its package clause: `api` and its external
 * test package `api_test` share a directory but cannot see each other's
 * unexported names. Undefined when the clause cannot be read, which proves no
 * package identity at all.
 */
function goPackageKey(file: GoSourceFile): string | undefined {
  if (packageKeys.has(file)) return packageKeys.get(file);
  const name = inferGoPackageName(file.content);
  const key = name === null ? undefined : `${goPackageDir(file.path)}\0${name}`;
  packageKeys.set(file, key);
  return key;
}

/**
 * Whether renaming `oldName` to `newName` stops `user` from naming a symbol
 * declared in `declaring`. Only an exported name crosses a package boundary, so
 * an exported-to-unexported rename is safe exactly when every use stays in the
 * declaring package. The re-resolution pass cannot catch this: it resolves the
 * unexported name back to the same declaration, so identity is unchanged while
 * the program no longer compiles.
 */
export function hidesExportFromPackage(input: {
  readonly oldName: string;
  readonly newName: string;
  readonly declaring: GoSourceFile | undefined;
  readonly user: GoSourceFile;
}): boolean {
  if (!isExportedGoName(input.oldName) || isExportedGoName(input.newName)) return false;
  if (input.declaring?.path === input.user.path) return false;
  const home = input.declaring && goPackageKey(input.declaring);
  return home === undefined || goPackageKey(input.user) !== home;
}

/**
 * cgo writes a C tag as `C.struct_tag`, `C.enum_tag` or `C.union_tag` and a C size as
 * `C.sizeof_T`, so a written name is never the spelling of the C declaration it denotes.
 */
function cgoCNames(name: string): readonly string[] {
  const sized = name.replace(/^sizeof_(?=.)/, '');
  const tagged = sized.replace(/^(?:struct|enum|union)_(?=.)/, '');
  return [...new Set([sized, tagged])].filter((spelling) => spelling !== name);
}

/** `Addr` before the colon in `http.Server{Addr: Addr}`, or a key of a map. */
function isLiteralKey(node: Parser.SyntaxNode | undefined): boolean {
  const element = node?.parent;
  return (
    element?.type === 'literal_element' &&
    element.parent?.type === 'keyed_element' &&
    element.parent.childForFieldName('key')?.id === element.id
  );
}

export const goRenameProvider: RenameProvider = {
  // An indexed C source may call a function exported with a cgo `//export` directive.
  interoperatesWithSourceProvider: (provider) => provider.id === SupportedLanguages.C,
  boundaryNames: (name, peer) =>
    [SupportedLanguages.C, SupportedLanguages.CPlusPlus].includes(peer.id) ? cgoCNames(name) : [],
  matchesGraphIdentity({ definition, node, graph, files }) {
    const ownName = definition.qualifiedName;
    if (!ownName) return false;
    const packageName = files
      .get(definition.filePath)
      ?.tree?.rootNode.namedChildren.find((child) => child.type === 'package_clause')
      ?.namedChildren.find((child) => child.type === 'package_identifier')?.text;
    if (node.properties.qualifiedName)
      return (
        node.properties.qualifiedName === (packageName ? `${packageName}.${ownName}` : ownName)
      );
    return (
      buildGraphNodeLookup(graph).get(qualifiedKey(definition.filePath, node.label, ownName)) ===
      node.id
    );
  },
  symbolFamily(context) {
    return graphRenameFamily(context, {
      matches: (left, right) =>
        !!left.ownerId &&
        !!right.ownerId &&
        simpleQualifiedName(left) === simpleQualifiedName(right) &&
        left.parameterCount === right.parameterCount,
    });
  },
  validateName(name) {
    if (!/^[_\p{L}][_\p{L}\p{Nd}]*$/u.test(name) || name === '_' || keywords.has(name))
      return { code: 'invalid_name', message: 'Choose a valid nonreserved Go identifier.' };
  },
  checkOccurrence({ selected, source, occurrence, target, files, newName }) {
    const oldName = simpleQualifiedName(target) ?? '';
    if (selected && ['Const', 'Variable'].includes(target.type) && isLiteralKey(occurrence.node))
      return {
        code: 'ambiguous_reference',
        message: `The key ${oldName} at ${source.path}:${occurrence.range.startLine} can name a struct field.`,
      };
    if (
      selected &&
      hidesExportFromPackage({
        oldName,
        newName,
        declaring: files.get(target.filePath),
        user: source,
      })
    )
      return {
        code: 'invalid_name',
        message: `Go exports an identifier only when it begins with a Unicode uppercase letter; ${newName} would hide ${oldName} from ${source.path}:${occurrence.range.startLine}, outside its declaring package.`,
      };
  },
  parseSource: async (input) => withLexicalClaims(await parseSource(input)),
};
