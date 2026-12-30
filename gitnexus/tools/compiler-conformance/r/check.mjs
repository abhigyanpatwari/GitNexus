import { runResolutionChecks } from '../check-resolution.mjs';
import { compareRuntimeProjects } from '../native/dispatch.mjs';

await compareRuntimeProjects(import.meta.url, {
  runtime: 'r',
  file: 'dispatch.R',
  reporter: './report.R',
  flags: ['--vanilla', '--default-packages=NULL'],
  declaration: /^ *(\w+) <- function\(\) \{$/,
  invocation: /^ *(\w+)\(\)$/,
});
runResolutionChecks(import.meta.url);
