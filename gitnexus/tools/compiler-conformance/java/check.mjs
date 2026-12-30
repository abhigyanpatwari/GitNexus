import path from 'node:path';
import { runFixtureOwnership, runNode } from '../test-runner.mjs';

const script = (name) => path.join(import.meta.dirname, name);
const spring = script('spring-check.mjs');
const env = { ...process.env };
delete env.GITNEXUS_BENCH;
runNode(
  [
    '--test',
    script('../fixture-ownership.test.mjs'),
    script('../native-reporter.test.mjs'),
    script('platform-packages.test.mjs'),
  ],
  { env },
);
runFixtureOwnership(import.meta.url, env);
runNode([script('check-compiler.mjs'), ...process.argv.slice(2)], { env });
runNode([script('check-resolution.mjs')], { env });
runNode([spring], { env });
runNode([script('check-products.mjs')], { env });

// Run timing assertions without V8 instrumentation. The ordinary Spring pass
// checks correctness with coverage enabled on the same fixture families.
if (process.env.GITNEXUS_BENCH === '1') {
  const timingEnv = { ...process.env };
  delete timingEnv.NODE_V8_COVERAGE;
  runNode([spring, 'annotation-scaling', 'aspect-scaling', 'route-scaling'], { env: timingEnv });
}
