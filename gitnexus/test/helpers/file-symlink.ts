import { symlink } from 'node:fs/promises';
import type { TestContext } from 'vitest';

/** Exercise the real link whenever the host allows file symlinks. */
export async function linkTestFile(target: string, link: string, skip: TestContext['skip']) {
  try {
    await symlink(target, link, 'file');
  } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') {
      skip('Creating file symlinks requires Windows Developer Mode or elevation.');
    }
    throw error;
  }
}
