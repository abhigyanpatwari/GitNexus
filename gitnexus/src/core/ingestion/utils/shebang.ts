import { constants } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { getLanguageFromFilename } from 'gitnexus-shared';

/**
 * Shebang support for extensionless scripts (#2707). Language detection is
 * path-based, so `scripts/deploy` with `#!/usr/bin/env python3` was scanned but
 * never parsed. Providers opt in with their own interpreter pattern through the
 * existing content-classification hook.
 */

/** True when the file name has no extension (`scripts/deploy`), excluding dotfiles. */
export function isExtensionlessPath(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  return name !== '' && !name.includes('.');
}

/** A shebang is read from at most this many leading bytes. */
export const SHEBANG_HEAD_BYTES = 256;

/**
 * The first SHEBANG_HEAD_BYTES of a file, or '' when the path is not a regular
 * file (directory, FIFO, socket, device, broken or looping symlink) or has
 * vanished. A path that cannot be checked or opened, such as one with no read
 * access, throws.
 */
export async function readFileHead(absolutePath: string): Promise<string> {
  // Directories, FIFOs, sockets and devices are rejected without being opened:
  // opening a device can have side effects, and opening a FIFO blocks.
  const stat = await fs.stat(absolutePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR' || error.code === 'ELOOP') {
      return undefined;
    }
    throw error;
  });
  if (!stat?.isFile()) return '';
  let handle: FileHandle;
  try {
    // The path can still be swapped after that check, so open without blocking
    // or adopting a terminal, and confirm the type on the handle itself.
    handle = await fs.open(
      absolutePath,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0),
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EISDIR') return '';
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) return '';
    const buffer = Buffer.alloc(SHEBANG_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

/** Extensionless and not already a known filename (`Rakefile`), which keeps its language. */
export function isShebangCandidate(filePath: string): boolean {
  return isExtensionlessPath(filePath) && getLanguageFromFilename(filePath) === null;
}

// `env` options that take a separate argument.
const ENV_OPTIONS_WITH_ARGUMENT = new Set(['-u', '--unset', '-C', '--chdir', '-P']);

const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);

// Package-runner options that take a separate argument (`npx -p tsx node`).
const RUNNER_OPTIONS_WITH_ARGUMENT = new Set(['-p', '--package']);

const isAssignment = (arg: string) => /^\w+=/.test(arg);

const basename = (arg: string) => arg.slice(arg.lastIndexOf('/') + 1);

/** End of the run of non-space characters starting at `start`. */
function wordEnd(line: string, start: number): number {
  let end = start;
  while (end < line.length && !/\s/.test(line[end])) end++;
  return end;
}

/** End of the quoted string starting at `start`, or undefined if it is not one. */
function quotedEnd(line: string, start: number): number | undefined {
  const quote = line[start];
  if (quote !== '"' && quote !== "'") return undefined;
  const close = line.indexOf(quote, start + 1);
  return close < 0 ? undefined : close + 1;
}

/** End of the token at `start`: `NAME=value` (the value may be quoted), a quoted string, or a word. */
function tokenEnd(line: string, start: number): number {
  const name = /^\w+=/.exec(line.slice(start));
  const from = name ? start + name[0].length : start;
  return quotedEnd(line, from) ?? wordEnd(line, from);
}

/**
 * Splits a shebang line into arguments. A quoted command string
 * (`env -S "python3 -u"`) is split further; a quoted assignment value
 * (`FOO="a b"`) stays one argument.
 */
function shebangArguments(line: string): string[] {
  const tokens: string[] = [];
  for (let start = 0; start < line.length; ) {
    if (/\s/.test(line[start])) {
      start++;
      continue;
    }
    const end = tokenEnd(line, start);
    tokens.push(line.slice(start, end));
    start = end;
  }
  return tokens.flatMap((token) => {
    const bare = token.replace(/["']/g, '');
    return isAssignment(token) ? [bare] : bare.split(/\s+/).filter(Boolean);
  });
}

/** The index past the options from `start`, skipping the arguments of `withArgument` options. */
function skipOptions(
  args: readonly string[],
  start: number,
  withArgument: ReadonlySet<string>,
  assignments: boolean,
): number {
  let i = start;
  while (i < args.length && (args[i].startsWith('-') || (assignments && isAssignment(args[i])))) {
    i += withArgument.has(args[i]) ? 2 : 1;
  }
  return i;
}

/**
 * The interpreter a `#!` line runs, e.g. `python3` for `#!/usr/bin/python3` or
 * `#!/usr/bin/env -S python3 -u`. Skips `env` options and NAME=value pairs, and
 * looks through package runners (`npx tsx` runs `tsx`).
 */
export function shebangInterpreter(sourceText: string): string | undefined {
  if (!sourceText.startsWith('#!')) return undefined;
  const firstLine = sourceText.slice(2, SHEBANG_HEAD_BYTES).split(/\r?\n/, 1)[0];
  const args = shebangArguments(firstLine);
  let i =
    args.length > 0 && basename(args[0]) === 'env'
      ? skipOptions(args, 1, ENV_OPTIONS_WITH_ARGUMENT, true)
      : 0;
  if (args[i] !== undefined && PACKAGE_RUNNERS.has(basename(args[i]))) {
    i = skipOptions(args, i + 1, RUNNER_OPTIONS_WITH_ARGUMENT, false);
  }
  return args[i] === undefined ? undefined : basename(args[i]);
}

/** Provider hooks claiming extensionless files whose interpreter matches `interpreter`. */
export function shebangClassifier(interpreter: RegExp) {
  return {
    shouldClassifyFileContent: isShebangCandidate,
    classifyFileContent: (filePath: string, sourceText: string) => {
      const name = isShebangCandidate(filePath) ? shebangInterpreter(sourceText) : undefined;
      return name !== undefined && interpreter.test(name);
    },
  };
}
