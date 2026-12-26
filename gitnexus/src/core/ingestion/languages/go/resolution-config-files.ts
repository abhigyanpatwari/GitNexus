/** Module and workspace files read by `workspace-config.ts`. */
export function isGoResolutionConfigFile(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  return name === 'go.mod' || name === 'go.work';
}
