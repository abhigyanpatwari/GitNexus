import path from 'node:path';

/**
 * The repository a tool command's `--repo` names. The backend matches a path
 * exactly and then tries it as part of a name, so from a subfolder `.` was not
 * found, or picked an unrelated repository with a dot in its name (`site.js`).
 *
 * `.` is the nearest indexed folder from the working directory up to its Git
 * root. When none is indexed it is the Git root itself, which the backend
 * reports as not found. Any other value is passed on as written.
 */
export async function resolveRepoOption(repo: string | undefined): Promise<string | undefined> {
  if (repo === undefined || !/^\.[\\/]*$/.test(repo)) return repo;
  const [{ findGitRootByDotGit, getGitRoot }, { canonicalizePath, hasIndex }] = await Promise.all([
    import('../storage/git.js'),
    import('../storage/repo-manager.js'),
  ]);
  // Git reports real paths, while a Windows working directory can be reached
  // through a junction. Compare real paths so the search stops at the root.
  const cwd = canonicalizePath(process.cwd());
  const gitRoot = getGitRoot(cwd) ?? findGitRootByDotGit(cwd);
  const root = gitRoot === null ? path.parse(cwd).root : canonicalizePath(gitRoot);
  let folder = cwd;
  while (!(await hasIndex(folder).catch(() => false))) {
    const parent = path.dirname(folder);
    if (parent === folder || path.relative(root, folder) === '')
      return gitRoot === null ? cwd : root;
    folder = parent;
  }
  return folder;
}
