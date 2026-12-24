import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { runNativeChecks } from '../native/runner.mjs';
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

await runNativeChecks(import.meta.url, { extensions: ['.cs'], build: buildReporter });
