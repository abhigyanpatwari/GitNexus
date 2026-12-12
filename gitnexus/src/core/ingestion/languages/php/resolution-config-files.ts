/** Composer manifests whose PSR-4 maps `import-target.ts` loads. */
export function isPhpResolutionConfigFile(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  return name === 'composer.json';
}
