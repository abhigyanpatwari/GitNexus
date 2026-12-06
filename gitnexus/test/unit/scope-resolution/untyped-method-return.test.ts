import { describe, it, expect } from 'vitest';
import { pythonScopeResolver } from '../../../src/core/ingestion/languages/python/scope-resolver.js';
import { typescriptScopeResolver } from '../../../src/core/ingestion/languages/typescript/scope-resolver.js';
import { javascriptScopeResolver } from '../../../src/core/ingestion/languages/javascript/scope-resolver.js';
import { rubyScopeResolver } from '../../../src/core/ingestion/languages/ruby/scope-resolver.js';
import { phpScopeResolver } from '../../../src/core/ingestion/languages/php/scope-resolver.js';
import { dartScopeResolver } from '../../../src/core/ingestion/languages/dart/scope-resolver.js';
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
    const src = `class C:
    def ret_self(self):
        return self
    def ret_alias(self):
        same = self
        return same
    def ret_fresh(self):
        return C()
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
    def ret_fallthrough(self, flag):
        if flag:
            return self
`;
    const kinds = untypedKindsByMethod(pythonScopeResolver, src, 'app.py');
    expect(kinds).toMatchObject({
      'C.ret_self': 'self',
      'C.ret_alias': 'self',
      'C.ret_fresh': 'self',
      'C.ret_custom': 'self',
      'C.ret_branch': 'self',
      'C.ret_super': 'super',
    });
    expect(kinds['C.ret_rebind']).toBeUndefined();
    expect(kinds['C.ret_nested_rebind']).toBeUndefined();
    expect(kinds['C.ret_static']).toBeUndefined();
    expect(kinds['C.ret_cls']).toBeUndefined();
    expect(kinds['C.ret_async']).toBeUndefined();
    expect(kinds['C.ret_other']).toBeUndefined();
    expect(kinds['C.ret_fallthrough']).toBeUndefined();
  });

  it('classifies TypeScript and JavaScript untyped methods accurately', () => {
    const tsSrc = `class C extends Q {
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
      'C.retFresh': 'self',
      'C.retBranch': 'self',
      'C.retSuper': 'super',
    });
    expect(tsKinds['C.retAsync']).toBeUndefined();
    expect(tsKinds['C.retOther']).toBeUndefined();

    const jsSrc = `class C extends Q {
  retThis() { return this; }
  retSuper() { return super.retSuper(); }
  async retAsync() { return this; }
}`;
    const jsKinds = untypedKindsByMethod(javascriptScopeResolver, jsSrc, 'app.js');
    expect(jsKinds).toMatchObject({ 'C.retThis': 'self', 'C.retSuper': 'super' });
    expect(jsKinds['C.retAsync']).toBeUndefined();
  });

  it('classifies Ruby, PHP, and Dart untyped methods accurately', () => {
    const rbSrc = `class C < Q
  def ret_self; self; end
  def ret_alias; same = self; same; end
  def ret_fresh; C.new; end
  def ret_super; super; end
  def ret_block; [1].each { return Other.new }; self; end
end`;
    const rbKinds = untypedKindsByMethod(rubyScopeResolver, rbSrc, 'app.rb');
    expect(rbKinds).toMatchObject({
      'C.ret_self': 'self',
      'C.ret_alias': 'self',
      'C.ret_fresh': 'self',
      'C.ret_super': 'super',
    });
    expect(rbKinds['C.ret_block']).toBeUndefined();

    const phpSrc = `<?php
class C extends Q {
  public function retThis() { return $this; }
  public function retFresh() { return new self(); }
  public function retBranch($flag) { if ($flag) { return $this; } else { return $this; } }
  public function retClosure() { $fn = function () { return new Other(); }; return $this; }
  public function retSuper() { return parent::RETSUPER(); }
  public function retOther() { return new Other(); }
}`;
    const phpKinds = untypedKindsByMethod(phpScopeResolver, phpSrc, 'app.php');
    expect(phpKinds).toMatchObject({
      'C.retThis': 'self',
      'C.retFresh': 'self',
      'C.retBranch': 'self',
      'C.retClosure': 'self',
      'C.retSuper': 'super',
    });
    expect(phpKinds['C.retOther']).toBeUndefined();

    const dartSrc = `class C extends Q {
  retThis() => this;
  retFresh() => C();
  retBranch(bool flag) { if (flag) { return this; } else { return this; } }
  retSuperArrow() => super.retSuperArrow();
  retSuperBlock() { return super.retSuperBlock(); }
  retSuperChain() => super.retSuperChain().other();
}`;
    const dartKinds = untypedKindsByMethod(dartScopeResolver, dartSrc, 'app.dart');
    expect(dartKinds).toMatchObject({
      'C.retThis': 'self',
      'C.retFresh': 'self',
      'C.retBranch': 'self',
      'C.retSuperArrow': 'super',
      'C.retSuperBlock': 'super',
    });
    expect(dartKinds['C.retSuperChain']).toBeUndefined();
  });
});
