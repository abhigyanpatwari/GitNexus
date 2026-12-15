/**
 * Receiver-chain codec.
 *
 * THE one encoder/decoder for the compact receiver chain carried on
 * `ReferenceSite.receiverChain`: the capture emitters write it, the
 * scope-resolution fold reads it, and the durable ParsedFile store validates
 * it. Two hand-rolled copies of a wire format drift — every side MUST import
 * from here. (`taint/path-codec.ts` is the in-repo precedent for both the
 * discipline and the shape.)
 *
 * ## Why a string rather than `MixedChainStep[]`
 *
 * `makeInterningReviver` (parsedfile-store.ts) interns strings, but it
 * re-shares OBJECTS only when they carry `nodeId` + `filePath`. A
 * `MixedChainStep` has neither, so an object encoding leaves every step object
 * and every chain array as a distinct allocation on every warm load, while a
 * string collapses to one interned instance per distinct chain.
 *
 * ## Wire format
 *
 * ```
 * <version>|<base>|<step>|<step>…[|~]
 * ```
 *
 * - One-character version prefix, then the BASE receiver name, then ordered
 *   base-first steps.
 * - Each step is a one-character kind sigil followed by the member name:
 *   `c` = call (`getUser()`), `f` = field (`address`). The sigil is the first
 *   character of the segment and the name follows immediately, so a member
 *   whose name begins with `c` or `f` needs no escaping (`ccount` decodes as a
 *   call to `count`).
 * - Chains without an index use version 2. `a` is a bare await step.
 * - Indexed chains use version 3. `i` carries no evidence, `il<tag>` carries
 *   a provider-classified literal and `ib<name>` carries a lexical binding.
 *   `ix` records a subscript its provider proved invalid during capture.
 *   `ih<digest>` carries a SHA-256 lookup key when the lexical name exceeds
 *   the segment limit or contains a reserved character.
 *   Version 2 indexed chains predate operand capture and must be reparsed.
 * - A trailing `|~` segment is the TRUNCATION MARKER: the chain is minted so the
 *   call stays visible, but it must never be used for typing. A provider sets it
 *   for a receiver it can walk but not type structurally (for example a
 *   subscript it cannot prove selects one element), and it is the contract
 *   for any future producer that reports a chain cut at
 *   `MAX_CHAIN_DEPTH`. A consumer MUST treat a truncated chain as unusable for
 *   typing (the fold declines, so the call is recorded as an unresolved
 *   receiver) but never as an error.
 *
 * `|` and `~` cannot appear in an identifier in any supported language, so the
 * format needs no escaping and a malformed payload cannot silently decode as a
 * different valid chain.
 *
 * For `svc.getUser().address.save()`, the receiver of `save` encodes as
 * `2|svc|cgetUser|faddress` — 23 bytes. For `(await svc.getUserAsync()).save()`
 * it is `2|svc|cgetUserAsync|a`.
 */

import { createHash } from 'node:crypto';
import type { IndexOperand, MixedChainStep } from 'gitnexus-shared';

import { MAX_CHAIN_DEPTH } from './call-analysis.js';

const VERSION = '2';
const INDEX_VERSION = '3';
const SEPARATOR = '|';
const TRUNCATED = '~';

/** Sigil per step kind. ONE table, and both directions derive from it — the
 *  decoder used to hand-write `sigil === 'c' ? 'call' : 'field'` and its own
 *  await/index comparison, which meant the decoder was exactly the side that
 *  could drift from the table claiming to prevent drift. */
const SIGIL_BY_KIND = {
  call: 'c',
  field: 'f',
  await: 'a',
  index: 'i',
} as const;

type StepKind = keyof typeof SIGIL_BY_KIND;

const KIND_BY_SIGIL: ReadonlyMap<string, StepKind> = new Map(
  Object.entries(SIGIL_BY_KIND).map(([kind, sigil]) => [sigil, kind as StepKind]),
);

/** Length limit for the receiver, step sigils, and member names. Index
 * evidence has its own bounded space so it can accompany every existing chain. */
export const MAX_RECEIVER_CHAIN_BYTES = 512;
const MAX_INDEX_EVIDENCE_BYTES = 512;
const BINDING_DIGEST = /^[0-9a-f]{64}$/u;
const MAX_INDEXED_CHAIN_BYTES =
  MAX_RECEIVER_CHAIN_BYTES + MAX_CHAIN_DEPTH * MAX_INDEX_EVIDENCE_BYTES;

export interface DecodedReceiverChain {
  readonly baseReceiverName: string;
  readonly steps: readonly MixedChainStep[];
  /** The encoded chain is a base-side prefix — the real chain was longer.
   *  Typing off a truncated chain would type off the wrong member. */
  readonly truncated: boolean;
}

/** A segment is safe when it contains no structural character. Identifiers in
 *  every supported language satisfy this; anything that does not is a payload
 *  we refuse to mint rather than escape. */
function isEncodableSegment(value: string): boolean {
  // `\s` does NOT match zero-width characters (U+200B ZWS, U+200C/D ZWNJ/ZWJ,
  // U+200E/F LRM/RLM, U+FEFF BOM). An identifier carrying one is a trojan-source
  // vector: it would encode and persist cleanly, then match no binding at
  // resolution time — a silent, unexplained miss. Refuse to mint instead.
  return (
    value.length > 0 &&
    !value.includes(SEPARATOR) &&
    !value.includes(TRUNCATED) &&
    !/[\s\u200B-\u200F\u2028\u2029\uFEFF]/.test(value)
  );
}

function chainVersion(steps: readonly MixedChainStep[]): string {
  return steps.some((step) => step.kind === 'index') ? INDEX_VERSION : VERSION;
}

function fitsReceiverLimit(parts: readonly string[], length: number): boolean {
  if (length <= MAX_RECEIVER_CHAIN_BYTES) return true;
  for (const step of parts.slice(2)) {
    if (step.startsWith(SIGIL_BY_KIND.index)) length -= Buffer.byteLength(step) - 1;
  }
  return length <= MAX_RECEIVER_CHAIN_BYTES;
}

export function indexBindingDigest(name: string): string | undefined {
  if (name && (Buffer.byteLength(name) >= MAX_INDEX_EVIDENCE_BYTES || !isEncodableSegment(name)))
    return createHash('sha256').update(name).digest('hex');
}

function encodeIndexStep(operand?: IndexOperand): string | undefined {
  const index = SIGIL_BY_KIND.index;
  if (!operand) return index;
  if (operand.kind === 'rejected') return index + 'x';
  const { kind, value } = operand;
  if (kind === 'binding-digest')
    return BINDING_DIGEST.test(value) ? index + 'h' + value : undefined;
  if (kind === 'binding') {
    if (!value) return index;
    const digest = indexBindingDigest(value);
    return digest ? index + 'h' + digest : index + 'b' + value;
  }
  if (Buffer.byteLength(value) < MAX_INDEX_EVIDENCE_BYTES && isEncodableSegment(value))
    return index + 'l' + value;
}

function encodeStep(step: MixedChainStep): string | undefined {
  const sigil = SIGIL_BY_KIND[step.kind];
  if (step.kind === 'await') return sigil;
  if (step.kind === 'index') return encodeIndexStep(step.operand);
  return isEncodableSegment(step.name) ? sigil + step.name : undefined;
}

function decodeStep(part: string): MixedChainStep | undefined {
  const kind = KIND_BY_SIGIL.get(part.charAt(0));
  if (kind === undefined) return undefined;
  const name = part.slice(1);
  if (kind === 'await') return name.length === 0 ? { kind } : undefined;
  if (kind !== 'index') return isEncodableSegment(name) ? { kind, name } : undefined;
  if (name.length === 0) return { kind };
  if (name === 'x') return { kind, operand: { kind: 'rejected' } };
  const value = name.slice(1);
  if (Buffer.byteLength(name) > MAX_INDEX_EVIDENCE_BYTES || !isEncodableSegment(value))
    return undefined;
  if (name.startsWith('h') && BINDING_DIGEST.test(value))
    return { kind, operand: { kind: 'binding-digest', value } };
  if (name.startsWith('l')) return { kind, operand: { kind: 'literal', value } };
  if (name.startsWith('b')) return { kind, operand: { kind: 'binding', value } };
  return undefined;
}

/**
 * Encode a chain, or `undefined` when it cannot be represented — an empty
 * chain (nothing to fold), an unencodable name, or a payload over the byte
 * cap. Refusing to mint is deliberate: a half-encoded chain would be decoded
 * as a complete-but-different one.
 */
export function encodeReceiverChain(
  baseReceiverName: string,
  steps: readonly MixedChainStep[],
  options?: { readonly truncated?: boolean },
): string | undefined {
  if (steps.length === 0 || steps.length > MAX_CHAIN_DEPTH) return undefined;
  if (!isEncodableSegment(baseReceiverName)) return undefined;

  const parts = [chainVersion(steps), baseReceiverName];
  for (const step of steps) {
    const encoded = encodeStep(step);
    if (encoded === undefined) return undefined;
    parts.push(encoded);
  }
  if (options?.truncated === true) parts.push(TRUNCATED);

  const encoded = parts.join(SEPARATOR);
  return fitsReceiverLimit(parts, Buffer.byteLength(encoded)) ? encoded : undefined;
}

/**
 * Decode a payload, or `undefined` when it is not a well-formed chain. Total
 * function: every malformed input returns `undefined` rather than throwing,
 * because the two callers that matter — the extractor and the untrusted store
 * boundary — are both on paths where a throw would cost the whole file.
 */
export function decodeReceiverChain(value: unknown): DecodedReceiverChain | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length === 0 || value.length > MAX_INDEXED_CHAIN_BYTES) return undefined;
  const bytes = Buffer.byteLength(value);
  if (bytes > MAX_INDEXED_CHAIN_BYTES) return undefined;
  const parts = value.split(SEPARATOR);
  if (parts.length < 3 || !fitsReceiverLimit(parts, bytes)) return undefined;
  if (parts[0] !== VERSION && parts[0] !== INDEX_VERSION) return undefined;

  // `parts.length < 3` above already proves this element exists.
  const baseReceiverName = parts[1] as string;
  if (!isEncodableSegment(baseReceiverName)) return undefined;

  let stepParts = parts.slice(2);
  const truncated = stepParts[stepParts.length - 1] === TRUNCATED;
  if (truncated) stepParts = stepParts.slice(0, -1);
  if (stepParts.length === 0 || stepParts.length > MAX_CHAIN_DEPTH) return undefined;

  const steps: MixedChainStep[] = [];
  for (const part of stepParts) {
    const step = decodeStep(part);
    if (step === undefined) return undefined;
    steps.push(step);
  }
  if (parts[0] !== chainVersion(steps)) return undefined;

  return { baseReceiverName, steps, truncated };
}

/** Whether a persisted value is a chain this build can use. The store boundary
 *  wants the predicate, not the decoded value. */
export function isValidReceiverChain(value: unknown): value is string {
  return decodeReceiverChain(value) !== undefined;
}

/** Some providers can prove an invalid subscript from the expression itself. */
export function hasRejectedIndexOperand(chain: DecodedReceiverChain): boolean {
  return chain.steps.some((step) => step.kind === 'index' && step.operand?.kind === 'rejected');
}
