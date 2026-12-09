import type { ParsedFile, Range, ReferenceSite } from 'gitnexus-shared';
import type { ParameterInfo } from '../../method-types.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  registerDeclaringTypeResolver,
  registerInferredMethodResult,
  registerReceiverHead,
  type MethodResultOrigin,
} from '../../scope-resolution/passes/inferred-method-results.js';
import { phpMemberIsAccessible } from './member-visibility.js';
import { phpDeclaringSelf } from './trait-use.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';

type Formal = Pick<ParameterInfo, 'name' | 'isOptional' | 'isVariadic' | 'rawType'>;
type Actual = { labels: readonly (string | null)[]; literalTypes: readonly string[] } | 'unpacked';
export interface PhpFluentArguments {
  formals: Record<string, { origin: MethodResultOrigin; parameters: Formal[] }>;
  /** Calls with a labelled argument, or a literal kind `site.argumentTypes` cannot tell apart. */
  named: Record<string, Actual>;
  /** Calls on a parenthesised receiver, each with the range of the call that is the whole receiver. */
  heads?: { call: Range; head: Range }[];
}

const pending = new Map<string, PhpFluentArguments>();

export function storePhpFluentArguments(path: string, facts?: PhpFluentArguments): void {
  if (
    facts &&
    (Object.keys(facts.formals).length || Object.keys(facts.named).length || facts.heads?.length)
  )
    pending.set(path, facts);
  else pending.delete(path);
}

export function collectPhpFluentArguments(path: string): PhpFluentArguments | undefined {
  const facts = pending.get(path);
  pending.delete(path);
  return facts;
}

export function indexPhpFluentArguments(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
): void {
  const namedByFile = new Map<string, PhpFluentArguments['named']>();
  registerDeclaringTypeResolver(indexes, (declaringId, receiverId) =>
    phpDeclaringSelf(declaringId, receiverId, indexes),
  );
  for (const file of files) {
    const facts = file.captureSideChannel as PhpFluentArguments | undefined;
    if (!facts) continue;
    namedByFile.set(file.filePath, facts.named);
    for (const { call, head } of facts.heads ?? []) {
      registerReceiverHead(indexes, file.filePath, call, head);
    }
    for (const def of file.localDefs) {
      if (def.type !== 'Method' || !def.nameRange) continue;
      const result = facts.formals[sourceRangeKey(def.nameRange)];
      if (result) {
        registerInferredMethodResult(
          indexes,
          def.nodeId,
          result.origin,
          (site, method, callerFile) =>
            // The call must be allowed to name a private or protected method at all.
            phpMemberIsAccessible(method, method.ownerId ?? '', site.inScope, indexes) &&
            phpAcceptsFluentArguments(
              site,
              result.parameters,
              namedByFile.get(callerFile)?.[sourceRangeKey(site.atRange)],
            ),
        );
      }
    }
  }
}

function phpAcceptsFluentArguments(
  site: ReferenceSite,
  params: readonly Formal[],
  actual: Actual | undefined,
): boolean {
  if (site.arity === undefined || actual === 'unpacked') return false;
  const labels = actual?.labels ?? [];
  const types = actual?.literalTypes ?? site.argumentTypes;
  const supplied = new Set<string>();
  const variadic = params.find((param) => param.isVariadic);
  const firstNamed = labels.findIndex((label) => label !== null);
  if (firstNamed >= 0 && labels.lastIndexOf(null) > firstNamed) return false;
  for (let i = 0; i < site.arity; i++) {
    const label = labels[i];
    const formal = (label ? params.find((param) => param.name === label) : params[i]) ?? variadic;
    if (!bindArgument(supplied, formal, label, types?.[i])) return false;
  }
  return params.every((param) => param.isOptional || param.isVariadic || supplied.has(param.name));
}

function bindArgument(
  supplied: Set<string>,
  formal: Formal | undefined,
  label: string | null | undefined,
  literalType: string | undefined,
): boolean {
  // User-defined methods accept extra positional arguments.
  if (!formal) return !label;
  if (!acceptsArgumentType(formal.rawType, literalType)) return false;
  const slot = label ?? formal.name;
  if (supplied.has(slot) && (label || !formal.isVariadic)) return false;
  supplied.add(slot);
  return true;
}

/**
 * The parameter types a literal of each kind satisfies under
 * `declare(strict_types=1)` (checked with php 8.6), which is also what a file
 * without it accepts: coercion only ever adds acceptances. The index reads no
 * `strict_types` declaration, so a scalar that only coercion lets through (`1`
 * for `string`) stays a miss, never a wrong link.
 */
const LITERAL_FITS: Readonly<Record<string, ReadonlySet<string>>> = {
  int: new Set(['int', 'float']),
  float: new Set(['float']),
  string: new Set(['string']),
  true: new Set(['bool', 'true']),
  false: new Set(['bool', 'false']),
  null: new Set(['null']),
  array: new Set(['array', 'iterable']),
  // `Closure` is read as the built-in class. A namespaced file that neither imports
  // it nor writes the backslash names another class: the index does not track that.
  closure: new Set(['closure', '\\closure', 'callable', 'object']),
};

function acceptsArgumentType(
  written: string | null | undefined,
  literal: string | undefined,
): boolean {
  if (!written) return true;
  // A known literal is judged by its kind. An expression of unknown type does
  // not establish an invocation, and neither does a type this check cannot read.
  const members = written.replace(/\/\*[\s\S]*?\*\/|(?:\/\/|#)[^\r\n]*/g, ' ').split('|');
  return members.some((branch) => {
    // PHP permits non-ASCII whitespace code points in identifiers.
    const member = /^[\t\n\r ]*(\??\\?[a-z]+)[\t\n\r ]*$/i.exec(branch)?.[1]?.toLowerCase();
    if (member === 'mixed') return true;
    if (!literal || !member) return false;
    if (member.startsWith('?') && literal === 'null') return true;
    return LITERAL_FITS[literal]?.has(member.replace(/^\?/, '')) ?? false;
  });
}
