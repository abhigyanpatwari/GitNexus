/**
 * Local agent CLI clients for wiki generation.
 *
 * These providers use the user's authenticated local CLI session instead of
 * an OpenAI-compatible HTTP API.
 */

import fs from 'fs/promises';
import { existsSync } from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawn } from 'child_process';
import { StringDecoder } from 'string_decoder';
import type { LLMResponse, CallLLMOptions } from './llm-client.js';

import { logger } from '../logger.js';

export type LocalAgentProvider = 'claude' | 'codex' | 'opencode' | 'copilot';

export interface LocalCLIConfig {
  model?: string;
  workingDirectory?: string;
  requestTimeoutMs?: number;
}

const COMMANDS: Record<LocalAgentProvider, string> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  copilot: 'copilot',
};

export interface ResolvedCliCommand {
  displayName: string;
  command: string;
  argsPrefix: string[];
}

type LocalCommand = ResolvedCliCommand;

function killChildTree(child: import('child_process').ChildProcess): void {
  if (process.platform === 'win32' && child.pid !== undefined) {
    try {
      execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
      return;
    } catch {
      // Process may have already exited — fall through to child.kill()
    }
  }
  child.kill();
}

function isVerbose(): boolean {
  return process.env.GITNEXUS_VERBOSE === '1';
}

function verboseLog(provider: LocalAgentProvider, ...args: unknown[]): void {
  if (isVerbose()) {
    logger.info({ provider, args }, '[local-cli]');
  }
}

const cachedCommands = new Map<LocalAgentProvider, LocalCommand | null>();

export function detectLocalCLI(provider: LocalAgentProvider): string | null {
  if (cachedCommands.has(provider)) return cachedCommands.get(provider)?.displayName ?? null;
  const commandInfo = resolveLocalCommand(provider);
  if (!commandInfo) {
    cachedCommands.set(provider, null);
    return null;
  }
  try {
    execFileSync(commandInfo.command, [...commandInfo.argsPrefix, '--version'], {
      stdio: 'ignore',
    });
    cachedCommands.set(provider, commandInfo);
  } catch (err: unknown) {
    const isNotFound =
      err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT';
    if (!isNotFound && err instanceof Error) {
      logger.warn(
        `${provider} CLI found but --version failed (exit ${(err as { status?: number }).status ?? '?'}). ` +
          `Ensure it is authenticated: run \`${COMMANDS[provider]} --version\` manually.`,
      );
    }
    cachedCommands.set(provider, null);
  }
  return cachedCommands.get(provider)?.displayName ?? null;
}

export function resolveLocalCLIConfig(overrides?: Partial<LocalCLIConfig>): LocalCLIConfig {
  return {
    model: overrides?.model,
    workingDirectory: overrides?.workingDirectory,
    requestTimeoutMs: overrides?.requestTimeoutMs,
  };
}

export async function callClaudeLLM(
  prompt: string,
  config: LocalCLIConfig,
  systemPrompt?: string,
  options?: CallLLMOptions,
): Promise<LLMResponse> {
  const commandInfo = getDetectedCommand('claude');
  if (!commandInfo) {
    throw new Error('Claude CLI not found. Install Claude Code and ensure `claude` is on PATH.');
  }

  const args = ['-p', '--output-format', 'text', '--no-session-persistence'];
  if (config.model) {
    args.push('--model', config.model);
  }
  const fullPrompt = systemPrompt ? `${systemPrompt}\n\n---\n\n${prompt}` : prompt;

  const response = await runLocalCLI('claude', commandInfo, args, config, fullPrompt, options);
  if (!response.content) {
    throw new Error('claude CLI returned empty output');
  }
  return response;
}

export async function callCodexLLM(
  prompt: string,
  config: LocalCLIConfig,
  systemPrompt?: string,
  options?: CallLLMOptions,
): Promise<LLMResponse> {
  const commandInfo = getDetectedCommand('codex');
  if (!commandInfo) {
    throw new Error('Codex CLI not found. Install Codex CLI and ensure `codex` is on PATH.');
  }

  const outputDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-wiki-codex-'));
  const outputPath = path.join(outputDir, 'last-message.txt');
  const workingDirectory = config.workingDirectory || process.cwd();
  const fullPrompt = systemPrompt ? `${systemPrompt}\n\n---\n\n${prompt}` : prompt;
  const args = [
    'exec',
    '--cd',
    workingDirectory,
    '--sandbox',
    'read-only',
    '-c',
    'approval_policy="never"',
    '--color',
    'never',
    '--output-last-message',
    outputPath,
  ];

  if (config.model) {
    args.push('--model', config.model);
  }
  args.push('-');

  try {
    const response = await runLocalCLI('codex', commandInfo, args, config, fullPrompt, options);
    const lastMessage = await fs.readFile(outputPath, 'utf-8').catch(() => '');
    const content = (lastMessage || response.content).trim();
    if (!content) {
      throw new Error('codex CLI returned empty output');
    }
    return { content };
  } finally {
    await fs.rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface OpenCodeEvent {
  type?: string;
  message?: string;
  error?: {
    message?: string;
    name?: string;
    data?: {
      message?: string;
    };
  };
  part?: {
    type?: string;
    text?: string;
  };
}

function parseOpenCodeEventStream(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const textParts: string[] = [];

  for (const line of lines) {
    let event: OpenCodeEvent;
    try {
      event = JSON.parse(line) as OpenCodeEvent;
    } catch {
      continue;
    }

    if (event.type === 'error') {
      const message =
        event.error?.data?.message ||
        event.error?.name ||
        event.message ||
        event.part?.text ||
        line;
      throw new Error(`OpenCode CLI returned error event: ${message}`);
    }

    if (event.type === 'text' && typeof event.part?.text === 'string') {
      textParts.push(event.part.text);
    }
  }

  const content = textParts.join('').trim();
  if (!content) {
    throw new Error('OpenCode CLI returned no text output');
  }
  return content;
}

function buildChildEnv(provider: LocalAgentProvider, workingDirectory: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CI: '1',
  };

  if (provider === 'opencode') {
    // Some OpenCode releases prefer PWD to the subprocess's actual cwd.
    env.PWD = path.resolve(workingDirectory);
    delete env.OPENCODE_SERVER_PASSWORD;
    delete env.OPENCODE_SERVER_USERNAME;
  }

  return env;
}

export async function callOpenCodeLLM(
  prompt: string,
  config: LocalCLIConfig,
  systemPrompt?: string,
  options?: CallLLMOptions,
): Promise<LLMResponse> {
  const commandInfo = getDetectedCommand('opencode');
  if (!commandInfo) {
    throw new Error(
      'OpenCode CLI not found. Install OpenCode CLI and ensure `opencode` is on PATH.',
    );
  }

  const fullPrompt = systemPrompt ? `${systemPrompt}\n\n---\n\n${prompt}` : prompt;
  // OpenCode does not expose a Codex-style read-only sandbox / no-tools flag,
  // so we rely on its non-interactive permission model and tolerate any
  // non-JSON stdout warnings in the parser.
  // OpenCode 2 removed --dir. Both versions accept the subprocess cwd.
  const args = ['run', '--format', 'json'];

  if (config.model) {
    args.push('--model', config.model);
  }

  const response = await runLocalCLI('opencode', commandInfo, args, config, fullPrompt, options);
  return { content: parseOpenCodeEventStream(response.content) };
}

export async function callCopilotLLM(
  prompt: string,
  config: LocalCLIConfig,
  systemPrompt?: string,
  options?: CallLLMOptions,
): Promise<LLMResponse> {
  const commandInfo = getDetectedCommand('copilot');
  if (!commandInfo) {
    throw new Error('GitHub Copilot CLI not found. Install it and ensure `copilot` is on PATH.');
  }

  // The prompt already contains the source excerpts. Allow only ask_user, then
  // disable it, and run outside the repo to avoid loading its local settings.
  const args = [
    '--silent',
    '--available-tools=ask_user',
    '--no-ask-user',
    '--no-custom-instructions',
    '--disable-builtin-mcps',
  ];
  if (config.model) {
    args.push(`--model=${config.model}`);
  }
  const fullPrompt = systemPrompt ? `${systemPrompt}\n\n---\n\n${prompt}` : prompt;
  const workingDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-wiki-copilot-'));

  try {
    const response = await runLocalCLI(
      'copilot',
      commandInfo,
      args,
      { ...config, workingDirectory },
      fullPrompt,
      options,
    );
    if (!response.content) {
      throw new Error('GitHub Copilot CLI returned empty output');
    }
    return response;
  } finally {
    await fs.rm(workingDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}

function runLocalCLI(
  provider: LocalAgentProvider,
  commandInfo: LocalCommand,
  args: string[],
  config: LocalCLIConfig,
  stdinText?: string,
  options?: CallLLMOptions,
): Promise<LLMResponse> {
  const finalArgs = [...commandInfo.argsPrefix, ...args];
  const workingDirectory = config.workingDirectory || process.cwd();
  verboseLog(
    provider,
    'Spawning:',
    commandInfo.command,
    maskPromptArgs(provider, finalArgs).join(' '),
  );
  verboseLog(provider, 'Working directory:', workingDirectory);
  if (config.model) {
    verboseLog(provider, 'Model:', config.model);
  } else {
    verboseLog(provider, 'Model: default');
  }

  const startTime = Date.now();

  return new Promise((resolve, reject) => {
    const child = spawn(commandInfo.command, finalArgs, {
      cwd: workingDirectory,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: buildChildEnv(provider, workingDirectory),
    });

    if (provider === 'opencode' && isVerbose()) {
      logger.info({ provider, pid: child.pid }, 'OpenCode PWD aligned with subprocess cwd');
    }
    verboseLog(provider, 'Process spawned with PID:', child.pid);

    let stdout = '';
    let stderr = '';
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdinError: Error | undefined;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;

    const rejectOnce = (error: Error) => {
      if (settled) return;
      settled = true;
      if (killTimer !== undefined) clearTimeout(killTimer);
      reject(error);
    };

    const resolveOnce = (response: LLMResponse) => {
      if (settled) return;
      settled = true;
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolve(response);
    };

    if (config.requestTimeoutMs !== undefined && config.requestTimeoutMs > 0) {
      killTimer = setTimeout(() => {
        killChildTree(child);
        const duration =
          config.requestTimeoutMs! >= 60_000
            ? `${Math.round(config.requestTimeoutMs! / 60_000)}m`
            : `${Math.round(config.requestTimeoutMs! / 1_000)}s`;
        rejectOnce(
          new Error(
            `${provider} CLI timed out after ${duration}. ` +
              'Increase --timeout or omit it to disable the request timeout.',
          ),
        );
      }, config.requestTimeoutMs);
    }

    child.stdout.on('data', (chunk: Buffer) => {
      const chunkStr = stdoutDecoder.write(chunk);
      stdout += chunkStr;
      verboseLog(provider, `[stdout] received ${chunkStr.length} chars, total: ${stdout.length}`);
      options?.onChunk?.(stdout.length);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      const chunkStr = stderrDecoder.write(chunk);
      stderr += chunkStr;
      verboseLog(provider, '[stderr]', chunkStr.trim());
    });

    child.stdin.on('error', (err: Error) => {
      stdinError = err;
      verboseLog(provider, 'stdin error:', err.message);
    });

    child.on('close', (code) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      verboseLog(provider, `Process exited with code ${code} after ${elapsed}s`);

      if (code !== 0) {
        const details = stderr.trim() || stdinError?.message || stdout.trim();
        rejectOnce(new Error(`${provider} CLI exited with code ${code}: ${details}`));
        return;
      }
      if (stdinError) {
        rejectOnce(new Error(`${provider} CLI stdin error: ${stdinError.message}`));
        return;
      }
      resolveOnce({ content: stdout.trim() });
    });

    child.on('error', (err) => {
      rejectOnce(new Error(`Failed to spawn ${provider} CLI: ${err.message}`));
    });

    child.stdin.end(stdinText);
  });
}

function maskPromptArgs(provider: LocalAgentProvider, args: string[]): string[] {
  if (provider === 'codex') {
    return args.map((arg) => (arg === '-' ? '[stdin prompt]' : arg));
  }
  return args;
}

function getDetectedCommand(provider: LocalAgentProvider): LocalCommand | null {
  detectLocalCLI(provider);
  return cachedCommands.get(provider) ?? null;
}

/**
 * Resolve a PATH command for spawn/execFile without a shell.
 * On Windows, npm shims are `.cmd` files that Node cannot execFile/spawn
 * directly — prefer a native `.exe` from `where.exe`, else `cmd.exe /d /s /c`.
 */
export function resolveWindowsCliCommand(displayName: string): ResolvedCliCommand {
  if (process.platform !== 'win32') {
    return { displayName, command: displayName, argsPrefix: [] };
  }

  const located = findWindowsCommand(`${displayName}.cmd`) || findWindowsCommand(displayName);
  if (located && /\.exe$/i.test(located)) {
    return { displayName, command: located, argsPrefix: [] };
  }

  // Last-resort fallback for installations that only expose a .cmd shim.
  return {
    displayName,
    command: process.env.ComSpec || 'cmd.exe',
    argsPrefix: ['/d', '/s', '/c', displayName],
  };
}

function resolveLocalCommand(provider: LocalAgentProvider): LocalCommand | null {
  const displayName = COMMANDS[provider];
  if (process.platform !== 'win32') {
    return resolveWindowsCliCommand(displayName);
  }

  if (provider === 'copilot') {
    return resolveCopilotWindowsCommand();
  }

  const npmBin = findWindowsCommand(`${displayName}.cmd`) || findWindowsCommand(displayName);
  if (npmBin) {
    const binDir = path.dirname(npmBin);
    if (provider === 'claude') {
      const exePath = path.join(
        binDir,
        'node_modules',
        '@anthropic-ai',
        'claude-code',
        'bin',
        'claude.exe',
      );
      if (existsSync(exePath)) {
        return { displayName, command: exePath, argsPrefix: [] };
      }
    }

    if (provider === 'codex') {
      const scriptPath = path.join(binDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (existsSync(scriptPath)) {
        return { displayName, command: process.execPath, argsPrefix: [scriptPath] };
      }
    }
  }

  return resolveWindowsCliCommand(displayName);
}

function resolveCopilotWindowsCommand(): LocalCommand | null {
  const displayName = COMMANDS.copilot;
  const executable = findWindowsCommand('$PATH:copilot.exe');
  if (executable) {
    return { displayName, command: executable, argsPrefix: [] };
  }

  const shim = findWindowsCommand('$PATH:copilot.cmd');
  if (!shim) return null;

  // Run the npm loader directly so cmd.exe never interprets model arguments.
  const loader = path.join(
    path.dirname(shim),
    'node_modules',
    '@github',
    'copilot',
    'npm-loader.js',
  );
  if (!existsSync(loader)) return null;
  return { displayName, command: process.execPath, argsPrefix: [loader] };
}

function findWindowsCommand(command: string): string | null {
  try {
    const output = execFileSync('where.exe', [command], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return (
      output
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean) ?? null
    );
  } catch {
    return null;
  }
}
