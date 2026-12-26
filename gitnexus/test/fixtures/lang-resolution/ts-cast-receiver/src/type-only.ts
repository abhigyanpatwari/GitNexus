import type { Service } from './a/service';
// Two modules export `Service`, so no workspace-unique fallback can pick the target:
// the cast name has to resolve through the type-only import.
export function viaTypeOnlyImport(x: unknown): string {
  return (x as Service).run();
}
