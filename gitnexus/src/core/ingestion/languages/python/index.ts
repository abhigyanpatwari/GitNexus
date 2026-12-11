/**
 * Python scope-resolution hooks (RFC #909 Ring 3, RFC §5).
 *
 * Public API barrel. Consumers should import from this file rather than
 * the individual modules — that keeps the per-hook organization an
 * implementation detail we can refactor without touching the provider
 * wiring.
 *
 * Module layout (each file is a single concern):
 *
 *   - `query.ts`                — tree-sitter query string + lazy parser/query singletons
 *   - `ast-utils.ts`            — generic `SyntaxNode` helpers
 *   - `import-decomposer.ts`    — `import a, b` / `from m import x, y` → one match per name
 *   - `receiver-binding.ts`     — synthesize `self`/`cls` type bindings on methods
 *   - `captures.ts`             — `emitPythonScopeCaptures` (top-level orchestrator)
 *   - `cache-stats.ts`          — PROF_SCOPE_RESOLUTION cache hit/miss counters
 *   - `interpret.ts`            — capture-match → `ParsedImport` / `ParsedTypeBinding`
 *   - `merge-bindings.ts`       — Python LEGB precedence
 *   - `arity.ts`                — Python arity check (`*args`, `**kwargs`, defaults)
 *   - `import-target.ts`        — `(ParsedImport, WorkspaceIndex) → file path` adapter
 *   - `simple-hooks.ts`         — small/no-op hooks made explicit
 *
 * ## Known limitations
 *
 * The Python registry-primary path intentionally does NOT resolve the
 * following. Each is a conscious trade-off at migration time; lifting any
 * of them is tracked as a separate follow-up rather than silently
 * "maybe-resolving" and emitting low-confidence edges.
 *
 *   1. **Dynamic attribute access** — `getattr(obj, 'name')` and
 *      `setattr` bind at runtime. We emit no edge; the call site
 *      surfaces as an unresolved reference.
 *   2. **Dynamic imports** — `importlib.import_module(...)` and
 *      `__import__(...)` are not followed. Static `import x` and
 *      `from m import x` are fully resolved.
 *   3. **Metaclass-driven dispatch** — C3 linearization drives MRO
 *      (see `mro-processor.ts`), but method resolution that depends
 *      on `__getattribute__` overrides or metaclass `__call__`
 *      remains unresolved.
 *   4. **Union / Optional type hints** — `arity.ts` validates
 *      parameter count only. `Optional[A]` and `A | None` type the
 *      receiver as `A`. A real union (`Union[A, B]`, `A | B`) never
 *      binds one arm: a member call on it is linked only when every
 *      arm reaches the same declaration of the member (both inherit
 *      it from one base, or one arm declares it and the other inherits
 *      it), and stays unresolved otherwise rather than
 *      branching into one edge per arm. `List[T]` / `Dict[K, V]` strip
 *      the outer generic for receiver typing (see `interpret.ts`),
 *      except around a union: `list[A | B]` is not read as its
 *      elements, so a loop variable over it stays unresolved too.
 *   5. **Decorators that rewrite signatures** — Known descriptor
 *      spellings (`@property`, `@classmethod`, `@staticmethod`) are
 *      recognized by `receiver-binding.ts`. Unknown decorator expressions
 *      leave implicit receiver binding unresolved. Calls through wrappers
 *      are followed only through their declared return type.
 *   6. **`typing.TYPE_CHECKING`-guarded imports** — treated like any
 *      other `import` for reference resolution. We do not distinguish
 *      runtime-visible from type-checker-only imports; this is
 *      intentional (type-only imports are still structurally valid
 *      type references).
 *   7. **`*args` / `**kwargs` type flow-through** — `arity.ts`
 *      accepts any call count when a variadic is present, but no
 *      type information flows through the variadic into the callee
 *      body. Receiver-binding still works for explicit parameters.
 *   8. **`super()` outside a method with a literal class binding** —
 *      resolved for the standard `class Child(Parent): def m(self):
 *      super().m()` pattern. Zero-arg `super()` inside a nested
 *      function, a `functools.wraps`-rewrapped method, or a call
 *      site where the enclosing class can't be statically determined
 *      is left unresolved.
 *
 * The `test/integration/resolvers/python.test.ts` resolver suite is the
 * authoritative signal for which of these matter in practice; it runs in
 * the standard CI test workflow, so a regression blocks the merge.
 */

export { emitPythonScopeCaptures } from './captures.js';
export { getPythonCaptureCacheStats, resetPythonCaptureCacheStats } from './cache-stats.js';
export { interpretPythonImport, interpretPythonTypeBinding } from './interpret.js';
export { pythonMergeBindings } from './merge-bindings.js';
export { pythonArityCompatibility } from './arity.js';
export {
  isPythonImportedModule,
  pythonNamespaceReceiverPaths,
  pythonNamespaceBindingIdentity,
  resolvePythonImportTarget,
  type PythonResolveContext,
} from './import-target.js';
export {
  pythonBindingScopeFor,
  pythonFunctionDefinitionLabel,
  pythonImportOwningScope,
  pythonReceiverBinding,
} from './simple-hooks.js';
