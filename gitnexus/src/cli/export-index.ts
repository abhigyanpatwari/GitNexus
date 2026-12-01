/**
 * Export a closed GitNexus index into a portable bundle directory (#3068).
 */
import path from 'node:path';
import { getGitRoot } from '../storage/git.js';
import { exportIndexBundle, IndexTransferError } from '../core/index-transfer.js';

export const exportIndexCommand = async (dir: string): Promise<void> => {
  console.log('\n  GitNexus Export Index\n');

  const gitRoot = getGitRoot(process.cwd());
  if (!gitRoot) {
    console.log('  Not inside a git repository.\n');
    process.exitCode = 1;
    return;
  }

  const outputDir = path.resolve(dir);
  try {
    const manifest = await exportIndexBundle(gitRoot, outputDir);
    console.log(`  Exported commit ${manifest.commit}`);
    console.log(`  Bundle: ${outputDir}`);
    console.log(`  Graph sha256: ${manifest.graphSha256}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`  ${message}\n`);
    if (!(error instanceof IndexTransferError)) {
      console.log('  Export failed unexpectedly.\n');
    }
    process.exitCode = 1;
  }
};
