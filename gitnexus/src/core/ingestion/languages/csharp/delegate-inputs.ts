import type { ParsedFile } from 'gitnexus-shared';
import type { collectExtensionFacts } from './extension-facts.js';
import { frameworkDelegateInputs } from './qualified-type-names.js';

/** An implicit lambda parameter shadows outer values even if its delegate
 * is unknown. Only add a type when the declaration proves the entire signature. */
export function populateCsharpDelegateInputs(files: ParsedFile[], config: unknown): void {
  for (const [index, file] of files.entries()) {
    const facts = file.captureSideChannel as ReturnType<typeof collectExtensionFacts>;
    const inputs = facts?.lambdaInputs;
    if (!inputs) continue;
    const scopes = file.scopes.map((scope) => {
      const target = inputs[scope.id];
      if (!target) return scope;
      const types = frameworkDelegateInputs(target.delegate, file, scope.id, files, config);
      if (!types || types.length !== target.parameters.length) return scope;
      const typeBindings = new Map(scope.typeBindings);
      for (const [i, name] of target.parameters.entries()) {
        if (!typeBindings.has(name))
          typeBindings.set(name, {
            rawName: types[i],
            source: 'assignment-inferred',
            declaredAtScope: scope.id,
          });
      }
      return { ...scope, typeBindings };
    });
    files[index] = { ...file, scopes };
  }
}
