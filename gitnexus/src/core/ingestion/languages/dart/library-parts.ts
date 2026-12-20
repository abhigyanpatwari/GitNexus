import { posix } from 'node:path';
import type { BindingRef, ParsedFile, ParsedImport } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { DartCaptureSideChannel } from './language-version.js';
import { stripQuotes } from './interpret.js';
import { resolveDartImportTarget } from './import-target.js';

/** Only the directives travel through the parse cache. Membership depends
 * on the other files present in this workspace, including generated parts. */
export interface DartPartDirectives {
  readonly name?: string;
  readonly parts?: readonly string[];
  readonly ownerUri?: string;
  readonly ownerName?: string;
}

function dottedName(node: SyntaxNode) {
  const dotted = node.namedChildren.find((child) => child.type === 'dotted_identifier_list');
  return dotted?.namedChildren
    .filter((child) => child.type === 'identifier')
    .map((child) => child.text)
    .join('.');
}

function partUri(node: SyntaxNode) {
  const uri = node.namedChildren.find((child) => child.type === 'uri');
  if (uri && !uri.hasError) return stripQuotes(uri.text);
}

export function dartPartDirectives(root: SyntaxNode): DartPartDirectives | undefined {
  let name: string | undefined;
  const parts: string[] = [];
  for (let node = root.firstNamedChild; node; node = node.nextNamedSibling) {
    if (node.isExtra || node.type === 'script_tag' || node.type === 'import_or_export') continue;
    if (node.type === 'library_name') name = dottedName(node);
    else if (node.type === 'part_of_directive') {
      return { ownerUri: partUri(node), ownerName: dottedName(node) };
    } else if (node.type === 'part_directive') {
      const uri = partUri(node);
      if (uri) parts.push(uri);
    } else break;
  }
  return parts.length ? { name, parts } : undefined;
}

export interface DartLibraryScope {
  readonly root: string;
  readonly imports: readonly ParsedImport[];
  readonly members: ReadonlySet<string>;
  readonly bindings: ReadonlyMap<string, readonly BindingRef[]>;
}

function libraryScope(
  root: string,
  members: Set<string>,
  files: ReadonlyMap<string, ParsedFile>,
): DartLibraryScope {
  const bindings = new Map<string, BindingRef[]>();
  for (const path of members) {
    const file = files.get(path);
    const module = file?.scopes.find((scope) => scope.id === file.moduleScope);
    for (const [name, entries] of module?.bindings ?? []) {
      const local = entries.filter((entry) => entry.origin === 'local');
      if (!local.length) continue;
      const existing = bindings.get(name);
      if (existing) existing.push(...local);
      else bindings.set(name, local);
    }
  }
  return { root, members, bindings, imports: files.get(root)?.parsedImports ?? [] };
}

/** A suffix match is insufficient for sharing a namespace. Require an
 * exact path in both directions, or the declared library name. */
function partOwners(
  headers: ReadonlyMap<string, DartPartDirectives>,
  target: (file: string, uri: string) => string | undefined,
) {
  const owners = new Map<string, string | undefined>();
  const belongsTo = (partPath: string, root: string, name?: string) => {
    const part = headers.get(partPath);
    if (part?.ownerUri) return target(partPath, part.ownerUri) === root;
    return !!part?.ownerName && part.ownerName === name;
  };
  for (const [root, header] of headers) {
    for (const uri of header.parts ?? []) {
      const path = target(root, uri);
      if (!path || !belongsTo(path, root, header.name)) continue;
      // A named part claimed by two different libraries is ambiguous.
      if (!owners.has(path)) owners.set(path, root);
      else if (owners.get(path) !== root) owners.set(path, undefined);
    }
  }
  return owners;
}

export function dartLibraryScopes(
  files: readonly ParsedFile[],
  paths: ReadonlySet<string>,
  config: unknown,
) {
  const headers = new Map<string, DartPartDirectives>();
  const byPath = new Map<string, ParsedFile>();
  for (const file of files) {
    const data = file.captureSideChannel as DartCaptureSideChannel | undefined;
    if (!data?.partDirectives) continue;
    headers.set(file.filePath, data.partDirectives);
    byPath.set(file.filePath, file);
  }
  const owners = partOwners(headers, (file, uri) => {
    if (uri.startsWith('package:')) {
      const path = resolveDartImportTarget(uri, file, paths, config);
      return typeof path === 'string' ? path : undefined;
    }
    if (uri.startsWith('/') || /[\\?#:]/.test(uri)) return;
    return posix.join(posix.dirname(file), uri);
  });
  const groups = new Map<string, Set<string>>();
  for (const [part, root] of owners) {
    if (!root) continue;
    let members = groups.get(root);
    if (!members) {
      members = new Set([root]);
      groups.set(root, members);
    }
    members.add(part);
  }
  const scopes = new Map<string, DartLibraryScope>();
  for (const [root, members] of groups) {
    const scope = libraryScope(root, members, byPath);
    for (const path of members) scopes.set(path, scope);
  }
  return scopes;
}
