import { runResolutionChecks } from '../check-resolution.mjs';
import { compareRuntimeProjects } from '../native/dispatch.mjs';

await compareRuntimeProjects(import.meta.url, {
  runtime: 'ruby',
  file: 'dispatch.rb',
  reporter: './report.rb',
  flags: ['--disable-gems'],
  declaration: /^ *def (\w+)$/,
  invocation: /^ *(?:\w+\.)?(\w+)\(\)$/,
});
runResolutionChecks(import.meta.url);
