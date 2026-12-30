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
  // Check the type on the path first, which keeps a device, FIFO or socket from
  // being opened in the normal case. POSIX offers no way to learn a path's type
  // without either a racy path check or an open, so a path swapped in after the
  // check is opened (without blocking, without a controlling terminal, and
  // without reading it). The handle check then rejects it, which keeps a swapped
  // path from being read.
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

const PACKAGE_RUNNERS = new Set(['npx', 'pnpx', 'bunx']);

// Package-runner options that take a separate argument (`npx -p tsx node`).
const RUNNER_OPTIONS_WITH_ARGUMENT = new Set(['-p', '--package']);

const basename = (arg: string) => arg.slice(arg.lastIndexOf('/') + 1);

/**
 * An `${NAME}` in an `env -S` string. Its value is unknown while indexing, so a
 * decision that would depend on it makes the whole line unclassifiable.
 */
const VARIABLE = '';

/**
 * One word `env` receives. `solid` is false for an unquoted word made only of
 * expansions: it vanishes when they are all empty, which shifts every later word.
 */
interface EnvWord {
  text: string;
  solid: boolean;
}

const word = (text: string): EnvWord => ({ text, solid: true });

// `env -S` separators are the C-locale blanks; Unicode spaces are ordinary characters.
const SPLIT_BLANKS = ' \t\n\v\f\r';
const SPLIT_CONTROL_ESCAPES: Readonly<Record<string, string | undefined>> = {
  t: '\t',
  n: '\n',
  f: '\f',
  v: '\v',
  r: '\r',
};
const SPLIT_LITERAL_ESCAPES = '"\'#$\\';

/** The character a backslash escape stands for in an `env -S` string, or undefined when env rejects it. */
function escapedChar(next: string | undefined): string | undefined {
  if (next === undefined) return undefined;
  return SPLIT_LITERAL_ESCAPES.includes(next) ? next : SPLIT_CONTROL_ESCAPES[next];
}

/**
 * Splits an `env -S` string as GNU env 9.7 does. Blanks separate words; quotes
 * group text; `#` at the start of a word begins a comment. Outside quotes `\_`
 * separates and `\c` ends the string; in double quotes `\_` is a space and `\c`
 * is an error; in single quotes only `\\` and `\'` are escapes. `${NAME}`
 * expands; a bare `$` is an error. `step` returns the index of the next
 * character to read, or -1 when env rejects the string.
 */
class StringSplitter {
  private readonly words: EnvWord[] = [];
  private buffer = '';
  private open = false; // a word has started (text or quotes seen)
  private solid = false; // ... and is more than expansions
  private quote = '';

  step(text: string, i: number): number {
    if (this.quote === "'") return this.singleQuoted(text, i);
    if (text[i] === '\\') return this.escape(text, i);
    if (text[i] === '$') return this.expansion(text, i);
    if (this.quote === '"') this.doubleQuoted(text[i]);
    else if (this.unquoted(text[i])) return text.length;
    return i + 1;
  }

  /** The words, or undefined when a quote is left open. */
  finish(): EnvWord[] | undefined {
    if (this.quote !== '') return undefined;
    this.flush();
    return this.words;
  }

  private add(text: string): void {
    this.buffer += text;
    this.open = this.solid = true;
  }

  private flush(): void {
    if (this.open) this.words.push({ text: this.buffer, solid: this.solid });
    this.buffer = '';
    this.open = this.solid = false;
  }

  private singleQuoted(text: string, i: number): number {
    const next = text[i + 1];
    if (text[i] === "'") this.quote = '';
    else if (text[i] === '\\' && (next === '\\' || next === "'")) return this.addAndSkip(next, i);
    else this.buffer += text[i];
    return i + 1;
  }

  private addAndSkip(char: string, i: number): number {
    this.buffer += char;
    return i + 2;
  }

  private doubleQuoted(c: string): void {
    if (c === '"') this.quote = '';
    else this.add(c);
  }

  /** True when the rest of the string is a comment. */
  private unquoted(c: string): boolean {
    if (SPLIT_BLANKS.includes(c)) this.flush();
    else if (c === '#' && !this.open) return true;
    else if (c === '"' || c === "'") {
      this.quote = c;
      this.open = this.solid = true;
    } else this.add(c);
    return false;
  }

  private escape(text: string, i: number): number {
    const next = text[i + 1];
    const quoted = this.quote !== '';
    if (next === 'c' && !quoted) return text.length;
    if (next === '_' && !quoted) {
      this.flush();
      return i + 2;
    }
    const char = next === '_' ? ' ' : escapedChar(next);
    if (char === undefined) return -1;
    this.add(char);
    return i + 2;
  }

  private expansion(text: string, i: number): number {
    const end = text.indexOf('}', i);
    const named = end >= 0 && /^[A-Za-z_]\w*$/.test(text.slice(i + 2, end));
    if (text[i + 1] !== '{' || !named) return -1;
    this.buffer += VARIABLE;
    this.open = true;
    return end + 1;
  }
}

/** The words of an `env -S` string, or undefined when env rejects it (nothing runs). */
function splitString(text: string): EnvWord[] | undefined {
  const splitter = new StringSplitter();
  let i = 0;
  while (i >= 0 && i < text.length) i = splitter.step(text, i);
  return i < 0 ? undefined : splitter.finish();
}

// GNU env 9.7 options: letter or long name, and whether a value follows. `-0`,
// `--help` and `--version` are absent on purpose: with them nothing runs.
const ENV_SHORT_FLAGS = 'iv';
const ENV_SHORT_WITH_VALUE: Readonly<Record<string, string | undefined>> = {
  S: 'split-string',
  u: 'unset',
  C: 'chdir',
  a: 'argv0',
};
const ENV_LONG = new Map<string, 'flag' | 'optional' | 'value'>([
  ['ignore-environment', 'flag'],
  ['debug', 'flag'],
  ['list-signal-handling', 'flag'],
  ['block-signal', 'optional'],
  ['default-signal', 'optional'],
  ['ignore-signal', 'optional'],
  ['unset', 'value'],
  ['chdir', 'value'],
  ['argv0', 'value'],
  ['split-string', 'value'],
]);

/** The long option `name` names, as getopt_long does: exactly, or by a unique prefix. */
function longOption(name: string): [string, 'flag' | 'optional' | 'value'] | undefined {
  const exact = ENV_LONG.get(name);
  if (exact !== undefined) return [name, exact];
  const matches = [...ENV_LONG].filter(([key]) => name !== '' && key.startsWith(name));
  return matches.length === 1 ? matches[0] : undefined;
}

/** An option word: its name, a value given in the same word, and whether the next word is its value. */
interface EnvOption {
  name?: string;
  value?: string;
  needsNext: boolean;
}

function parseLongOption(text: string): EnvOption | undefined {
  const eq = text.indexOf('=');
  const found = longOption(text.slice(2, eq < 0 ? undefined : eq));
  if (found === undefined) return undefined;
  const [name, kind] = found;
  if (eq < 0) return { name, needsNext: kind === 'value' };
  return kind === 'flag' ? undefined : { name, value: text.slice(eq + 1), needsNext: false };
}

/** Bundled short options (`-iu`, `-vS`, `-uHOME`): the first one with a value ends the word. */
function parseShortOptions(text: string): EnvOption | undefined {
  for (let k = 1; k < text.length; k++) {
    if (ENV_SHORT_FLAGS.includes(text[k])) continue;
    const name = ENV_SHORT_WITH_VALUE[text[k]];
    if (name === undefined) return undefined; // not an env option, or a variable
    const value = text.slice(k + 1);
    return value === '' ? { name, needsNext: true } : { name, value, needsNext: false };
  }
  return { needsNext: false };
}

// Signals as Linux/glibc names them: `INT`, `SIGINT`, `int` and the number all work.
const SIGNAL_NAMES = new Set(
  'HUP INT QUIT ILL TRAP ABRT IOT BUS FPE KILL USR1 SEGV USR2 PIPE ALRM TERM STKFLT CHLD CLD CONT STOP TSTP TTIN TTOU URG XCPU XFSZ VTALRM PROF WINCH IO POLL PWR SYS'.split(
    ' ',
  ),
);

/** Whether env accepts one item of a signal list; KILL and STOP cannot be reset or ignored, only blocked. */
function validSignal(item: string, blockable: boolean): boolean {
  if (item === '') return true;
  const number = /^\d+$/.test(item) ? Number(item) : undefined;
  const name = item.toUpperCase().replace(/^SIG/, '');
  const realtime = /^RT(MIN|MAX)(?:([+-])(\d+))?$/.exec(name);
  if (realtime) {
    const [, base, sign, offset] = realtime;
    return sign === undefined || (sign === (base === 'MIN' ? '+' : '-') && Number(offset) <= 30);
  }
  const catchable =
    number === undefined ? name !== 'KILL' && name !== 'STOP' : number !== 9 && number !== 19;
  const exists = number === undefined ? SIGNAL_NAMES.has(name) : number >= 1 && number <= 64;
  return exists && (catchable || blockable);
}

/**
 * Whether env accepts the value: it refuses an empty or `=`-bearing name to
 * unset, an empty directory and an unknown signal, and a variable could be
 * any of those.
 */
function acceptsValue(name: string | undefined, value: string | undefined): boolean {
  if (name === 'unset' || name === 'chdir') {
    return !!value && !value.includes(VARIABLE) && !(name === 'unset' && value.includes('='));
  }
  if (!name?.endsWith('-signal') || value === undefined) return true;
  return value.split(',').every((item) => validSignal(item, name === 'block-signal'));
}

/** Reads the option at `queue[i]`: how many words it uses and, for `-S`, the words its string splits into. */
function readEnvOption(
  queue: EnvWord[],
  i: number,
): { used: number; split?: EnvWord[] } | undefined {
  const { text } = queue[i];
  const option = text.startsWith('--') ? parseLongOption(text) : parseShortOptions(text);
  if (option === undefined) return undefined;
  const next = option.needsNext ? queue[i + 1] : undefined;
  if (option.needsNext && !next?.solid) return undefined;
  const value = next?.text ?? option.value;
  if (!acceptsValue(option.name, value)) return undefined;
  const used = next ? 2 : 1;
  if (option.name !== 'split-string') return { used };
  const split = value?.includes(VARIABLE) ? undefined : splitString(value ?? '');
  return split && { used, split };
}

/** Whether a word ends the options, is `--`, an option, or cannot be told apart (it may vanish or start with a variable). */
function optionWordKind(word: EnvWord | undefined): 'option' | 'end' | 'terminator' | 'unknown' {
  if (word === undefined || !word.solid || word.text.startsWith(VARIABLE)) return 'unknown';
  if (word.text === '--') return 'terminator';
  return word.text.startsWith('-') && word.text !== '-' ? 'option' : 'end';
}

/**
 * Consumes env's leading options (and a `--`), splicing each `-S` string in place.
 * Returns the words and the index of the first word after them, or undefined when
 * an option is malformed or a word cannot be told apart from one.
 */
function skipEnvOptions(words: EnvWord[]): { queue: EnvWord[]; i: number } | undefined {
  let queue = words;
  let i = 0;
  for (;;) {
    const kind = optionWordKind(queue[i]);
    if (kind === 'unknown') return undefined;
    if (kind !== 'option') return { queue, i: kind === 'terminator' ? i + 1 : i };
    const option = readEnvOption(queue, i);
    if (option === undefined) return undefined;
    if (option.split) {
      queue = [...option.split, ...queue.slice(i + option.used)];
      i = 0;
    } else {
      i += option.used;
    }
  }
}

/**
 * The command GNU `env` runs for these words, followed by its arguments, or
 * undefined when env runs nothing or the answer depends on a variable's value.
 * Order matters: options, then an optional `-`, then `NAME=VALUE` words (any word
 * containing `=`), then the command. `-S` splices its split words in place.
 */
function envCommand(words: EnvWord[]): EnvWord[] | undefined {
  const skipped = skipEnvOptions(words);
  if (!skipped) return undefined;
  const { queue } = skipped;
  let { i } = skipped;
  if (queue[i]?.text === '-') i++;
  while (queue[i]?.text.includes('=')) i++;
  const command = queue[i];
  return command?.solid && !command.text.includes(VARIABLE) ? queue.slice(i) : undefined;
}

/** The first non-option word of a package runner's arguments (`npx -p tsx node` runs `node`). */
function runnerCommand(args: EnvWord[]): EnvWord | undefined {
  let i = 0;
  while (i < args.length) {
    const { text, solid } = args[i];
    if (!solid || text.startsWith(VARIABLE)) return undefined;
    if (!text.startsWith('-')) return args[i];
    const takesValue = RUNNER_OPTIONS_WITH_ARGUMENT.has(text);
    if (takesValue && !args[i + 1]?.solid) return undefined;
    i += takesValue ? 2 : 1;
  }
  return undefined;
}

const isBlank = (c: string | undefined) => c === ' ' || c === '\t';

const skipBlanks = (text: string, from: number) => {
  let i = from;
  while (isBlank(text[i])) i++;
  return i;
};

/**
 * The interpreter a `#!` line runs on Linux, e.g. `python3` for `#!/usr/bin/python3`
 * or `#!/usr/bin/env -S python3 -u`. The kernel ends the interpreter at the first
 * space or tab and passes the rest of the line as one argument, so `env` sees
 * separate words only through `-S`. `\r` is not a separator: a CRLF line names
 * `python3\r`, which does not run. Looks through package runners (`npx tsx` runs `tsx`).
 * Undefined when nothing runs or a `${VAR}` in an `env -S` string decides the name.
 */
export function shebangInterpreter(sourceText: string): string | undefined {
  if (!sourceText.startsWith('#!')) return undefined;
  let line = sourceText.slice(2, SHEBANG_HEAD_BYTES).split('\n', 1)[0];
  // The kernel drops trailing blanks, ends the interpreter at the first blank and
  // hands over everything after the blanks that follow it as one argument.
  let end = line.length;
  while (end > 0 && isBlank(line[end - 1])) end--;
  line = line.slice(0, end);
  const start = skipBlanks(line, 0);
  let nameEnd = start;
  while (nameEnd < line.length && !isBlank(line[nameEnd])) nameEnd++;
  const interpreter = line.slice(start, nameEnd);
  if (interpreter === '') return undefined;
  const argument = line.slice(skipBlanks(line, nameEnd));
  let [command, ...args] = [word(interpreter), ...(argument ? [word(argument)] : [])];
  while (basename(command.text) === 'env') {
    const run = envCommand(args); // `env` named as the command runs again
    if (run === undefined) return undefined;
    [command, ...args] = run;
  }
  const target = PACKAGE_RUNNERS.has(basename(command.text)) ? runnerCommand(args) : command;
  const name = target === undefined ? '' : basename(target.text);
  return name === '' || name.includes(VARIABLE) ? undefined : name;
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
