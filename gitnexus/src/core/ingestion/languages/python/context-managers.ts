/**
 * Types for `with ... as x` targets. Python binds `x` to the value the
 * manager's `__enter__()` returns, or for `async with` to the awaited result of
 * its `__aenter__()`. That value can belong to another class than the manager
 * itself (Language Reference 8.5, 8.9.3).
 */

import type { Capture, CaptureMatch, TypeRef } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { decoratorNames } from './builtin-descriptors.js';
import { pythonResultType } from './interpret.js';
import {
  classifyPythonBoundReceiver,
  isPythonCoroutineFunction,
  returnsPythonInstanceReceiver,
} from './receiver-binding.js';

const ENTRY_METHOD = '__enter__';
const ASYNC_ENTRY_METHOD = '__aenter__';

/** Name the manager's entry method as the callee whose result types the target. */
export function typeByContextManagerEntry(
  grouped: Record<string, Capture>,
  manager: SyntaxNode | undefined,
): void {
  if (manager === undefined) return;
  const entryMethod = isAsyncWith(manager.closest('with_statement'))
    ? ASYNC_ENTRY_METHOD
    : ENTRY_METHOD;
  grouped['@type-binding.type'] = syntheticCapture(
    '@type-binding.type',
    manager,
    `${manager.text}.${entryMethod}`,
  );
}

/** Is this the type of a `with` target whose manager is itself a call's result? */
export function isEntryOfCallResult({ rawName }: TypeRef): boolean {
  return [ENTRY_METHOD, ASYNC_ENTRY_METHOD].some((method) => rawName.endsWith(`).${method}`));
}

function isAsyncWith(statement: SyntaxNode | null): boolean {
  return statement?.firstChild?.type === 'async';
}

/**
 * Type an unannotated entry method that returns its receiver as if it were
 * annotated `-> Self`. A `with` statement always calls it on the manager with
 * no other argument, so unlike an ordinary fluent method it needs no proof from
 * a written call.
 */
export function synthesizeEntryReceiverResult(fnNode: SyntaxNode): CaptureMatch | null {
  const name = fnNode.childForFieldName('name');
  if (name === null || !isEntryMethod(name.text, fnNode)) return null;
  const receiver = classifyPythonBoundReceiver(fnNode);
  if (receiver === null || !returnsPythonInstanceReceiver(fnNode)) return null;
  return {
    '@type-binding.return': nodeToCapture('@type-binding.return', fnNode),
    '@type-binding.name': nodeToCapture('@type-binding.name', name),
    '@type-binding.type': syntheticCapture('@type-binding.type', fnNode, receiver.className),
    '@type-binding.receiver-relative': syntheticCapture(
      '@type-binding.receiver-relative',
      fnNode,
      '',
    ),
  };
}

function isEntryMethod(name: string, fnNode: SyntaxNode): boolean {
  return name === (isPythonCoroutineFunction(fnNode) ? ASYNC_ENTRY_METHOD : ENTRY_METHOD);
}

/** An object the standard library exports, under any module that exports it. */
export interface PythonStandardExport {
  readonly modules: ReadonlySet<string>;
  readonly name: string;
}

const CONTEXTLIB = new Set(['contextlib']);

/** The decorators that turn a generator function into a context manager
 * factory. The qualified type names what calling the factory returns, so no
 * project class can be mistaken for it. */
const GENERATOR_MANAGERS = [
  {
    decorator: { modules: CONTEXTLIB, name: 'contextmanager' },
    managerType: 'contextlib.AbstractContextManager',
    entryMethod: ENTRY_METHOD,
  },
  {
    decorator: { modules: CONTEXTLIB, name: 'asynccontextmanager' },
    managerType: 'contextlib.AbstractAsyncContextManager',
    entryMethod: ASYNC_ENTRY_METHOD,
  },
] as const;

const GENERATOR_RESULT_TYPES = new Set([
  'Iterator',
  'Iterable',
  'Generator',
  'AsyncIterator',
  'AsyncIterable',
  'AsyncGenerator',
]);

export interface PythonGeneratorManager {
  /** What calling the decorated function returns. */
  readonly managerType: string;
  /** What its `with` target receives, as written. */
  readonly yielded: string;
}

/**
 * The context manager that a decorated generator function returns. Its written
 * annotation (`Iterator[Session]`) describes the generator, which callers of
 * the decorated function never see.
 */
export function pythonGeneratorManager(
  fnNode: SyntaxNode,
  namesExport: (expression: string, standard: PythonStandardExport) => boolean,
): PythonGeneratorManager | undefined {
  const decorators = decoratorNames(fnNode);
  const manager = GENERATOR_MANAGERS.find(({ decorator }) =>
    decorators.some((expression) => namesExport(expression, decorator)),
  );
  const yielded = manager && yieldedType(fnNode.childForFieldName('return_type')?.text);
  return yielded ? { managerType: `${manager.managerType}[${yielded}]`, yielded } : undefined;
}

function yieldedType(annotation: string | undefined): string | undefined {
  const generator = pythonResultType(annotation ?? '');
  const [base = ''] = generator.split('[', 1);
  const typeName = base.slice(base.lastIndexOf('.') + 1).trim();
  return GENERATOR_RESULT_TYPES.has(typeName)
    ? typeApplicationArguments(generator)?.[0]
    : undefined;
}

/** What entering a generator-based manager returns, read off its type. */
export function pythonManagerEntryType(managerType: string, member: string): string | undefined {
  const manager = GENERATOR_MANAGERS.find(
    (known) => known.entryMethod === member && managerType.startsWith(`${known.managerType}[`),
  );
  const yielded = manager && typeApplicationArguments(managerType)?.[0];
  return yielded === undefined ? undefined : pythonResultType(yielded);
}
