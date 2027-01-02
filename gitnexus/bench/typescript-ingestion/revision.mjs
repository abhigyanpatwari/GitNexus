import { runBenchmarkTool } from '../lib/benchmark-tools.mjs';

export function commitArgument(ref) {
  if (typeof ref !== 'string' || !/^(?![-./])[\p{L}\p{M}\p{N}\p{So}_+./-]+$/u.test(ref)) {
    throw new Error('--ref must be a commit SHA or a simple Git ref');
  }
  return `${ref}^{commit}`;
}

export function revParse(cwd, ref) {
  const args = ['rev-parse', '--verify', '--end-of-options', commitArgument(ref)];
  return runBenchmarkTool('git', args, { cwd, encoding: 'utf8' }).trim();
}
