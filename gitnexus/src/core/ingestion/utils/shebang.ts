import { constants, type Stats } from 'node:fs';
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

/** Errors that mean "no regular file here": vanished, a non-directory or
 * looping path component, a directory (Windows), or a socket (ENXIO). */
const NOT_A_FILE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'EISDIR', 'ENXIO']);

const isNotAFileError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code;
  return code !== undefined && NOT_A_FILE.has(code);
};

/**
 * The stat of the regular file at `absolutePath`; `null` when the entry is
 * anything else or has vanished; `undefined` when its type cannot be read
 * (for example no search access on a parent directory).
 */
async function regularFileStat(absolutePath: string): Promise<Stats | null | undefined> {
  try {
    const stat = await fs.stat(absolutePath);
    return stat.isFile() ? stat : null;
  } catch (error) {
    return isNotAFileError(error) ? null : undefined;
  }
}

/**
 * The first SHEBANG_HEAD_BYTES of a file, or '' when the path is not a regular
 * file (directory, FIFO, socket, device, broken or looping symlink) or has
 * vanished. A file that cannot be opened, such as one with no read access, throws.
 */
export async function readFileHead(absolutePath: string): Promise<string> {
  // Check the type on the path first, so a device, FIFO or socket is never
  // opened. Check it again on the handle, so the read cannot be redirected to
  // another file between the check and the open.
  const checked = await regularFileStat(absolutePath);
  if (checked === null) return '';
  let handle: FileHandle;
  try {
    // O_NONBLOCK keeps a FIFO swapped in after the check from blocking the open;
    // O_NOCTTY keeps a terminal from becoming the controlling one.
    handle = await fs.open(
      absolutePath,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0),
    );
  } catch (error) {
    if (isNotAFileError(error)) return '';
    throw error;
  }
  try {
    const opened = await handle.stat();
    const sameFile =
      checked === undefined || (opened.dev === checked.dev && opened.ino === checked.ino);
    if (!opened.isFile() || !sameFile) return '';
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

// GNU `env` options that take a separate argument.
const ENV_OPTIONS_WITH_ARGUMENT = new Set(['-a', '--argv0', '-u', '--unset', '-C', '--chdir']);

const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);

// Package-runner options that take a separate argument (`npx -p tsx node`).
const RUNNER_OPTIONS_WITH_ARGUMENT = new Set(['-p', '--package']);

const isAssignment = (arg: string) => /^\w+=/.test(arg);

const basename = (arg: string) => arg.slice(arg.lastIndexOf('/') + 1);

/**
 * Splits an `env -S` string: blanks separate arguments, and quotes group text
 * into one argument without splitting it (`"python3 -u"` names one command).
 */
// ponytail: no `\` escapes, `${VAR}` expansion, `#` comments or unterminated-quote
// errors; add them when a real shebang needs one.
const splitString = (text: string): string[] =>
  (text.match(/(?:[^\s"']|"[^"]*"|'[^']*')+/g) ?? []).map((arg) => arg.replace(/["']/g, ''));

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
 * The interpreter a `#!` line runs on Linux, e.g. `python3` for `#!/usr/bin/python3`
 * or `#!/usr/bin/env -S python3 -u`. The kernel ends the interpreter at the first
 * space or tab and passes the rest of the line as one argument, so `env` sees
 * separate words only through `-S`. `\r` is not a separator: a CRLF line names
 * `python3\r`, which does not run. Looks through package runners (`npx tsx` runs `tsx`).
 */
export function shebangInterpreter(sourceText: string): string | undefined {
  if (!sourceText.startsWith('#!')) return undefined;
  const line = sourceText.slice(2, SHEBANG_HEAD_BYTES).split('\n', 1)[0];
  // ponytail: rejoining the argument's words with one space changes only spacing
  // inside it, which no interpreter name or option depends on.
  const [interpreter, ...rest] = line.split(/[ \t]+/).filter(Boolean);
  if (interpreter === undefined) return undefined;
  const argument = rest.join(' ');
  let command: string | undefined = interpreter;
  let args = argument ? [argument] : [];
  if (basename(interpreter) === 'env') {
    // `-S` may follow flags in the same word (`-vS`); its string holds the words.
    const split = /^(?:-[iv0]*S|--split-string=)(.*)$/s.exec(argument);
    if (split) args = splitString(split[1]);
    const i = skipOptions(args, 0, ENV_OPTIONS_WITH_ARGUMENT, true);
    [command, args] = [args[i], args.slice(i + 1)];
  }
  if (command !== undefined && PACKAGE_RUNNERS.has(basename(command))) {
    command = args[skipOptions(args, 0, RUNNER_OPTIONS_WITH_ARGUMENT, false)];
  }
  return command === undefined ? undefined : basename(command);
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
