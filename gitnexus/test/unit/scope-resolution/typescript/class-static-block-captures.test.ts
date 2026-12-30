/**
 * Capture-layer checks for ES2022 `class_static_block` (`static { ... }`) in TS and JS.
 * Refs #1646.
 */

import { describe, expect, it } from 'vitest';
import { emitTsScopeCaptures } from '../../../../src/core/ingestion/languages/typescript/captures.js';
import { emitJsScopeCaptures } from '../../../../src/core/ingestion/languages/javascript/captures.js';

type Emitter = typeof emitTsScopeCaptures;

function claimNames(match: Record<string, { text: string }> | undefined): string[] {
  const raw = match?.['@scope.name-claims']?.text;
  if (!raw) return [];
  const parsed = JSON.parse(raw) as Array<{ name: string; purpose?: string }>;
  return parsed.filter((c) => c.purpose !== 'type').map((c) => c.name);
}

describe.each<[string, string, Emitter]>([
  ['TypeScript', 'sample.ts', emitTsScopeCaptures],
  ['JavaScript', 'sample.js', emitJsScopeCaptures],
])('%s class_static_block captures', (_label, filePath, emit) => {
  it('tags an empty or `var`-only static block as @scope.function + @receiver-owner.this with no @scope.block', () => {
    const src = `
      class Svc { run() {} }
      class Empty {
        static {}
      }
      class Box {
        static {
          var s = new Svc();
          this.setup();
        }
      }
    `;
    const matches = emit(src, filePath);
    const fnScopes = matches.filter((m) => m['@scope.function'] !== undefined);
    const blockScopes = matches.filter((m) => m['@scope.block'] !== undefined);

    expect(blockScopes).toEqual([]);
    expect(fnScopes).toHaveLength(3); // Svc.run + Empty's static {} + Box's static {}

    const staticScopes = fnScopes.filter((m) => m['@scope.function'].text.startsWith('static'));
    expect(staticScopes).toHaveLength(2);
    for (const staticScope of staticScopes) {
      expect(staticScope['@receiver-owner.this']).toBeDefined();
      const policy = JSON.parse(staticScope['@scope.lookup-policy']?.text ?? '{}') as Record<
        string,
        unknown
      >;
      expect(policy).toEqual({
        nameClaimsComplete: true,
        allowImplicitReceiver: false,
        ownsClassStaticReceiver: true,
      });
      expect(policy).not.toHaveProperty('deferParentActivation');
    }
    expect(claimNames(staticScopes[0])).toEqual([]);
    expect(claimNames(staticScopes[1])).toEqual(['s']);

    const moduleScope = matches.find((m) => m['@scope.module'] !== undefined);
    expect(claimNames(moduleScope)).toEqual(['Svc', 'Empty', 'Box']);
  });

  it('drops the redundant inner statement_block @scope.block even when const/let is present', () => {
    const src = `
      class Service { run() {} }
      class A {
        static {
          var v = new Service();
          const c = new Service();
          c.run();
          this.setup();
        }
      }
    `;
    const matches = emit(src, filePath);
    const staticScopes = matches.filter(
      (m) => m['@scope.function'] !== undefined && m['@scope.function'].text.startsWith('static'),
    );
    const blockScopes = matches.filter((m) => m['@scope.block'] !== undefined);

    expect(staticScopes).toHaveLength(1);
    expect(staticScopes[0]?.['@receiver-owner.this']).toBeDefined();
    expect(blockScopes).toEqual([]);
    expect(claimNames(staticScopes[0])).toEqual(['v', 'c']);
  });

  it('keeps `var` inside a nested `if` scoped to the enclosing static block, not sibling static blocks or module', () => {
    const src = `
      class Multi {
        static {
          var firstOnly = 1;
          if (true) {
            var innerVar = 2;
            const blockConst = 3;
          }
        }
        static {
          var secondOnly = 4;
        }
      }
    `;
    const matches = emit(src, filePath);
    const staticScopes = matches.filter(
      (m) => m['@scope.function'] !== undefined && m['@scope.function'].text.startsWith('static'),
    );
    const blockScopes = matches.filter((m) => m['@scope.block'] !== undefined);
    const moduleScope = matches.find((m) => m['@scope.module'] !== undefined);

    expect(staticScopes).toHaveLength(2);
    expect(claimNames(staticScopes[0])).toEqual(['firstOnly', 'innerVar']);
    expect(claimNames(staticScopes[1])).toEqual(['secondOnly']);
    expect(blockScopes).toHaveLength(1);
    expect(claimNames(blockScopes[0])).toEqual(['blockConst']);
    expect(claimNames(moduleScope)).toEqual(['Multi']);
  });
});
