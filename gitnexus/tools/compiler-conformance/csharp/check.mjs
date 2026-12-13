import { runResolutionChecks } from '../check-resolution.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkProjects, readProjects } from '../native/projects.mjs';
import { compilerPath } from '../toolchain.mjs';

const dotnet = compilerPath('dotnet');

// Use the compiler shipped with the SDK. Build in an isolated directory so a
// project in the checkout cannot add targets, analyzers, or package sources.
function buildReporter(cwd) {
  const env = { ...process.env, DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1' };
  const run = (...args) =>
    execFileSync(dotnet, args, { encoding: 'utf8', cwd, env, timeout: 120_000 });
  const version = run('--version').trim();
  const major = Number(version.split('.')[0]);
  assert.ok(
    Number.isInteger(major) && major >= 8,
    'Requires .NET SDK 8 or newer, found ' + version,
  );
  for (const file of ['Oracle.csproj', 'Program.cs'])
    copyFileSync(new URL(file, import.meta.url), path.join(cwd, file));
  writeFileSync(
    path.join(cwd, 'NuGet.Config'),
    '<configuration><packageSources><clear /></packageSources></configuration>',
  );
  const output = path.join(cwd, 'out');
  console.log('Building Roslyn reporter with .NET SDK', version);
  run(
    'build',
    'Oracle.csproj',
    '-p:OracleMajor=' + major,
    '--disable-build-servers',
    '--output',
    output,
  );
  return ({ root, names }) => JSON.parse(run(path.join(output, 'Oracle.dll'), root, ...names));
}

const projects = readProjects(new URL('./fixtures.json', import.meta.url), ['.cs']);
const temp = mkdtempSync(path.join(tmpdir(), 'gitnexus-roslyn-'));
try {
  await checkProjects(projects, buildReporter(temp));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
runResolutionChecks(import.meta.url);
