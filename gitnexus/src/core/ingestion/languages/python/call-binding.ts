/**
 * Python argument binding for a call whose arguments are plain expressions
 * and keywords. It follows what `inspect.signature(f).bind(*a, **k)` accepts:
 * positional arguments fill the positional parameters in order, a keyword
 * names a parameter that is not positional-only and not filled yet (or falls
 * into `**kwargs`), and every parameter without a default must be supplied.
 */
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { classifyPythonBoundReceiver, isPythonStaticLikeMethod } from './receiver-binding.js';

export const POSITIONAL_ONLY = 0;
export const POSITIONAL_OR_KEYWORD = 1;
export const KEYWORD_ONLY = 2;

/** `[name, kind, required]`; `required` is 1 when the parameter has no default. */
export type PythonParameterTuple = readonly [
  name: string,
  kind: typeof POSITIONAL_ONLY | typeof POSITIONAL_OR_KEYWORD | typeof KEYWORD_ONLY,
  required: 0 | 1,
];

/** Parameters after the descriptor-bound receiver is removed. */
export interface PythonSignature {
  /**
   * The bound receiver's name unless it is positional-only. The interpreter passes
   * it by keyword, so a call keyword of that name is a second value for it, even
   * when `**kwargs` would otherwise absorb the name.
   */
  readonly receiver?: string;
  readonly params: readonly PythonParameterTuple[];
  readonly varArgs: boolean;
  readonly varKeywords: boolean;
}

/** A call without `*` or `**` unpacking: how many positional arguments, which keywords. */
export interface PythonCallShape {
  readonly positional: number;
  readonly keywords: readonly string[];
}

export function pythonCallBinds(signature: PythonSignature, call: PythonCallShape): boolean {
  if (signature.receiver !== undefined && call.keywords.includes(signature.receiver)) return false;
  const positional = signature.params.filter(([, kind]) => kind !== KEYWORD_ONLY);
  if (call.positional > positional.length && !signature.varArgs) return false;
  const supplied = new Set(positional.slice(0, call.positional).map(([name]) => name));
  for (const keyword of call.keywords) {
    const target = signature.params.find(
      ([name, kind]) => name === keyword && kind !== POSITIONAL_ONLY,
    );
    if (target === undefined) {
      // `f(a=1)` with a positional-only `a` and `**kwargs` stores it in kwargs.
      if (!signature.varKeywords) return false;
      continue;
    }
    if (supplied.has(keyword)) return false;
    supplied.add(keyword);
  }
  return signature.params.every(([name, , required]) => required === 0 || supplied.has(name));
}

/** Positional and keyword arguments of a call node, or undefined when an unpacking hides the count. */
export function pythonCallShapeOf(callNode: SyntaxNode): PythonCallShape | undefined {
  const argumentList = callNode.childForFieldName('arguments');
  if (argumentList === null || argumentList.type !== 'argument_list') return undefined;
  let positional = 0;
  const keywords: string[] = [];
  for (const arg of argumentList.namedChildren) {
    if (arg === null || arg.type === 'comment') continue;
    if (arg.type === 'list_splat' || arg.type === 'dictionary_splat') return undefined;
    if (arg.type !== 'keyword_argument') {
      positional++;
      continue;
    }
    const name = arg.childForFieldName('name')?.text;
    if (name === undefined) return undefined;
    keywords.push(name);
  }
  return { positional, keywords };
}

function parameterName(parameter: SyntaxNode): string | undefined {
  const named =
    parameter.type === 'identifier'
      ? parameter
      : (parameter.childForFieldName('name') ?? parameter.firstNamedChild);
  return named?.type === 'identifier' ? named.text : undefined;
}

function sameNode(left: SyntaxNode, right: SyntaxNode): boolean {
  return (
    left.startIndex === right.startIndex &&
    left.endIndex === right.endIndex &&
    left.type === right.type
  );
}

type ParameterRole =
  | 'positional-separator'
  | 'keyword-separator'
  | 'var-args'
  | 'var-keywords'
  | 'named';

/** Splat parameters sit directly or under a type annotation. */
export function roleOf(parameter: SyntaxNode): ParameterRole {
  if (parameter.type === 'positional_separator') return 'positional-separator';
  if (parameter.type === 'keyword_separator') return 'keyword-separator';
  const inner = parameter.type === 'typed_parameter' ? parameter.firstNamedChild : parameter;
  if (inner?.type === 'list_splat_pattern') return 'var-args';
  if (inner?.type === 'dictionary_splat_pattern') return 'var-keywords';
  return 'named';
}

interface DeclaredParameters {
  readonly params: PythonParameterTuple[];
  readonly varArgs: boolean;
  readonly varKeywords: boolean;
  readonly positionalOnlyCount: number;
}

/** The parameters after the receiver, in order; undefined when one is a pattern. */
function declaredParameters(declared: readonly SyntaxNode[]): DeclaredParameters | undefined {
  const params: PythonParameterTuple[] = [];
  let varArgs = false;
  let varKeywords = false;
  let keywordOnly = false;
  let positionalOnlyCount = 0;
  for (const parameter of declared) {
    switch (roleOf(parameter)) {
      case 'positional-separator':
        // Everything declared so far, receiver excluded, is positional-only.
        positionalOnlyCount = params.length;
        break;
      case 'keyword-separator':
        keywordOnly = true;
        break;
      case 'var-args':
        varArgs = true;
        keywordOnly = true;
        break;
      case 'var-keywords':
        varKeywords = true;
        break;
      case 'named': {
        const name = parameterName(parameter);
        if (name === undefined) return undefined;
        const required = parameter.type === 'identifier' || parameter.type === 'typed_parameter';
        const kind = keywordOnly ? KEYWORD_ONLY : POSITIONAL_OR_KEYWORD;
        params.push([name, kind, required ? 1 : 0]);
      }
    }
  }
  return { params, varArgs, varKeywords, positionalOnlyCount };
}

/**
 * The signature a call binds against, or undefined when the parameter list does
 * not prove it: no declared receiver slot on a plain method, or a pattern parameter.
 */
export function pythonSignatureOf(fnNode: SyntaxNode): PythonSignature | undefined {
  const parameters = fnNode.childForFieldName('parameters');
  if (parameters === null) return undefined;
  const bound = classifyPythonBoundReceiver(fnNode);
  const receiver = bound?.parameter;
  if (receiver === undefined && !isPythonStaticLikeMethod(fnNode)) return undefined;
  const declared = parameters.namedChildren.filter(
    (parameter): parameter is SyntaxNode =>
      parameter !== null &&
      parameter.type !== 'comment' &&
      !(receiver !== undefined && sameNode(parameter, receiver)),
  );
  const scanned = declaredParameters(declared);
  if (scanned === undefined) return undefined;
  const { params, varArgs, varKeywords, positionalOnlyCount } = scanned;
  const receiverIsPositionalOnly = parameters.namedChildren.some(
    (parameter) => parameter?.type === 'positional_separator',
  );
  return {
    ...(bound !== null && !receiverIsPositionalOnly && { receiver: bound.name }),
    params: params.map(
      ([name, kind, required], index): PythonParameterTuple => [
        name,
        index < positionalOnlyCount ? POSITIONAL_ONLY : kind,
        required,
      ],
    ),
    varArgs,
    varKeywords,
  };
}
