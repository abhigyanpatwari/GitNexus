import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  claudeConfigPaths,
  getEditorTargets,
  hookTarget,
  mcpTarget,
  skillTarget,
} from '../../src/cli/editor-targets.js';

const HOME = path.resolve('/home/user');

describe('claudeConfigPaths', () => {
  it('defaults to ~/.claude with the MCP file beside it in HOME', () => {
    expect(claudeConfigPaths(HOME, {})).toEqual({
      dir: path.join(HOME, '.claude'),
      mcpFile: path.join(HOME, '.claude.json'),
    });
  });

  it('moves both the config dir and .claude.json under CLAUDE_CONFIG_DIR', () => {
    const relocated = path.resolve('/cfg/claude');
    expect(claudeConfigPaths(HOME, { CLAUDE_CONFIG_DIR: relocated })).toEqual({
      dir: relocated,
      mcpFile: path.join(relocated, '.claude.json'),
    });
  });

  it('treats an empty CLAUDE_CONFIG_DIR as unset', () => {
    expect(claudeConfigPaths(HOME, { CLAUDE_CONFIG_DIR: '' })).toEqual(claudeConfigPaths(HOME, {}));
  });

  it('resolves a relative CLAUDE_CONFIG_DIR against the working directory', () => {
    const { dir, mcpFile } = claudeConfigPaths(HOME, { CLAUDE_CONFIG_DIR: 'rel/claude' });
    expect(dir).toBe(path.resolve('rel/claude'));
    expect(mcpFile).toBe(path.join(path.resolve('rel/claude'), '.claude.json'));
  });
});

describe('getEditorTargets — Claude Code under CLAUDE_CONFIG_DIR', () => {
  const relocated = path.resolve('/cfg/claude');
  const env = { CLAUDE_CONFIG_DIR: relocated };

  it('routes the MCP file, skills, settings and hook scripts to the relocated root', () => {
    expect(mcpTarget('claude', HOME, env).file).toBe(path.join(relocated, '.claude.json'));
    expect(skillTarget('claude', HOME, env).dir).toBe(path.join(relocated, 'skills'));
    const hooks = hookTarget('claude', HOME, env);
    expect(hooks.settingsFile).toBe(path.join(relocated, 'settings.json'));
    expect(hooks.scriptDir).toBe(path.join(relocated, 'hooks', 'gitnexus'));
  });

  it('leaves every other editor rooted at HOME', () => {
    const relocatedTargets = getEditorTargets(HOME, env);
    const defaultTargets = getEditorTargets(HOME, {});
    const others = <T extends { id: string }>(list: T[]) => list.filter((t) => t.id !== 'claude');
    expect(others(relocatedTargets.mcpJsonc)).toEqual(others(defaultTargets.mcpJsonc));
    expect(others(relocatedTargets.skills)).toEqual(others(defaultTargets.skills));
    expect(others(relocatedTargets.hooks)).toEqual(others(defaultTargets.hooks));
    expect(relocatedTargets.codex).toEqual(defaultTargets.codex);
  });
});

describe('getEditorTargets — Codex under CODEX_HOME', () => {
  it('takes CODEX_HOME from the injected environment, like CLAUDE_CONFIG_DIR', () => {
    const codexHome = path.resolve('/cfg/codex');
    expect(getEditorTargets(HOME, { CODEX_HOME: codexHome }).codex.configFile).toBe(
      path.join(codexHome, 'config.toml'),
    );
    expect(getEditorTargets(HOME, {}).codex.configFile).toBe(
      path.join(HOME, '.codex', 'config.toml'),
    );
  });
});

describe('getEditorTargets — AtomCode under ATOMCODE_HOME', () => {
  const atomcodePaths = (env: NodeJS.ProcessEnv) => ({
    mcp: mcpTarget('atomcode', HOME, env).file,
    skills: skillTarget('atomcode', HOME, env).dir,
  });
  const under = (root: string) => ({
    mcp: path.join(root, 'mcp.json'),
    skills: path.join(root, 'skills'),
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
  ])('defaults to ~/.atomcode when ATOMCODE_HOME is %s', (_label, value) => {
    expect(atomcodePaths({ ATOMCODE_HOME: value })).toEqual(under(path.join(HOME, '.atomcode')));
  });

  it.each([
    ['an absolute', path.resolve('/cfg/atomcode')],
    ['a relative', path.join('rel', 'atomcode')],
  ])('moves the MCP file and skills under %s ATOMCODE_HOME', (_label, value) => {
    expect(atomcodePaths({ ATOMCODE_HOME: value })).toEqual(under(path.resolve(value)));
  });

  it('leaves every other editor rooted at HOME', () => {
    const withoutAtomCode = (env: NodeJS.ProcessEnv) => {
      const targets = getEditorTargets(HOME, env);
      return {
        ...targets,
        mcpJsonc: targets.mcpJsonc.filter((t) => t.id !== 'atomcode'),
        skills: targets.skills.filter((t) => t.id !== 'atomcode'),
      };
    };
    expect(withoutAtomCode({ ATOMCODE_HOME: path.resolve('/cfg/atomcode') })).toEqual(
      withoutAtomCode({}),
    );
  });
});
