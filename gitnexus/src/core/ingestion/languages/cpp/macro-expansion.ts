/**
 * Conservative C++ macro expansion for CALLS resolution (#1895).
 *
 * Expands object-like and simple argument-substituting function-like macros
 * defined in the same translation unit, including macros that flow in through
 * `#include`. `#` / `##`, variadic macros, and expansions that do not name
 * exactly one callee emit no edge. `#if` regions stay all-included.
 */

import type { ParsedFile, ReferenceSite, SourcePosition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

const MAX_EXPANSION_DEPTH = 16;
const IDENTIFIER = /^[A-Za-z_]\w*$/;

export interface CppMacroDirective {
  readonly kind: 'define' | 'undef';
  readonly name: string;
  readonly params: readonly string[] | null;
  readonly replacement: string;
  readonly unsupported: boolean;
  readonly conditional: boolean;
  readonly line: number;
  readonly col: number;
}

interface MacroBinding {
  readonly params: readonly string[] | null;
  readonly replacement: string;
  readonly unsupported: boolean;
  readonly conditional: boolean;
  readonly ambiguous: boolean;
}

type MacroTable = Map<string, MacroBinding>;

const directivesByFile = new Map<string, readonly CppMacroDirective[]>();

export function clearCppMacroExpansionState(): void {
  directivesByFile.clear();
}

export function resetCppMacroDirectives(filePath: string): void {
  directivesByFile.delete(filePath);
}

export function recordCppMacroDirectives(root: SyntaxNode, filePath: string): void {
  const directives: CppMacroDirective[] = [];
  for (const node of root.descendantsOfType([
    'preproc_def',
    'preproc_function_def',
    'preproc_call',
  ])) {
    const directive = readDirective(node);
    if (directive) directives.push(directive);
  }
  directives.sort((a, b) => a.line - b.line || a.col - b.col);
  if (directives.length) directivesByFile.set(filePath, directives);
  else directivesByFile.delete(filePath);
}

export function collectCppMacroSideChannel(filePath: string): readonly CppMacroDirective[] {
  return directivesByFile.get(filePath) ?? [];
}

export function applyCppMacroSideChannel(
  filePath: string,
  directives: readonly CppMacroDirective[] | undefined,
): void {
  if (!directives?.length) {
    directivesByFile.delete(filePath);
    return;
  }
  directivesByFile.set(filePath, directives);
}

function inConditional(node: SyntaxNode): boolean {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (
      parent.type.startsWith('preproc_if') ||
      parent.type.startsWith('preproc_elif') ||
      parent.type === 'preproc_else'
    )
      return true;
  }
  return false;
}

function readDirective(node: SyntaxNode): CppMacroDirective | undefined {
  const line = node.startPosition.row + 1;
  const col = node.startPosition.column;
  if (node.type === 'preproc_call') {
    const directive = node.childForFieldName('directive')?.text ?? '';
    if (!/^#\s*undef$/.test(directive)) return;
    const name = node.childForFieldName('argument')?.text.split('//', 1)[0].trim() ?? '';
    if (!IDENTIFIER.test(name)) return;
    return {
      kind: 'undef',
      name,
      params: null,
      replacement: '',
      unsupported: false,
      conditional: inConditional(node),
      line,
      col,
    };
  }
  const name = node.childForFieldName('name')?.text ?? '';
  if (!IDENTIFIER.test(name)) return;
  const replacement = stripComments(node.childForFieldName('value')?.text ?? '').trim();
  const params =
    node.type === 'preproc_function_def'
      ? parseParams(node.childForFieldName('parameters')?.text ?? '')
      : null;
  const unsupported = params === undefined || replacementHasPasteOrStringify(replacement);
  return {
    kind: 'define',
    name,
    params: params ?? null,
    replacement,
    unsupported,
    conditional: inConditional(node),
    line,
    col,
  };
}

function parseParams(text: string): readonly string[] | undefined {
  const inner = text.trim().replace(/^\(/, '').replace(/\)$/, '').trim();
  if (inner === '') return [];
  const params: string[] = [];
  for (const part of inner.split(',')) {
    const name = part.trim();
    if (name === '...' || name.endsWith('...')) return undefined;
    if (!IDENTIFIER.test(name)) return undefined;
    params.push(name);
  }
  return params;
}

function replacementHasPasteOrStringify(text: string): boolean {
  return /(^|[^#])#([^#]|$)|##/.test(text);
}

function stripComments(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipQuoted(text, i);
      out += text.slice(i, end);
      i = end - 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') break;
    if (ch === '/' && text[i + 1] === '*') {
      const close = text.indexOf('*/', i + 2);
      if (close < 0) break;
      i = close + 1;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

function skipQuoted(text: string, start: number): number {
  const quote = text[start];
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    i++;
  }
  return text.length;
}

function before(event: SourcePosition, site: SourcePosition): boolean {
  return (
    event.startLine < site.startLine ||
    (event.startLine === site.startLine && event.startCol < site.startCol)
  );
}

interface IncludeEvent {
  readonly kind: 'include';
  readonly targetFile: string;
  readonly line: number;
  readonly col: number;
}

type TimelineEvent = CppMacroDirective | IncludeEvent;

function includeEvents(filePath: string, scopes: ScopeResolutionIndexes): IncludeEvent[] {
  const scope = scopes.moduleScopes.byFilePath.get(filePath);
  if (scope === undefined) return [];
  const seen = new Set<string>();
  const events: IncludeEvent[] = [];
  for (const edge of scopes.imports.edgesAt(scope) ?? []) {
    if (!edge.targetFile || !edge.atRange || edge.linkStatus === 'unresolved') continue;
    const key = `${edge.atRange.startLine}:${edge.atRange.startCol}:${edge.targetFile}`;
    if (seen.has(key)) continue;
    seen.add(key);
    events.push({
      kind: 'include',
      targetFile: edge.targetFile,
      line: edge.atRange.startLine,
      col: edge.atRange.startCol,
    });
  }
  return events;
}

function timeline(filePath: string, scopes: ScopeResolutionIndexes): TimelineEvent[] {
  return [...(directivesByFile.get(filePath) ?? []), ...includeEvents(filePath, scopes)].sort(
    (a, b) => a.line - b.line || a.col - b.col,
  );
}

function applyDefine(table: MacroTable, directive: CppMacroDirective): void {
  const previous = table.get(directive.name);
  const ambiguous =
    previous !== undefined &&
    (previous.ambiguous ||
      previous.replacement !== directive.replacement ||
      previous.unsupported !== directive.unsupported ||
      String(previous.params) !== String(directive.params)) &&
    (previous.conditional || directive.conditional);
  table.set(directive.name, {
    params: directive.params,
    replacement: directive.replacement,
    unsupported: directive.unsupported || previous?.unsupported === true,
    conditional: directive.conditional,
    ambiguous: ambiguous || previous?.ambiguous === true,
  });
}

function applyUndef(table: MacroTable, directive: CppMacroDirective): void {
  if (!directive.conditional) {
    table.delete(directive.name);
    return;
  }
  const bound = table.get(directive.name);
  if (bound === undefined) return;
  table.set(directive.name, { ...bound, ambiguous: true });
}

function applyFile(
  filePath: string,
  table: MacroTable,
  scopes: ScopeResolutionIndexes,
  stack: Set<string>,
  until?: SourcePosition,
): void {
  if (stack.has(filePath)) return;
  stack.add(filePath);
  for (const event of timeline(filePath, scopes)) {
    if (until && !before({ startLine: event.line, startCol: event.col }, until)) break;
    if (event.kind === 'include') {
      applyFile(event.targetFile, table, scopes, stack);
      continue;
    }
    if (event.kind === 'undef') applyUndef(table, event);
    else applyDefine(table, event);
  }
  stack.delete(filePath);
}

export function cppLocalMacroTable(filePath: string, site: SourcePosition): MacroTable {
  const table: MacroTable = new Map();
  for (const directive of directivesByFile.get(filePath) ?? []) {
    if (!before({ startLine: directive.line, startCol: directive.col }, site)) break;
    if (directive.kind === 'undef') applyUndef(table, directive);
    else applyDefine(table, directive);
  }
  return table;
}

export function cppMacrosAt(
  filePath: string,
  site: SourcePosition,
  scopes: ScopeResolutionIndexes,
): MacroTable {
  const table: MacroTable = new Map();
  applyFile(filePath, table, scopes, new Set(), site);
  return table;
}

interface Token {
  readonly kind: 'id' | 'other';
  readonly text: string;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (let i = 0; i < text.length; ) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = skipQuoted(text, i);
      tokens.push({ kind: 'other', text: text.slice(i, end) });
      i = end;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_]/.test(text[j])) j++;
      tokens.push({ kind: 'id', text: text.slice(i, j) });
      i = j;
      continue;
    }
    tokens.push({ kind: 'other', text: ch });
    i++;
  }
  return tokens;
}

function render(tokens: readonly Token[]): string {
  return tokens.map((token) => token.text).join(' ');
}

function parseCallArguments(source: string): string[] | undefined {
  const open = source.indexOf('(');
  if (open < 0) return;
  let depth = 0;
  let start = open + 1;
  const args: string[] = [];
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (ch === '"' || ch === "'") {
      i = skipQuoted(source, i) - 1;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) {
        const last = source.slice(start, i).trim();
        if (args.length || last) args.push(last);
        return source.slice(i + 1).trim() === '' ? args : undefined;
      }
    } else if (ch === ',' && depth === 1) {
      args.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  return undefined;
}

function substitute(
  replacement: string,
  params: readonly string[],
  args: readonly string[],
): string {
  const tokens = tokenize(replacement);
  const out: Token[] = [];
  for (const token of tokens) {
    const index = token.kind === 'id' ? params.indexOf(token.text) : -1;
    if (index >= 0) out.push(...tokenize(args[index] ?? ''));
    else out.push(token);
  }
  return render(out);
}

function uniqueCallee(text: string): { name: string; call: boolean } | undefined {
  const tokens = tokenize(text);
  if (tokens.length === 1 && tokens[0]?.kind === 'id') return { name: tokens[0].text, call: false };
  if (
    tokens.length >= 3 &&
    tokens[0]?.kind === 'id' &&
    tokens[1]?.text === '(' &&
    tokens.at(-1)?.text === ')'
  ) {
    let depth = 0;
    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i]?.text === '(') depth++;
      else if (tokens[i]?.text === ')') {
        depth--;
        if (depth === 0 && i !== tokens.length - 1) return;
      }
    }
    if (depth === 0) return { name: tokens[0].text, call: true };
  }
  return undefined;
}

function expandText(
  text: string,
  table: MacroTable,
  depth: number,
  hidden: ReadonlySet<string>,
): string | undefined {
  if (depth > MAX_EXPANSION_DEPTH) return;
  const tokens = tokenize(text);
  const out: Token[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind !== 'id' || hidden.has(token.text)) {
      out.push(token);
      continue;
    }
    const macro = table.get(token.text);
    if (!macro || macro.ambiguous || macro.unsupported) {
      out.push(token);
      continue;
    }
    if (macro.params === null) {
      const nested = expandText(
        macro.replacement,
        table,
        depth + 1,
        new Set([...hidden, token.text]),
      );
      if (nested === undefined) return;
      out.push(...tokenize(nested));
      continue;
    }
    if (tokens[i + 1]?.text !== '(') {
      out.push(token);
      continue;
    }
    const invocation = invocationAt(tokens, i);
    if (!invocation) return;
    const expanded = expandInvocation(token.text, invocation.args, table, depth + 1, hidden);
    if (expanded === undefined) return;
    out.push(...tokenize(expanded));
    i = invocation.end;
  }
  return render(out);
}

function invocationAt(
  tokens: readonly Token[],
  start: number,
): { args: string[]; end: number } | undefined {
  if (tokens[start + 1]?.text !== '(') return;
  let depth = 0;
  const args: string[] = [];
  let current: Token[] = [];
  for (let i = start + 1; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.text === '(') {
      depth++;
      if (depth > 1) current.push(token);
      continue;
    }
    if (token.text === ')') {
      depth--;
      if (depth === 0) {
        if (current.length || args.length) args.push(render(current));
        return { args, end: i };
      }
      current.push(token);
      continue;
    }
    if (token.text === ',' && depth === 1) {
      args.push(render(current));
      current = [];
      continue;
    }
    current.push(token);
  }
  return undefined;
}

function expandInvocation(
  name: string,
  args: readonly string[],
  table: MacroTable,
  depth: number,
  hidden: ReadonlySet<string>,
): string | undefined {
  if (depth > MAX_EXPANSION_DEPTH) return;
  const macro = table.get(name);
  if (!macro || macro.ambiguous || macro.unsupported) return;
  if (macro.params === null) {
    const expandedName = expandText(
      macro.replacement,
      table,
      depth + 1,
      new Set([...hidden, name]),
    );
    if (expandedName === undefined) return;
    return expandText(
      `${expandedName}(${args.join(', ')})`,
      table,
      depth + 1,
      new Set([...hidden, name]),
    );
  }
  if (macro.params.length !== args.length) return;
  const expandedArgs: string[] = [];
  for (const arg of args) {
    const expanded = expandText(arg, table, depth + 1, hidden);
    if (expanded === undefined) return;
    expandedArgs.push(expanded);
  }
  const substituted = substitute(macro.replacement, macro.params, expandedArgs);
  return expandText(substituted, table, depth + 1, new Set([...hidden, name]));
}

export function expandCppMacroCall(
  name: string,
  callText: string,
  table: MacroTable,
): string | undefined {
  const macro = table.get(name);
  if (!macro || macro.ambiguous || macro.unsupported) return;
  const args = parseCallArguments(callText);
  if (!args) return;
  const expanded = expandInvocation(name, args, table, 1, new Set());
  if (expanded === undefined) return;
  const callee = uniqueCallee(expanded);
  return callee?.call ? callee.name : undefined;
}

function offsetAt(source: string, line: number, col: number): number {
  let index = 0;
  let current = 1;
  while (current < line && index < source.length) {
    if (source.charCodeAt(index) === 10) current++;
    index++;
  }
  return index + col;
}

function callTextOf(source: string, site: ReferenceSite): string | undefined {
  const start = offsetAt(source, site.atRange.startLine, site.atRange.startCol);
  const end = offsetAt(source, site.atRange.endLine, site.atRange.endCol);
  if (start < 0 || end > source.length || start >= end) return;
  return source.slice(start, end);
}

const UNRESOLVED_MACRO_CALLEE = '';

export function refineCppMacroCalls(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  fileContents: ReadonlyMap<string, string>,
): Map<ReferenceSite, ReferenceSite> {
  const replacements = new Map<ReferenceSite, ReferenceSite>();
  for (const file of files) {
    const source = fileContents.get(file.filePath);
    if (source === undefined) continue;
    for (const site of file.referenceSites) {
      if (
        site.kind !== 'call' ||
        site.callForm !== 'free' ||
        site.explicitReceiver !== undefined ||
        site.rawQualifiedName !== undefined
      )
        continue;
      const table = cppMacrosAt(file.filePath, site.atRange, scopes);
      if (!table.has(site.name)) continue;
      const text = callTextOf(source, site);
      const callee = text === undefined ? undefined : expandCppMacroCall(site.name, text, table);
      replacements.set(site, { ...site, name: callee ?? UNRESOLVED_MACRO_CALLEE });
    }
  }
  return replacements;
}

export function refineCppImportedReferences(
  files: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  fileContents: ReadonlyMap<string, string>,
  refineCallbacks: (
    files: readonly ParsedFile[],
    scopes: ScopeResolutionIndexes,
  ) => ReadonlyMap<ReferenceSite, ReferenceSite>,
): Map<ReferenceSite, ReferenceSite> {
  const replacements = new Map(refineCallbacks(files, scopes));
  for (const [site, refined] of refineCppMacroCalls(files, scopes, fileContents)) {
    replacements.set(site, refined);
  }
  return replacements;
}
