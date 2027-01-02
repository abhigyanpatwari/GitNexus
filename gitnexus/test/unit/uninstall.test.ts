import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

// Codex uninstall shells out to `codex mcp remove`; make it fail by default
// so the TOML-strip fallback path is exercised in tests that don't override it.
const execFileMock = vi.fn((...args: any[]) => {
  const callback = args.at(-1);
  if (typeof callback === 'function') {
    callback(new Error('codex not found'), '', '');
  }
});

vi.mock('child_process', () => ({
  execFile: execFileMock,
  // uninstall.ts imports setup.ts (for LEGACY_SKILL_DIR_NAMES), which also
  // imports execFileSync — the mock must export it or the import throws.
  execFileSync: vi.fn(),
}));

describe('uninstallCommand', () => {
  let tempHome: string;
  let originalHome: string | undefined;
  let originalUserProfile: string | undefined;
  let originalCodexHome: string | undefined;
  let originalSkillsRoot: string | undefined;
  let originalExitCode: typeof process.exitCode;
  let skillsRoot: string;

  const importUninstall = async () => (await import('../../src/cli/uninstall.js')).uninstallCommand;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();

    originalHome = process.env.HOME;
    originalUserProfile = process.env.USERPROFILE;
    originalCodexHome = process.env.CODEX_HOME;
    delete process.env.CODEX_HOME;
    originalSkillsRoot = process.env.GITNEXUS_TEST_SKILLS_ROOT;
    originalExitCode = process.exitCode;

    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'gn-uninstall-'));
    process.env.HOME = tempHome;
    process.env.USERPROFILE = tempHome;

    // Stage a fixture skills source so listGitnexusSkillNames() resolves
    // deterministically without depending on __dirname under Vitest.
    skillsRoot = path.join(tempHome, 'pkg-skills');
    await fs.mkdir(skillsRoot, { recursive: true });
    await fs.writeFile(path.join(skillsRoot, 'gitnexus-exploring.md'), '# explore', 'utf-8');
    await fs.writeFile(path.join(skillsRoot, 'gitnexus-cli.md'), '# cli', 'utf-8');
    process.env.GITNEXUS_TEST_SKILLS_ROOT = skillsRoot;

    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    process.env.HOME = originalHome;
    process.env.USERPROFILE = originalUserProfile;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    if (originalSkillsRoot === undefined) delete process.env.GITNEXUS_TEST_SKILLS_ROOT;
    else process.env.GITNEXUS_TEST_SKILLS_ROOT = originalSkillsRoot;
    // The command sets process.exitCode=1 on partial failure; restore it so a
    // test exercising that path doesn't make the whole vitest run exit non-zero.
    process.exitCode = originalExitCode;
    await fs.rm(tempHome, { recursive: true, force: true });
  });

  it.each([0, 2])(
    'keeps valid JSON when a hook is last in its list (indent %i)',
    async (indent) => {
      const settingsJson = path.join(tempHome, '.claude', 'settings.json');
      const hook = (command: string) => ({ type: 'command', command });
      const settings = (own: object[], shared: object[]) => ({
        hooks: {
          PreToolUse: [{ matcher: 'Write', hooks: [hook('mine')] }, ...own],
          PostToolUse: [{ matcher: 'Bash', hooks: [hook('mine'), ...shared] }],
        },
      });
      const ours = hook('node "gitnexus-hook.cjs"');
      await fs.mkdir(path.dirname(settingsJson), { recursive: true });
      await fs.writeFile(
        settingsJson,
        JSON.stringify(settings([{ matcher: 'Bash', hooks: [ours] }], [ours]), null, indent),
      );

      const uninstallCommand = await importUninstall();
      await uninstallCommand({ force: true });

      const raw = await fs.readFile(settingsJson, 'utf-8');
      expect(raw).toBe(JSON.stringify(settings([], []), null, indent));
    },
  );

  it.each([
    ['after the comma', '{MINE}, // note, one\n      {OURS}\n    ]', '{MINE} // note, one\n    ]'],
    ['before the comma', '{MINE} /* note, one */, {OURS}]', '{MINE} /* note, one */]'],
    ['with a URL', '{MINE} /* http://x */, {OURS}]', '{MINE} /* http://x */]'],
    ['and no line break after', '{MINE}, // note, one\n{OURS}]', '{MINE} // note, one\n]'],
    ['and a CRLF', '{MINE}, // note, one\r\n{OURS}]', '{MINE} // note, one\r\n]'],
  ])('keeps a comment %s when the last hook is removed', async (_label, before, after) => {
    const settingsJson = path.join(tempHome, '.claude', 'settings.json');
    const entry = (command: string) =>
      `{ "hooks": [{ "type": "command", "command": "${command}" }] }`;
    const settings = (list: string) =>
      `{ "hooks": { "PreToolUse": [${list}`
        .replace('{MINE}', entry('mine'))
        .replace('{OURS}', entry('gitnexus-hook.cjs')) + ' } }\n';
    await fs.mkdir(path.dirname(settingsJson), { recursive: true });
    await fs.writeFile(settingsJson, settings(before));

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    expect(await fs.readFile(settingsJson, 'utf-8')).toBe(settings(after));
  });

  it.each([
    [
      'duplicate event with a non-array first value',
      `{"hooks":{
        "PreToolUse":{"matcher":"Read","hooks":[{"command":"mine"}]},
        "PreToolUse":[{"hooks":[{"command":"other"}]},{"hooks":[{"command":"gitnexus-hook.cjs"}]}]
      }}`,
    ],
    [
      'duplicate root hooks',
      `{
        "hooks":{"PreToolUse":[{"hooks":[{"command":"mine"}]}]},
        "hooks":{"PreToolUse":[{"hooks":[{"command":"gitnexus-hook.cjs"}]}]}
      }`,
    ],
    [
      'duplicate hooks on a whole entry',
      `{"hooks":{"PreToolUse":[{
        "hooks":[{"command":"mine"}],
        "hooks":[{"command":"gitnexus-hook.cjs"}]
      }]}}`,
    ],
    [
      'duplicate hooks on a shared entry',
      `{"hooks":{"PreToolUse":[{
        "hooks":[{"command":"mine"},{"command":"other"}],
        "hooks":[{"command":"keep"},{"command":"gitnexus-hook.cjs"}]
      }]}}`,
    ],
    [
      'duplicate command',
      '{"hooks":{"PreToolUse":[{"hooks":[{"command":"mine","command":"gitnexus-hook.cjs"}]}]}}',
    ],
    ['non-array event', '{"hooks":{"PreToolUse":{"hooks":[{"command":"gitnexus-hook.cjs"}]}}}'],
    ['non-array hooks', '{"hooks":{"PreToolUse":[{"hooks":{"command":"gitnexus-hook.cjs"}}]}}'],
  ])('leaves settings and the hook script intact for %s', async (_label, raw) => {
    const settings = path.join(tempHome, '.claude', 'settings.json');
    const script = path.join(tempHome, '.claude', 'hooks', 'gitnexus', 'gitnexus-hook.cjs');
    await fs.mkdir(path.dirname(script), { recursive: true });
    await fs.writeFile(settings, raw);
    await fs.writeFile(script, '// hook');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    expect(await fs.readFile(settings)).toEqual(Buffer.from(raw));
    expect(await fs.readFile(script, 'utf-8')).toBe('// hook');
    expect(process.exitCode).toBe(1);
  });

  it('removes the gitnexus MCP entry from ~/.claude.json, preserving others', async () => {
    const claudeJson = path.join(tempHome, '.claude.json');
    await fs.writeFile(
      claudeJson,
      JSON.stringify({
        existingKey: 'keep-me',
        mcpServers: {
          gitnexus: { command: 'gitnexus', args: ['mcp'] },
          other: { command: 'foo' },
        },
      }),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const config = JSON.parse(await fs.readFile(claudeJson, 'utf-8'));
    expect(config.mcpServers.gitnexus).toBeUndefined();
    expect(config.mcpServers.other).toEqual({ command: 'foo' });
    expect(config.existingKey).toBe('keep-me');
  });

  it.each([0, 2])('keeps the byte order mark on uninstall (indent %i)', async (indent) => {
    const claudeJson = path.join(tempHome, '.claude.json');
    const settingsJson = path.join(tempHome, '.claude', 'settings.json');
    const mine = { matcher: 'Write', hooks: [{ type: 'command', command: 'mine' }] };
    const ours = { matcher: 'Bash', hooks: [{ type: 'command', command: 'gitnexus-hook.cjs' }] };
    const withBom = (entries: object[]) =>
      `\ufeff${JSON.stringify({ hooks: { PreToolUse: entries } }, null, indent)}`;
    await fs.mkdir(path.dirname(settingsJson), { recursive: true });
    await fs.writeFile(
      claudeJson,
      `\ufeff${JSON.stringify({ mcpServers: { gitnexus: { command: 'g' }, other: { command: 'x' } } })}`,
    );
    await fs.writeFile(settingsJson, withBom([mine, ours]));

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const mcp = await fs.readFile(claudeJson, 'utf-8');
    const settings = await fs.readFile(settingsJson, 'utf-8');
    expect(mcp.startsWith('\ufeff{')).toBe(true);
    expect(JSON.parse(mcp.slice(1))).toEqual({ mcpServers: { other: { command: 'x' } } });
    expect(settings).toBe(withBom([mine]));
  });

  it('dry run (no --force) leaves files untouched', async () => {
    const claudeJson = path.join(tempHome, '.claude.json');
    const raw = JSON.stringify({
      mcpServers: { gitnexus: { command: 'gitnexus', args: ['mcp'] } },
    });
    await fs.writeFile(claudeJson, raw, 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand();

    expect(await fs.readFile(claudeJson, 'utf-8')).toBe(raw);
  });

  it('removes gitnexus hook entries and the hook-script dir, preserving other hooks', async () => {
    const settingsPath = path.join(tempHome, '.claude', 'settings.json');
    await fs.mkdir(path.join(tempHome, '.claude'), { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: 'node ".../gitnexus-hook.cjs"' }],
            },
            { matcher: 'Read', hooks: [{ type: 'command', command: 'my-own-hook' }] },
          ],
          PostToolUse: [
            {
              matcher: 'Bash',
              hooks: [{ type: 'command', command: 'node ".../gitnexus-hook.cjs"' }],
            },
          ],
        },
      }),
      'utf-8',
    );
    const hookDir = path.join(tempHome, '.claude', 'hooks', 'gitnexus');
    await fs.mkdir(hookDir, { recursive: true });
    await fs.writeFile(path.join(hookDir, 'gitnexus-hook.cjs'), '// hook', 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const config = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
    expect(config.hooks.PreToolUse).toHaveLength(1);
    expect(config.hooks.PreToolUse[0].hooks[0].command).toBe('my-own-hook');
    expect(config.hooks.PostToolUse).toHaveLength(0);
    await expect(fs.access(hookDir)).rejects.toThrow();
  });

  it('removes installed gitnexus skill directories from ~/.claude/skills', async () => {
    const skillsDir = path.join(tempHome, '.claude', 'skills');
    await fs.mkdir(path.join(skillsDir, 'gitnexus-exploring'), { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'gitnexus-exploring', 'SKILL.md'), '# x', 'utf-8');
    await fs.mkdir(path.join(skillsDir, 'gitnexus-cli'), { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'gitnexus-cli', 'SKILL.md'), '# y', 'utf-8');
    // A user's own skill that must survive.
    await fs.mkdir(path.join(skillsDir, 'my-skill'), { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'my-skill', 'SKILL.md'), '# mine', 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    await expect(fs.access(path.join(skillsDir, 'gitnexus-exploring'))).rejects.toThrow();
    await expect(fs.access(path.join(skillsDir, 'gitnexus-cli'))).rejects.toThrow();
    await expect(fs.access(path.join(skillsDir, 'my-skill'))).resolves.toBeUndefined();
  });

  it('removes the AtomCode MCP entry and skills from $ATOMCODE_HOME when it is set', async () => {
    const atomcodeHome = path.join(tempHome, 'relocated', 'atomcode');
    const mcpJson = path.join(atomcodeHome, 'mcp.json');
    const skillDir = path.join(atomcodeHome, 'skills', 'gitnexus-cli');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '# y', 'utf-8');
    await fs.writeFile(
      mcpJson,
      JSON.stringify({ mcpServers: { gitnexus: { command: 'npx' }, other: { command: 'foo' } } }),
      'utf-8',
    );
    vi.stubEnv('ATOMCODE_HOME', atomcodeHome);

    try {
      const uninstallCommand = await importUninstall();
      await uninstallCommand({ force: true });
    } finally {
      vi.unstubAllEnvs();
    }

    const { mcpServers } = JSON.parse(await fs.readFile(mcpJson, 'utf-8'));
    expect(mcpServers).toEqual({ other: { command: 'foo' } });
    await expect(fs.access(skillDir)).rejects.toThrow();
  });

  it('removes the MCP entry, hooks and skills from $CLAUDE_CONFIG_DIR when it is set', async () => {
    const configDir = path.join(tempHome, 'relocated', 'claude');
    process.env.CLAUDE_CONFIG_DIR = configDir;
    try {
      await fs.mkdir(path.join(configDir, 'skills', 'gitnexus-cli'), { recursive: true });
      await fs.writeFile(
        path.join(configDir, 'skills', 'gitnexus-cli', 'SKILL.md'),
        '# y',
        'utf-8',
      );
      await fs.writeFile(
        path.join(configDir, '.claude.json'),
        JSON.stringify({ keep: 1, mcpServers: { gitnexus: { command: 'npx' } } }),
        'utf-8',
      );
      await fs.writeFile(
        path.join(configDir, 'settings.json'),
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: 'Bash',
                hooks: [{ type: 'command', command: 'node ".../gitnexus-hook.cjs"' }],
              },
            ],
          },
        }),
        'utf-8',
      );
      const hookDir = path.join(configDir, 'hooks', 'gitnexus');
      await fs.mkdir(hookDir, { recursive: true });
      await fs.writeFile(path.join(hookDir, 'gitnexus-hook.cjs'), '// hook', 'utf-8');

      const uninstallCommand = await importUninstall();
      await uninstallCommand({ force: true });

      const mcp = JSON.parse(await fs.readFile(path.join(configDir, '.claude.json'), 'utf-8'));
      expect(mcp.keep).toBe(1);
      expect(mcp.mcpServers?.gitnexus).toBeUndefined();
      const settings = JSON.parse(
        await fs.readFile(path.join(configDir, 'settings.json'), 'utf-8'),
      );
      expect(settings.hooks.PreToolUse).toHaveLength(0);
      await expect(fs.access(hookDir)).rejects.toThrow();
      await expect(fs.access(path.join(configDir, 'skills', 'gitnexus-cli'))).rejects.toThrow();
    } finally {
      // vitest.config.ts pins it to '' so a developer shell's value never leaks in.
      process.env.CLAUDE_CONFIG_DIR = '';
    }
  });

  // ── renamed skills: the legacy dir name must still be uninstalled ──
  it('removes a legacy renamed skill dir (gitnexus-pr-review) absent from the bundled source', async () => {
    const skillsDir = path.join(tempHome, '.claude', 'skills');
    // A pre-rename install left the old name behind; the fixture skillsRoot
    // (post-rename bundled source) does not contain it.
    await fs.mkdir(path.join(skillsDir, 'gitnexus-pr-review'), { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'gitnexus-pr-review', 'SKILL.md'), '# old', 'utf-8');
    // A user's own skill that must survive.
    await fs.mkdir(path.join(skillsDir, 'my-skill'), { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'my-skill', 'SKILL.md'), '# mine', 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    await expect(fs.access(path.join(skillsDir, 'gitnexus-pr-review'))).rejects.toThrow();
    await expect(fs.access(path.join(skillsDir, 'my-skill'))).resolves.toBeUndefined();
  });

  it('strips the [mcp_servers.gitnexus] section from Codex config.toml, keeping other tables', async () => {
    const codexDir = path.join(tempHome, '.codex');
    await fs.mkdir(codexDir, { recursive: true });
    const configPath = path.join(codexDir, 'config.toml');
    await fs.writeFile(
      configPath,
      [
        '[mcp_servers.other]',
        'command = "other"',
        'args = ["mcp"]',
        '',
        '[mcp_servers.gitnexus]',
        'command = "gitnexus"',
        'args = ["mcp"]',
        '',
      ].join('\n'),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const result = await fs.readFile(configPath, 'utf-8');
    expect(result).not.toContain('[mcp_servers.gitnexus]');
    expect(result).toContain('[mcp_servers.other]');
    expect(result).toContain('command = "other"');
  });

  it('dry-runs and removes only the active CODEX_HOME MCP entry', async () => {
    const activeHome = path.join(tempHome, 'active-codex');
    const activeConfig = path.join(activeHome, 'config.toml');
    const defaultConfig = path.join(tempHome, '.codex', 'config.toml');
    const activeHooks = path.join(activeHome, 'hooks.json');
    const defaultHooks = path.join(tempHome, '.codex', 'hooks.json');
    const activeScriptDir = path.join(activeHome, 'hooks', 'gitnexus');
    const defaultScriptDir = path.join(tempHome, '.codex', 'hooks', 'gitnexus');
    const activeRaw = '[mcp_servers.gitnexus]\ncommand = "active"\n';
    const defaultRaw = '[mcp_servers.gitnexus]\ncommand = "default"\n';
    const hooksRaw = JSON.stringify({
      hooks: {
        PreToolUse: [
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node gitnexus-hook.cjs' }] },
          { matcher: 'Read', hooks: [{ type: 'command', command: 'user-hook' }] },
        ],
      },
    });
    await fs.mkdir(activeHome);
    await fs.mkdir(path.dirname(defaultConfig));
    await fs.mkdir(activeScriptDir, { recursive: true });
    await fs.mkdir(defaultScriptDir, { recursive: true });
    await fs.writeFile(activeConfig, activeRaw);
    await fs.writeFile(defaultConfig, defaultRaw);
    await fs.writeFile(activeHooks, hooksRaw);
    await fs.writeFile(defaultHooks, hooksRaw);
    process.env.CODEX_HOME = activeHome;

    const uninstallCommand = await importUninstall();
    await uninstallCommand();
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(activeConfig);
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).toContain(activeHooks);
    expect(await fs.readFile(activeConfig, 'utf-8')).toBe(activeRaw);
    expect(await fs.readFile(activeHooks, 'utf-8')).toBe(hooksRaw);

    await uninstallCommand({ force: true });
    expect(await fs.readFile(activeConfig, 'utf-8')).not.toContain('[mcp_servers.gitnexus]');
    expect(await fs.readFile(defaultConfig, 'utf-8')).toBe(defaultRaw);
    const remaining = JSON.parse(await fs.readFile(activeHooks, 'utf-8'));
    expect(remaining.hooks.PreToolUse).toHaveLength(1);
    expect(remaining.hooks.PreToolUse[0].hooks[0].command).toBe('user-hook');
    expect(await fs.readFile(defaultHooks, 'utf-8')).toBe(hooksRaw);
    await expect(fs.access(activeScriptDir)).rejects.toThrow();
    await expect(fs.access(defaultScriptDir)).resolves.toBeUndefined();
  });

  it('leaves a corrupt JSON config untouched', async () => {
    const claudeJson = path.join(tempHome, '.claude.json');
    const corrupt = '{ not valid json !!!';
    await fs.writeFile(claudeJson, corrupt, 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    expect(await fs.readFile(claudeJson, 'utf-8')).toBe(corrupt);
  });

  it('is a no-op when nothing is configured', async () => {
    const uninstallCommand = await importUninstall();
    await expect(uninstallCommand({ force: true })).resolves.toBeUndefined();
  });

  // ── #1: empty derived skill name must not wipe the whole skills dir ──
  it('does not wipe the skills dir when the source has a bare ".md" file', async () => {
    // A stray bare ".md" → basename('.md', '.md') === '' → would resolve to
    // the skills dir itself if unguarded.
    await fs.writeFile(path.join(skillsRoot, '.md'), 'stray', 'utf-8');

    const skillsDir = path.join(tempHome, '.claude', 'skills');
    await fs.mkdir(path.join(skillsDir, 'gitnexus-exploring'), { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'gitnexus-exploring', 'SKILL.md'), '# x', 'utf-8');
    await fs.mkdir(path.join(skillsDir, 'user-skill'), { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'user-skill', 'SKILL.md'), '# mine', 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    // The skills dir and the user skill survive; only the gitnexus skill went.
    await expect(fs.access(skillsDir)).resolves.toBeUndefined();
    await expect(fs.access(path.join(skillsDir, 'user-skill'))).resolves.toBeUndefined();
    await expect(fs.access(path.join(skillsDir, 'gitnexus-exploring'))).rejects.toThrow();
  });

  // ── #2: corrupt settings.json must not orphan the hook script ──
  it('keeps the hook-script dir when settings.json is corrupt (avoids dangling hook)', async () => {
    const settingsPath = path.join(tempHome, '.claude', 'settings.json');
    await fs.mkdir(path.join(tempHome, '.claude'), { recursive: true });
    const corrupt = '{ not valid json !!!';
    await fs.writeFile(settingsPath, corrupt, 'utf-8');
    const hookDir = path.join(tempHome, '.claude', 'hooks', 'gitnexus');
    await fs.mkdir(hookDir, { recursive: true });
    await fs.writeFile(path.join(hookDir, 'gitnexus-hook.cjs'), '// hook', 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    // Entry couldn't be removed → script dir must stay, and we flag failure.
    expect(await fs.readFile(settingsPath, 'utf-8')).toBe(corrupt);
    await expect(fs.access(hookDir)).resolves.toBeUndefined();
    expect(process.exitCode).toBe(1);
  });

  // ── #3: element-granular hook removal preserves a co-located user hook ──
  it('removes only the gitnexus command from a shared hook entry, keeping user commands', async () => {
    const settingsPath = path.join(tempHome, '.claude', 'settings.json');
    await fs.mkdir(path.join(tempHome, '.claude'), { recursive: true });
    await fs.writeFile(
      settingsPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: 'Bash',
              hooks: [
                { type: 'command', command: 'node ".../gitnexus-hook.cjs"' },
                { type: 'command', command: 'my-own-inline-hook' },
              ],
            },
          ],
        },
      }),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const config = JSON.parse(await fs.readFile(settingsPath, 'utf-8'));
    // Entry survives because it still holds the user's command.
    expect(config.hooks.PreToolUse).toHaveLength(1);
    expect(config.hooks.PreToolUse[0].hooks).toHaveLength(1);
    expect(config.hooks.PreToolUse[0].hooks[0].command).toBe('my-own-inline-hook');
  });

  // ── OpenCode MCP uses a distinct keyPath: ['mcp', 'gitnexus'] ──
  it('removes the gitnexus entry from OpenCode opencode.json (mcp.gitnexus), preserving others', async () => {
    const opencodeJson = path.join(tempHome, '.config', 'opencode', 'opencode.json');
    await fs.mkdir(path.dirname(opencodeJson), { recursive: true });
    await fs.writeFile(
      opencodeJson,
      JSON.stringify({
        mcp: {
          gitnexus: { type: 'local', command: ['gitnexus', 'mcp'] },
          other: { type: 'local', command: ['foo'] },
        },
      }),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const config = JSON.parse(await fs.readFile(opencodeJson, 'utf-8'));
    expect(config.mcp.gitnexus).toBeUndefined();
    expect(config.mcp.other).toEqual({ type: 'local', command: ['foo'] });
  });

  it.each(['opencode.jsonc', 'config.json'])(
    'removes the gitnexus entry from OpenCode %s, preserving comments',
    async (fileName) => {
      const configPath = path.join(tempHome, '.config', 'opencode', fileName);
      await fs.mkdir(path.dirname(configPath), { recursive: true });
      await fs.writeFile(
        configPath,
        [
          '{',
          '  // keep this comment',
          '  "mcp": {',
          '    "gitnexus": { "type": "local", "command": ["gitnexus", "mcp"] },',
          '    "other": { "type": "local", "command": ["foo"] }',
          '  }',
          '}',
        ].join('\n'),
        'utf-8',
      );

      const uninstallCommand = await importUninstall();
      await uninstallCommand({ force: true });

      const raw = await fs.readFile(configPath, 'utf-8');
      expect(raw).toContain('keep this comment');
      expect(raw).not.toContain('"gitnexus"');
      expect(raw).toContain('"other"');
    },
  );

  it('leaves OpenCode config.jsonc untouched because OpenCode does not read it', async () => {
    const configJsonc = path.join(tempHome, '.config', 'opencode', 'config.jsonc');
    await fs.mkdir(path.dirname(configJsonc), { recursive: true });
    await fs.writeFile(
      configJsonc,
      [
        '{',
        '  // keep this comment',
        '  "mcp": {',
        '    "gitnexus": { "type": "local", "command": ["gitnexus", "mcp"] },',
        '    "other": { "type": "local", "command": ["foo"] }',
        '  }',
        '}',
      ].join('\n'),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const raw = await fs.readFile(configJsonc, 'utf-8');
    expect(raw).toContain('"gitnexus"');
  });

  // ── OpenCode hooks plugin: a single auto-loaded file ──
  it('removes the OpenCode hooks plugin file, preserving sibling plugins', async () => {
    const pluginFile = path.join(tempHome, '.config', 'opencode', 'plugins', 'gitnexus.js');
    const sibling = path.join(tempHome, '.config', 'opencode', 'plugins', 'mine.js');
    await fs.mkdir(path.dirname(pluginFile), { recursive: true });
    await fs.writeFile(pluginFile, '// gitnexus', 'utf-8');
    await fs.writeFile(sibling, '// mine', 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    await expect(fs.access(pluginFile)).rejects.toThrow();
    expect(await fs.readFile(sibling, 'utf-8')).toBe('// mine');
  });

  it('dry-run keeps the OpenCode hooks plugin file', async () => {
    const pluginFile = path.join(tempHome, '.config', 'opencode', 'plugins', 'gitnexus.js');
    await fs.mkdir(path.dirname(pluginFile), { recursive: true });
    await fs.writeFile(pluginFile, '// gitnexus', 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand();

    expect(await fs.readFile(pluginFile, 'utf-8')).toBe('// gitnexus');
  });

  it('reports a non-ENOENT stat error on the plugin file instead of silently skipping', async () => {
    const pluginFile = path.join(tempHome, '.config', 'opencode', 'plugins', 'gitnexus.js');
    await fs.mkdir(path.dirname(pluginFile), { recursive: true });
    await fs.writeFile(pluginFile, '// gitnexus', 'utf-8');

    // Simulate EACCES on the plugin lookup only; every other call passes
    // through. removeFile uses lstat (symlink-safe), so spy on that.
    const realLstat = fs.lstat.bind(fs);
    const statSpy = vi.spyOn(fs, 'lstat').mockImplementation((async (p: any, ...rest: any[]) => {
      if (String(p).endsWith(path.join('plugins', 'gitnexus.js'))) {
        const err: any = new Error(`EACCES: permission denied, stat '${p}'`);
        err.code = 'EACCES';
        throw err;
      }
      return (realLstat as any)(p, ...rest);
    }) as any);

    const logSpy = vi.spyOn(console, 'log');
    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    // Before the fix, removeFile swallowed every stat error → plugin left in
    // place with no error reported. Now EACCES surfaces in the Errors block.
    const output = logSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    expect(output).toContain('hooks plugin');
    expect(statSpy).toHaveBeenCalled();
    // The plugin file was never reached (rm), so it still exists.
    expect(await fs.readFile(pluginFile, 'utf-8')).toBe('// gitnexus');
    expect(process.exitCode).toBe(1);
  });

  it('removes a dangling plugin symlink instead of treating it as absent', async () => {
    const pluginFile = path.join(tempHome, '.config', 'opencode', 'plugins', 'gitnexus.js');
    const missingTarget = path.join(tempHome, 'does-not-exist.js');
    await fs.mkdir(path.dirname(pluginFile), { recursive: true });
    try {
      await fs.symlink(missingTarget, pluginFile);
    } catch (err: any) {
      // Windows without developer mode / admin cannot create symlinks.
      if (['EPERM', 'EOPNOTSUPP', 'UNKNOWN'].includes(err?.code)) return;
      throw err;
    }

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    // Before the fix, stat() followed the link, ENOENT'd, and the symlink
    // survived at the auto-loaded plugins path.
    await expect(fs.lstat(pluginFile)).rejects.toThrow();
  });

  // ── Antigravity MCP + hooks (AfterTool / gitnexus-antigravity-hook) ──
  it('removes Antigravity MCP and AfterTool hooks plus the adapter script dir', async () => {
    const mcpPath = path.join(tempHome, '.gemini', 'antigravity', 'mcp_config.json');
    await fs.mkdir(path.dirname(mcpPath), { recursive: true });
    await fs.writeFile(
      mcpPath,
      JSON.stringify({ mcpServers: { gitnexus: { command: 'gitnexus', args: ['mcp'] } } }),
      'utf-8',
    );

    const geminiSettings = path.join(tempHome, '.gemini', 'settings.json');
    await fs.writeFile(
      geminiSettings,
      JSON.stringify({
        hooks: {
          AfterTool: [
            {
              matcher: 'search_file_content|glob|run_shell_command',
              hooks: [{ type: 'command', command: 'node ".../gitnexus-antigravity-hook.cjs"' }],
            },
            { matcher: 'glob', hooks: [{ type: 'command', command: 'user-after-tool' }] },
          ],
        },
      }),
      'utf-8',
    );
    const adapterDir = path.join(tempHome, '.gemini', 'config', 'hooks', 'gitnexus');
    await fs.mkdir(adapterDir, { recursive: true });
    await fs.writeFile(path.join(adapterDir, 'gitnexus-antigravity-hook.cjs'), '// a', 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    expect(JSON.parse(await fs.readFile(mcpPath, 'utf-8')).mcpServers.gitnexus).toBeUndefined();
    const settings = JSON.parse(await fs.readFile(geminiSettings, 'utf-8'));
    expect(settings.hooks.AfterTool).toHaveLength(1);
    expect(settings.hooks.AfterTool[0].hooks[0].command).toBe('user-after-tool');
    await expect(fs.access(adapterDir)).rejects.toThrow();
  });

  // ── Codex success path: prefer `codex mcp remove`, don't touch the file ──
  it('uses `codex mcp remove` when the binary succeeds and leaves config.toml untouched', async () => {
    execFileMock.mockImplementationOnce((...args: any[]) => {
      const callback = args.at(-1);
      if (typeof callback === 'function') callback(null, '', '');
    });
    const configPath = path.join(tempHome, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    const raw = ['[mcp_servers.gitnexus]', 'command = "gitnexus"', 'args = ["mcp"]', ''].join('\n');
    await fs.writeFile(configPath, raw, 'utf-8');

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    try {
      const uninstallCommand = await importUninstall();
      await uninstallCommand({ force: true });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }

    expect(execFileMock).toHaveBeenCalledWith(
      'codex',
      ['mcp', 'remove', 'gitnexus'],
      expect.objectContaining({ shell: false }),
      expect.any(Function),
    );
    // CLI path handles removal; we must not also rewrite the file.
    expect(await fs.readFile(configPath, 'utf-8')).toBe(raw);
  });

  it('runs `codex mcp remove` as one shell command line on Windows', async () => {
    execFileMock.mockImplementationOnce((...args: any[]) => {
      const callback = args.at(-1);
      if (typeof callback === 'function') callback(null, '', '');
    });
    const configPath = path.join(tempHome, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    const raw = ['[mcp_servers.gitnexus]', 'command = "gitnexus"', 'args = ["mcp"]', ''].join('\n');
    await fs.writeFile(configPath, raw, 'utf-8');

    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const uninstallCommand = await importUninstall();
      await uninstallCommand({ force: true });
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }

    expect(execFileMock).toHaveBeenCalledWith(
      'codex mcp remove gitnexus',
      [],
      expect.objectContaining({ shell: true }),
      expect.any(Function),
    );
    expect(await fs.readFile(configPath, 'utf-8')).toBe(raw);
  });

  // ── #5: TOML fallback also strips descendant sub-tables ──
  it('strips a [mcp_servers.gitnexus.env] sub-table along with the parent', async () => {
    const configPath = path.join(tempHome, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      [
        '[mcp_servers.other]',
        'command = "other"',
        '',
        '[mcp_servers.gitnexus]',
        'command = "gitnexus"',
        '',
        '[mcp_servers.gitnexus.env]',
        'FOO = "bar"',
        '',
        '[mcp_servers.zeta]',
        'command = "zeta"',
        '',
      ].join('\n'),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const out = await fs.readFile(configPath, 'utf-8');
    expect(out).not.toContain('[mcp_servers.gitnexus]');
    expect(out).not.toContain('[mcp_servers.gitnexus.env]');
    expect(out).not.toContain('FOO = "bar"');
    expect(out).toContain('[mcp_servers.other]');
    expect(out).toContain('[mcp_servers.zeta]');
    expect(out).toContain('command = "zeta"');
  });

  // ── #5: TOML fallback ignores a [header] inside a multiline string ──
  it('does not truncate a multiline string that contains a [mcp_servers.gitnexus] literal', async () => {
    const configPath = path.join(tempHome, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      [
        '[mcp_servers.other]',
        'note = """',
        '[mcp_servers.gitnexus]',
        'not a real header',
        '"""',
        'command = "other"',
        '',
        '[mcp_servers.gitnexus]',
        'command = "gitnexus"',
        '',
      ].join('\n'),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const out = await fs.readFile(configPath, 'utf-8');
    // The multiline literal is preserved...
    expect(out).toContain('not a real header');
    expect(out).toContain('command = "other"');
    // ...but the real section's body is gone.
    expect(out).not.toContain('command = "gitnexus"');
  });

  // ── #5 (regression): a multiline line containing an odd count of BOTH
  // delimiters must not desync the scanner (it previously stuck in multiline
  // mode and failed to strip the real section). ──
  it('strips the real section even when a multiline string mixes \'\'\' and """ on one line', async () => {
    const configPath = path.join(tempHome, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      [
        '[mcp_servers.other]',
        // Opens a ''' literal; the """ on this same line is data, not an opener.
        'note = \'\'\'has """ inside',
        'still in string [mcp_servers.gitnexus]',
        "'''",
        'command = "other"',
        '',
        '[mcp_servers.gitnexus]',
        'command = "gitnexus"',
        '',
      ].join('\n'),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const out = await fs.readFile(configPath, 'utf-8');
    // The multiline literal (incl. the fake header line) is preserved...
    expect(out).toContain('still in string [mcp_servers.gitnexus]');
    expect(out).toContain('command = "other"');
    // ...and the real section was actually removed (the bug left it behind).
    expect(out).not.toContain('command = "gitnexus"');
  });

  // ── sweep: a section header with a trailing inline comment is still stripped ──
  it('strips a [mcp_servers.gitnexus] header that has a trailing inline comment', async () => {
    const configPath = path.join(tempHome, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      [
        '[mcp_servers.other]',
        'command = "other"',
        '',
        '[mcp_servers.gitnexus] # GitNexus MCP',
        'command = "gitnexus"',
        '',
      ].join('\n'),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const out = await fs.readFile(configPath, 'utf-8');
    expect(out).not.toContain('mcp_servers.gitnexus');
    expect(out).not.toContain('command = "gitnexus"');
    expect(out).toContain('[mcp_servers.other]');
  });

  // ── sweep: CRLF config.toml keeps its line endings (no silent LF rewrite) ──
  it('preserves CRLF line endings when stripping the Codex section', async () => {
    const configPath = path.join(tempHome, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await fs.writeFile(
      configPath,
      [
        '[mcp_servers.other]',
        'command = "other"',
        '',
        '[mcp_servers.gitnexus]',
        'command = "gitnexus"',
        '',
      ].join('\r\n'),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const out = await fs.readFile(configPath, 'utf-8');
    expect(out).not.toContain('[mcp_servers.gitnexus]');
    expect(out).toContain('[mcp_servers.other]');
    expect(out).toContain('\r\n');
    // No bare LF: every newline is part of a CRLF.
    expect(out).not.toMatch(/[^\r]\n/);
  });

  // ── dry-run leaves hooks and skills intact ──
  it('dry run does not remove hooks, hook scripts, or skills', async () => {
    const settingsPath = path.join(tempHome, '.claude', 'settings.json');
    await fs.mkdir(path.join(tempHome, '.claude'), { recursive: true });
    const settingsRaw = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'node ".../gitnexus-hook.cjs"' }],
          },
        ],
      },
    });
    await fs.writeFile(settingsPath, settingsRaw, 'utf-8');
    const hookDir = path.join(tempHome, '.claude', 'hooks', 'gitnexus');
    await fs.mkdir(hookDir, { recursive: true });
    const skillsDir = path.join(tempHome, '.claude', 'skills', 'gitnexus-cli');
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'SKILL.md'), '# y', 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand(); // no --force

    expect(await fs.readFile(settingsPath, 'utf-8')).toBe(settingsRaw);
    await expect(fs.access(hookDir)).resolves.toBeUndefined();
    await expect(fs.access(skillsDir)).resolves.toBeUndefined();
  });

  // ── skills: directory-layout source ({name}/SKILL.md) is recognized ──
  it('removes a directory-layout skill ({name}/SKILL.md) from a target', async () => {
    await fs.mkdir(path.join(skillsRoot, 'gitnexus-dir-skill'), { recursive: true });
    await fs.writeFile(path.join(skillsRoot, 'gitnexus-dir-skill', 'SKILL.md'), '# d', 'utf-8');

    // Use a non-Claude target to also exercise a second skill destination.
    const opencodeSkills = path.join(tempHome, '.config', 'opencode', 'skills');
    await fs.mkdir(path.join(opencodeSkills, 'gitnexus-dir-skill'), { recursive: true });
    await fs.writeFile(path.join(opencodeSkills, 'gitnexus-dir-skill', 'SKILL.md'), '# d', 'utf-8');
    await fs.mkdir(path.join(opencodeSkills, 'keep-me'), { recursive: true });

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    await expect(fs.access(path.join(opencodeSkills, 'gitnexus-dir-skill'))).rejects.toThrow();
    await expect(fs.access(path.join(opencodeSkills, 'keep-me'))).resolves.toBeUndefined();
  });

  // ── corrupt legacy chain files are informational, not failures ──

  it('reports a corrupt legacy ~/.codebuddy.json informationally and exits 0 (--force)', async () => {
    const legacy = path.join(tempHome, '.codebuddy.json');
    const corrupt = '{ not valid json !!!';
    await fs.writeFile(legacy, corrupt, 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    expect(await fs.readFile(legacy, 'utf-8')).toBe(corrupt);
    expect(process.exitCode).not.toBe(1);
    expect(logLines()).toContain(
      'CodeBuddy MCP (legacy .codebuddy.json is corrupt — left untouched)',
    );
    // Configuration status is unknowable — neither claim may appear.
    expect(logLines()).not.toContain('CodeBuddy MCP (not configured)');
    expect(logLines()).not.toContain('not configured in any detected editor');
  });

  it('reports a corrupt legacy ~/.codebuddy.json informationally in dry-run too', async () => {
    const legacy = path.join(tempHome, '.codebuddy.json');
    const corrupt = '{ not valid json !!!';
    await fs.writeFile(legacy, corrupt, 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand(); // dry-run

    expect(await fs.readFile(legacy, 'utf-8')).toBe(corrupt);
    expect(process.exitCode).not.toBe(1);
    expect(logLines()).toContain(
      'CodeBuddy MCP (legacy .codebuddy.json is corrupt — left untouched)',
    );
  });

  it('still errors and exits 1 when the PRIMARY config file is corrupt', async () => {
    const recommended = path.join(tempHome, '.codebuddy', '.mcp.json');
    await fs.mkdir(path.dirname(recommended), { recursive: true });
    const corrupt = '{ not valid json !!!';
    await fs.writeFile(recommended, corrupt, 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    expect(await fs.readFile(recommended, 'utf-8')).toBe(corrupt);
    expect(logLines()).toContain('.mcp.json is corrupt — left untouched');
    expect(process.exitCode).toBe(1);
  });

  it('does not claim "not configured" when the only finding is a corrupt PRIMARY file', async () => {
    // Qoder has no legacyFiles — its only config is the primary ~/.qoder.json.
    const qoderJson = path.join(tempHome, '.qoder.json');
    const corrupt = '{ not valid json !!!';
    await fs.writeFile(qoderJson, corrupt, 'utf-8');

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    expect(await fs.readFile(qoderJson, 'utf-8')).toBe(corrupt);
    expect(process.exitCode).toBe(1);
    expect(logLines()).toContain('.qoder.json is corrupt — left untouched');
    // The error makes configuration status unknowable — the reassuring
    // headline must not print right above the Errors block.
    expect(logLines()).not.toContain('not configured in any detected editor');
    expect(logLines()).toContain('Nothing removed.');
  });

  it('still errors and exits 1 when a legacy file is UNREADABLE (intentional asymmetry)', async () => {
    const legacy = path.join(tempHome, '.codebuddy.json');
    const raw = JSON.stringify({ mcpServers: { gitnexus: { command: 'gitnexus' } } });
    await fs.writeFile(legacy, raw, 'utf-8');

    const realReadFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file) === legacy) {
        return Promise.reject(
          Object.assign(new Error('EACCES: simulated failure'), { code: 'EACCES' }),
        );
      }
      return (realReadFile as any)(file, ...rest);
    }) as typeof fs.readFile);

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    vi.mocked(fs.readFile).mockRestore();
    // Corrupt-but-readable proves no removable entry; unreadable proves
    // nothing — an environmental problem worth failing over.
    expect(await fs.readFile(legacy, 'utf-8')).toBe(raw);
    expect(logLines()).toContain('CodeBuddy: EACCES');
    expect(process.exitCode).toBe(1);
  });

  // ── multi-candidate sweep combinations ──

  it('removes a gitnexus entry from BOTH chain files when present in both', async () => {
    const recommended = path.join(tempHome, '.codebuddy', '.mcp.json');
    const legacy = path.join(tempHome, '.codebuddy.json');
    await fs.mkdir(path.dirname(recommended), { recursive: true });
    await fs.writeFile(
      recommended,
      JSON.stringify({
        mcpServers: { gitnexus: { command: 'gitnexus' }, keepA: { command: 'a' } },
      }),
      'utf-8',
    );
    await fs.writeFile(
      legacy,
      JSON.stringify({
        mcpServers: { gitnexus: { command: 'gitnexus' }, keepB: { command: 'b' } },
      }),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    const rec = JSON.parse(await fs.readFile(recommended, 'utf-8'));
    const leg = JSON.parse(await fs.readFile(legacy, 'utf-8'));
    expect(rec.mcpServers.gitnexus).toBeUndefined();
    expect(rec.mcpServers.keepA).toEqual({ command: 'a' });
    expect(leg.mcpServers.gitnexus).toBeUndefined();
    expect(leg.mcpServers.keepB).toEqual({ command: 'b' });
    // One removal line per file.
    expect(logLines()).toContain(`in ${recommended}`);
    expect(logLines()).toContain(`in ${legacy}`);
    expect(process.exitCode).not.toBe(1);
  });

  it('does not abort the sweep on a corrupt legacy file: later chain entries are still removed', async () => {
    const deprecated = path.join(tempHome, '.codebuddy', 'mcp.json');
    const legacy = path.join(tempHome, '.codebuddy.json');
    await fs.mkdir(path.dirname(deprecated), { recursive: true });
    const corrupt = '{ not valid json !!!';
    await fs.writeFile(deprecated, corrupt, 'utf-8');
    await fs.writeFile(
      legacy,
      JSON.stringify({ mcpServers: { gitnexus: { command: 'gitnexus' }, mine: { command: 'm' } } }),
      'utf-8',
    );

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    expect(await fs.readFile(deprecated, 'utf-8')).toBe(corrupt);
    const leg = JSON.parse(await fs.readFile(legacy, 'utf-8'));
    expect(leg.mcpServers.gitnexus).toBeUndefined();
    expect(leg.mcpServers.mine).toEqual({ command: 'm' });
    expect(logLines()).toContain('CodeBuddy MCP (legacy mcp.json is corrupt — left untouched)');
    expect(process.exitCode).not.toBe(1);
  });

  // ── ENOENT narrowing: non-ENOENT read failures must surface, not mask ──

  const errnoError = (code: string) =>
    Object.assign(new Error(`${code}: simulated failure`), { code });

  const logLines = () =>
    vi
      .mocked(console.log)
      .mock.calls.map((call) => call.join(' '))
      .join('\n');

  it('reports an error (not "not configured") when an MCP config read fails with EACCES', async () => {
    const claudeJson = path.join(tempHome, '.claude.json');
    const raw = JSON.stringify({
      mcpServers: { gitnexus: { command: 'gitnexus', args: ['mcp'] } },
    });
    await fs.writeFile(claudeJson, raw, 'utf-8');

    const realReadFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file) === claudeJson) return Promise.reject(errnoError('EACCES'));
      return (realReadFile as any)(file, ...rest);
    }) as typeof fs.readFile);

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    vi.mocked(fs.readFile).mockRestore();
    // The file may hold a real gitnexus entry — reporting "not configured"
    // would make the dry-run users trust lie about it.
    expect(await fs.readFile(claudeJson, 'utf-8')).toBe(raw);
    expect(logLines()).toContain('Claude Code: EACCES');
    expect(logLines()).not.toContain('Claude Code MCP (not configured)');
    expect(logLines()).not.toContain('not configured in any detected editor');
    expect(process.exitCode).toBe(1);
  });

  it('keeps the hook-script dir when settings.json is unreadable (EACCES)', async () => {
    const settingsPath = path.join(tempHome, '.claude', 'settings.json');
    await fs.mkdir(path.join(tempHome, '.claude'), { recursive: true });
    const raw = JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: 'Bash',
            hooks: [{ type: 'command', command: 'node ".../gitnexus-hook.cjs"' }],
          },
        ],
      },
    });
    await fs.writeFile(settingsPath, raw, 'utf-8');
    const hookDir = path.join(tempHome, '.claude', 'hooks', 'gitnexus');
    await fs.mkdir(hookDir, { recursive: true });
    await fs.writeFile(path.join(hookDir, 'gitnexus-hook.cjs'), '// hook', 'utf-8');

    const realReadFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file) === settingsPath) return Promise.reject(errnoError('EACCES'));
      return (realReadFile as any)(file, ...rest);
    }) as typeof fs.readFile);

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    vi.mocked(fs.readFile).mockRestore();
    // Masking the failure as 'missing' would delete the scriptDir while the
    // unreadable settings file still references the hook.
    expect(await fs.readFile(settingsPath, 'utf-8')).toBe(raw);
    await expect(fs.access(hookDir)).resolves.toBeUndefined();
    expect(process.exitCode).toBe(1);
  });

  it('records a Codex read error and still cleans up other targets', async () => {
    const configPath = path.join(tempHome, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    const raw = ['[mcp_servers.gitnexus]', 'command = "gitnexus"', ''].join('\n');
    await fs.writeFile(configPath, raw, 'utf-8');

    const skillsDir = path.join(tempHome, '.claude', 'skills', 'gitnexus-cli');
    await fs.mkdir(skillsDir, { recursive: true });
    await fs.writeFile(path.join(skillsDir, 'SKILL.md'), '# y', 'utf-8');

    const realReadFile = fs.readFile;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: any, ...rest: any[]) => {
      if (String(file) === configPath) return Promise.reject(errnoError('EACCES'));
      return (realReadFile as any)(file, ...rest);
    }) as typeof fs.readFile);

    const uninstallCommand = await importUninstall();
    await uninstallCommand({ force: true });

    vi.mocked(fs.readFile).mockRestore();
    // uninstallCodex catches locally: the failure is recorded but the
    // hooks/skills cleanup that runs after Codex still executes.
    expect(await fs.readFile(configPath, 'utf-8')).toBe(raw);
    expect(logLines()).toContain('Codex: EACCES');
    await expect(fs.access(skillsDir)).rejects.toThrow();
    expect(process.exitCode).toBe(1);
  });
});
