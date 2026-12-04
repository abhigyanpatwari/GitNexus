import type { DeclaredSourceDirectory } from '../language-provider.js';
import { rustBuildModuleDirectory } from './rust/build-module-directory.js';

/** Scanners and watchers resolve directory declarations before ingestion starts. */
export const declaredSourceDirectories: readonly DeclaredSourceDirectory[] = [
  rustBuildModuleDirectory,
];
