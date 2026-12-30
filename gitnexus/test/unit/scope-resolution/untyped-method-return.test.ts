import { describe, it, expect } from 'vitest';
import { pythonScopeResolver } from '../../../src/core/ingestion/languages/python/scope-resolver.js';
import {
  applyPythonSubtypeDispatchSideChannel,
  collectPythonSubtypeDispatchSideChannel,
  registerPythonImplicitMethodResults,
} from '../../../src/core/ingestion/languages/python/subtype-dispatch.js';
import { getInferredMethodResults } from '../../../src/core/ingestion/scope-resolution/passes/inferred-method-results.js';
import { typescriptScopeResolver } from '../../../src/core/ingestion/languages/typescript/scope-resolver.js';
import { javascriptScopeResolver } from '../../../src/core/ingestion/languages/javascript/scope-resolver.js';
import { rubyScopeResolver } from '../../../src/core/ingestion/languages/ruby/scope-resolver.js';
import { phpScopeResolver } from '../../../src/core/ingestion/languages/php/scope-resolver.js';
import { dartScopeResolver } from '../../../src/core/ingestion/languages/dart/scope-resolver.js';
import { extract } from '../../../src/core/ingestion/scope-extractor.js';
import { buildScopeModel } from '../../helpers/scope-model.js';

function untypedKindsByMethod(
  resolver: Parameters<typeof buildScopeModel>[0],
  src: string,
  filePath: string,
): Record<string, string | undefined> {
  const { parsed } = buildScopeModel(resolver, src, filePath);
  const out: Record<string, string | undefined> = {};
  for (const def of parsed.localDefs) {
    if ((def.type === 'Method' || def.type === 'Constructor') && def.qualifiedName) {
      out[def.qualifiedName] = def.untypedReturnKind;
    }
  }
  return out;
}

describe('untyped-return-kind capture classification (#4488)', () => {
  it('classifies Python untyped methods accurately', () => {
    const src = `class Other: pass
class Parent:
    def ret_super(self): return self
    def ret_forwarded(self): return self
class C(Parent):
    def ret_self(self):
        return self
    def ret_alias(self):
        same = self
        return same
    def ret_fresh(self):
        return C()
    def ret_grouped(self):
        same = (self)
        value = same
        return (value)
    def ret_shadow(self, C=Other):
        return C()
    def ret_rebound_alias(self):
        self = Other()
        same = self
        return same
    def ret_mutated_alias(self):
        same = self
        same = Other()
        return same
    def ret_custom(receiver):
        return receiver
    def ret_branch(self, flag):
        if flag:
            return self
        elif not flag:
            return self
        else:
            return self
    def ret_super(self):
        return super().ret_super()
    def ret_rebind(self):
        self = Other()
        return self
    def ret_nested_rebind(self, flag):
        if flag:
            self = Other()
        return self
    @staticmethod
    def ret_static(self):
        return self
    @classmethod
    def ret_cls(cls):
        return cls
    async def ret_async(self):
        return self
    def ret_other(self):
        return Other()
    def ret_forwarded(self):
        return super().ret_forwarded(12)
    def ret_fallthrough(self, flag):
        if flag:
            return self
class Allocator:
    def __new__(cls): return Other()
    def ret_fresh(self): return Allocator()
class Factory(Allocator):
    def ret_fresh(self): return Factory()
`;
    const { parsed, scopes } = buildScopeModel(pythonScopeResolver, src, 'app.py');
    const snapshot = collectPythonSubtypeDispatchSideChannel('app.py');
    expect(snapshot).toBeDefined();
    applyPythonSubtypeDispatchSideChannel({
      ...parsed,
      captureSideChannel: structuredClone(snapshot),
    });
    registerPythonImplicitMethodResults([parsed], scopes);
    const proofs = getInferredMethodResults(scopes);
    const kinds = Object.fromEntries(
      parsed.localDefs.map((def) => [def.qualifiedName, proofs?.get(def.nodeId)?.origin]),
    );
    expect(kinds).toMatchObject({
      'C.ret_self': 'receiver',
      'C.ret_alias': 'receiver',
      'C.ret_fresh': 'declaring-type',
      'C.ret_custom': 'receiver',
      'C.ret_grouped': 'receiver',
      'C.ret_branch': 'receiver',
      'C.ret_super': 'super',
    });
    for (const name of [
      'C.ret_shadow',
      'C.ret_forwarded',
      'C.ret_rebound_alias',
      'C.ret_mutated_alias',
      'Allocator.ret_fresh',
      'Factory.ret_fresh',
    ]) {
      expect(kinds[name], name).toBeUndefined();
    }
    expect(kinds['C.ret_rebind']).toBeUndefined();
    expect(kinds['C.ret_nested_rebind']).toBeUndefined();
    expect(kinds['C.ret_static']).toBeUndefined();
    expect(kinds['C.ret_cls']).toBeUndefined();
    expect(kinds['C.ret_async']).toBeUndefined();
    expect(kinds['C.ret_other']).toBeUndefined();
    expect(kinds['C.ret_fallthrough']).toBeUndefined();
  });

  it.each([
    ['app.ts', typescriptScopeResolver],
    ['app.js', javascriptScopeResolver],
  ] as const)(
    'distinguishes class references from bindings at the construction site in %s',
    (file, resolver) => {
      const kinds = untypedKindsByMethod(
        resolver,
        `class C {
      logged() { console.log(C); return new C(); }
      parameter(C) { return new C(); }
      defaultValue(value = C) { return new C(); }
      destructured({ C }) { return new C(); }
      withDefault({ C = Other }) { return new C(); }
      renamed({ C: other }) { return new C(); }
      nested() { function log(C) { console.log(C); } return new C(); }
      local() { const C = Other; return new C(); }
      escaped() { function \\u0043() {} return new C(); }
      overwritten() { C = Other; return new C(); }
      sibling() { { const C = Other; log(C); } return new C(); }
      hoisted() { if (flag) { var C = Other; } return new C(); }
      branches(flag) { if (flag) { const C = Other; return new C(); } else return new C(); }
    }`,
        file,
      );
      expect(kinds).toMatchObject({
        'C.logged': 'declaring-type',
        'C.parameter': 'unknown',
        'C.defaultValue': 'declaring-type',
        'C.destructured': 'unknown',
        'C.withDefault': 'unknown',
        'C.renamed': 'declaring-type',
        'C.nested': 'declaring-type',
        'C.local': 'unknown',
        'C.escaped': 'unknown',
        'C.overwritten': 'unknown',
        'C.sibling': 'declaring-type',
        'C.hoisted': 'unknown',
        'C.branches': 'unknown',
      });
    },
  );

  it.each([
    ['app.ts', typescriptScopeResolver],
    ['app.js', javascriptScopeResolver],
  ] as const)('tracks function-scoped writes to aliases in %s', (file, resolver) => {
    const kinds = untypedKindsByMethod(
      resolver,
      `class C {
        conditional() { var same = this; if (flag) { var same = other; } return same; }
        assigned() { var same = this; if (flag) { var same; same = other; } return same; }
        loop() { var same = this; for (var same = other; flag;) log(same); return same; }
        nested() { var same = this; function change() { var same = other; } return same; }
        block() { var same = this; { let same = other; log(same); } return same; }
      }`,
      file,
    );
    expect(kinds).toMatchObject({
      'C.conditional': 'unknown',
      'C.assigned': 'unknown',
      'C.loop': 'unknown',
      'C.nested': 'self',
      'C.block': 'self',
    });
  });

  it('keeps read-only aliases and rejects writes and shadowed returns', () => {
    const kinds = untypedKindsByMethod(
      typescriptScopeResolver,
      `class C {
      logged() { const same = this; log(same); return same; }
      used() { let same = this; same.run(); return same; }
      fresh() { const same = new C(); inspect(same); return same; }
      branch() { const same = this; if (flag) { const same = other; return same; } return same; }
      redeclared() { var same = this; log(same); var same = other; return same; }
      reassigned() { let same = this; log(same); same = other; return same; }
      updated() { let same = this; same++; return same; }
      escapedWrite() { let same = this; s\\u0061me = other; return same; }
      reader() { const same = this; function read() { return same; } return same; }
      callback() { const same = this; inspect(() => same); return same; }
      arrow() { const same = this; const f = () => same; return same; }
      shadow() { const same = this; function reset(same) { same = other; } return same; }
      loopLocal() { const same = this; function visit() { for (const same of items) log(same); } return same; }
      loopWrite() { let same = this; function visit() { for (same of items) log(same); } visit(); return same; }
      written() { let same = this; function reset() { same = other; } reset(); return same; }
      assigned() { let same = this; const reset = () => { same = other; }; reset(); return same; }
      pattern() { let same = this; function update() { ({ value: same } = other); } update(); return same; }
    }`,
      'closures.ts',
    );
    expect(kinds).toMatchObject({
      'C.logged': 'self',
      'C.used': 'self',
      'C.fresh': 'declaring-type',
      'C.branch': 'unknown',
      'C.redeclared': 'unknown',
      'C.reassigned': 'unknown',
      'C.updated': 'unknown',
      'C.escapedWrite': 'unknown',
      'C.reader': 'self',
      'C.callback': 'self',
      'C.arrow': 'self',
      'C.shadow': 'self',
      'C.loopLocal': 'self',
      'C.loopWrite': 'unknown',
      'C.written': 'unknown',
      'C.assigned': 'unknown',
      'C.pattern': 'unknown',
    });
  });

  it('classifies TypeScript and JavaScript untyped methods accurately', () => {
    const tsSrc = `class Q { retSuper() { return this; } }
class Other {}
class C extends Q {
  retThis() { return this; }
  retAlias() { const same = this; return same; }
  retFresh() { return new C(); }
  retBranch(flag: boolean) { if (flag) { return this; } else { return this; } }
  retSuper() { return super.retSuper(); }
  async retAsync() { return this; }
  retOther() { return new Other(); }
}`;
    const tsKinds = untypedKindsByMethod(typescriptScopeResolver, tsSrc, 'app.ts');
    expect(tsKinds).toMatchObject({
      'C.retThis': 'self',
      'C.retAlias': 'self',
      'C.retFresh': 'declaring-type',
      'C.retBranch': 'self',
      'C.retSuper': 'super',
    });
    expect(tsKinds['C.retAsync']).toBe('unknown');
    expect(tsKinds['C.retOther']).toBe('unknown');

    const jsSrc = `class Q { retSuper() { return this; } }
class C extends Q {
  retThis() { return this; }
  retSuper() { return super.retSuper(); }
  async retAsync() { return this; }
}`;
    const jsKinds = untypedKindsByMethod(javascriptScopeResolver, jsSrc, 'app.js');
    expect(jsKinds).toMatchObject({ 'C.retThis': 'self', 'C.retSuper': 'super' });
    expect(jsKinds['C.retAsync']).toBe('unknown');
  });

  it('requires an unconditional, consistent result from an ordinary method', () => {
    const source = `class Base {
  step() { return this; }
}
class C extends Base {
  step() { return super["step"](); }
  fresh() { return new C(); }
  shadowed(C) { return new C(); }
  mixed(flag) { if (flag) return this; return new C(); }
  fallthrough(flag) { if (flag) return this; }
  bare() { return; }
  *iterator() { return this; }
  static make() { return this; }
  branches(a, b) { if (a) return (this); else if (b) return this; else return this; }
  alias() { const same = this; const another = same; return another; }
  replaced() { let same = this; same = new Base(); return same; }
  separate() { function inner() { return new Base(); } return this; }
  wrongParent() { return super.step(); }
}`;
    const kinds = untypedKindsByMethod(javascriptScopeResolver, source, 'exits.js');
    expect(kinds).toMatchObject({
      'C.step': 'super',
      'C.fresh': 'declaring-type',
      'C.shadowed': 'unknown',
      'C.mixed': 'unknown',
      'C.fallthrough': 'unknown',
      'C.bare': 'unknown',
      'C.iterator': 'unknown',
      'C.make': 'unknown',
      'C.branches': 'self',
      'C.alias': 'self',
      'C.replaced': 'unknown',
      'C.separate': 'self',
      'C.wrongParent': 'unknown',
    });
  });

  it('carries native method contracts and inferred returns through serialized declaration captures', () => {
    const source = `<?php
class Factory {
    private function prototype(): self { return $this; }
    public function copy() { return new self(); }
}`;
    const provider = phpScopeResolver.languageProvider;
    const matches = provider.emitScopeCaptures?.(source, 'wire.php');
    if (!matches) throw new Error('Missing capture emitter');
    const { localDefs } = extract(JSON.parse(JSON.stringify(matches)), 'wire.php', provider);
    expect(localDefs.find((def) => def.qualifiedName?.endsWith('prototype'))).toMatchObject({
      returnType: 'self',
      restrictedVisibility: 'private',
    });
    expect(localDefs.find((def) => def.qualifiedName?.endsWith('copy'))?.untypedReturnKind).toBe(
      'declaring-type',
    );
  });

  it('records a qualified Ruby type only when the class header has a constant path', () => {
    const source = `module Api
  module V2; end
end
module HeaderSpace; end
class Api::V2::Product; end
class ::Api::V2::Absolute; end
class (owner = Object)::Simple; end
class (owner = Object)::HeaderSpace::Deep; end`;
    const matches = rubyScopeResolver.languageProvider.emitScopeCaptures?.(source, 'headers.rb');
    const names = matches
      ?.filter((match) => match['@declaration.class'])
      .map((match) => match['@declaration.class'].declaration?.qualifiedName);
    expect(names).toEqual(['Api.V2.Product', 'Api.V2.Absolute', undefined, undefined]);
  });

  it('classifies Ruby, PHP, and Dart untyped methods accurately', () => {
    const rbSrc = `class Q
  def ret_super; self; end
end
class Other; end
module Api; end
class Api::Product
  def factory; ::Api::Product.new; end
end
class C < Q
  def ret_self; self; end
  def ret_alias; same = self; same; end
  def ret_fresh; C.new; end
  def ret_super; (super); end
  def ret_block; [1].each { return Other.new }; self; end
end`;
    const rbKinds = untypedKindsByMethod(rubyScopeResolver, rbSrc, 'app.rb');
    expect(rbKinds).toMatchObject({
      'Api.Product.factory': 'declaring-type',
      'C.ret_self': 'self',
      'C.ret_alias': 'self',
      'C.ret_fresh': 'declaring-type',
      'C.ret_super': 'super',
    });
    expect(rbKinds['C.ret_block']).toBe('unknown');

    const phpSrc = `<?php
namespace App;
class Other {}
class Q { public function retSuper() { return $this; } }
class C extends Q {
  public function retThis() { return ($this); }
  public function retFresh() { return new self(); }
  public function retLate() { return new STATIC(); }
  public function retQualified() { return new \\App\\C(); }
  public function retRelative() { return new namespace\\C(); }
  public function retDifferent() { return new \\OtherNamespace\\C(); }
  public function retGenerator() { yield 1; return $this; }
  public function retBranch($flag) { if ($flag) { return $this; } else { return $this; } }
  public function retClosure() { $fn = function () { return new Other(); }; return $this; }
  public function retSuper() { return (parent::RETSUPER()); }
  public function retOther() { return new Other(); }
}`;
    const phpKinds = untypedKindsByMethod(phpScopeResolver, phpSrc, 'app.php');
    expect(phpKinds).toMatchObject({
      'C.retThis': 'self',
      'C.retFresh': 'declaring-type',
      'C.retLate': 'self',
      'C.retQualified': 'declaring-type',
      'C.retRelative': 'declaring-type',
      'C.retDifferent': 'unknown',
      'C.retGenerator': 'unknown',
      'C.retBranch': 'self',
      'C.retClosure': 'self',
      'C.retSuper': 'super',
    });
    expect(phpKinds['C.retOther']).toBe('unknown');

    const dartSrc = `class Q {
  retSuperArrow() => this;
  retSuperBlock() => this;
  retSuperChain() => this;
  other() => this;
}
class C extends Q {
  retThis() => this;
  retFresh() => C();
  retNew() => new C();
  retAsync() async => this;
  retGenerator() sync* { yield this; }
  retLocal() { dynamic inner() { return 1; } inner(); return this; }
  retBranch(bool flag) { if (flag) { return this; } else { return this; } }
  retSuperArrow() => (super.retSuperArrow());
  retSuperBlock() { return super.retSuperBlock(); }
  retSuperChain() => super.retSuperChain().other();
}`;
    const dartKinds = untypedKindsByMethod(dartScopeResolver, dartSrc, 'app.dart');
    expect(dartKinds).toMatchObject({
      'C.retThis': 'self',
      'C.retFresh': 'declaring-type',
      'C.retNew': 'declaring-type',
      'C.retAsync': 'unknown',
      'C.retGenerator': 'unknown',
      'C.retLocal': 'self',
      'C.retBranch': 'self',
      'C.retSuperArrow': 'super',
      'C.retSuperBlock': 'super',
    });
    expect(dartKinds['C.retSuperChain']).toBe('unknown');
  });
});
