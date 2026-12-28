/**
 * Import a portable GitNexus index bundle into the current checkout's index (#3068).
 */
import path from 'node:path';
import { getGitRoot } from '../storage/git.js';
import { importIndexBundle, IndexTransferError } from '../core/index-transfer.js';

export const importIndexCommand = async (dir: string): Promise<void> => {
  console.log('\n  GitNexus Import Index\n');

  const gitRoot = getGitRoot(process.cwd());
  if (!gitRoot) {
    console.log('  Not inside a git repository.\n');
    process.exitCode = 1;
    return;
  }

  const bundleDir = path.resolve(dir);
  try {
    const result = await importIndexBundle(gitRoot, bundleDir);
    console.log(`  Imported commit ${result.commit}`);
    console.log(`  Slot: ${result.storagePath}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`  ${message}\n`);
    if (!(error instanceof IndexTransferError)) {
      console.log('  Import failed unexpectedly.\n');
    }
    process.exitCode = 1;
  }
};
