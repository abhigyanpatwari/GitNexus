import { runBenchmarkTool } from '../lib/benchmark-tools.mjs';

export function revParse(cwd, ref) {
  if (typeof ref !== 'string' || !/^\w[\w./-]*$/.test(ref)) {
    throw new Error('--ref must be a commit SHA or a simple Git ref');
  }
  return runBenchmarkTool('git', ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], {
    cwd,
    encoding: 'utf8',
  }).trim();
}
