import { CLASS_KINDS, type ParameterTypeClass, type ParsedFile } from 'gitnexus-shared';
import { canonicalName } from './identifiers.js';

const RUNTIME_TYPES = new Map([
  ['nint', 'System.IntPtr'],
  ['nuint', 'System.UIntPtr'],
]);

export function isNativeInteger(type: string): boolean {
  return RUNTIME_TYPES.has(type);
}

export function hasBuiltinParameterIdentity(type: string, shape?: ParameterTypeClass): boolean {
  const native = RUNTIME_TYPES.get(type);
  return native === undefined || shape?.base === native;
}

function nativeParameter(type: string): string | undefined {
  return /^(nuint|nint)(?:\?|\[\])*$/u.exec(type)?.[1];
}

function collectNativeShadows(file: ParsedFile, shadowed: Set<string>): void {
  const record = (spelling: string) => {
    const name = canonicalName(spelling);
    if (isNativeInteger(name)) shadowed.add(name);
  };
  for (const directive of file.parsedImports) {
    if (directive.kind === 'alias') record(directive.localName);
  }
  for (const def of file.localDefs) {
    if (def.qualifiedName && CLASS_KINDS.includes(def.type))
      record(def.qualifiedName.split('.').at(-1)!);
    for (const t of def.typeParameters ?? []) record(t.name);
  }
}

/** Unlike reserved numeric keywords, the native integer aliases can also
 * name a workspace type, a type parameter, or a using alias. */
export function markNativeIntegerParameters(files: readonly ParsedFile[]): void {
  const candidates = files.flatMap((file) =>
    file.localDefs.filter((d) =>
      (d.declaredParameterTypes ?? d.parameterTypes)?.some(nativeParameter),
    ),
  );
  if (!candidates.length) return;
  const shadowed = new Set<string>();
  for (const file of files) collectNativeShadows(file, shadowed);
  for (const def of candidates) {
    const params = def.declaredParameterTypes ?? def.parameterTypes!;
    def.parameterTypeClasses = params.map((type, i) => {
      const name = nativeParameter(type);
      const shape = def.parameterTypeClasses?.[i] ?? {
        base: type,
        cv: 'unknown',
        indirection: 'unknown',
        pointerDepth: 0,
      };
      if (!name) return shape;
      return { ...shape, base: shadowed.has(name) ? type : RUNTIME_TYPES.get(name)! };
    });
  }
}
