import { describe, expect, it } from 'vitest';
import { emitRustScopeCaptures } from '../../../../src/core/ingestion/languages/rust/captures.js';
import { interpretRustImport } from '../../../../src/core/ingestion/languages/rust/interpret.js';

describe('visibility and conditional imports at capture', () => {
  it('ignores nested block comments and line comments between visibility tokens', () => {
    const source = `mod source { pub fn from_source() {} } mod other { pub fn from_other() {} }
    mod inside {
      pub(/* nested /* comment */ */ super) use crate::source::*;
      pub(in crate /* root */ :: // module
        inside) use crate::other::*;
    }`;
    const imports = emitRustScopeCaptures(source, 'src/lib.rs').map(interpretRustImport);
    expect(
      imports.filter((entry) => entry !== null).map((entry) => entry.restrictedVisibility),
    ).toEqual(['self', 'crate::inside']);
  });

  it('drops only imports excluded by configuration-independent predicates', () => {
    const source = `mod active {} mod allowed {} mod unknown {}
      #[cfg(any())] use crate::ghost::*;
      #[cfg(all())] use crate::active::*;
      #[cfg(not(any()))] use crate::allowed::*;
      #[cfg(feature = "dynamic")] use crate::unknown::*;
      #[cfg(all(any(), feature = "optional"))] use crate::never::*;`;
    const imports = emitRustScopeCaptures(source, 'src/lib.rs').map(interpretRustImport);
    expect(imports.flatMap((entry) => (entry ? [entry.targetRaw] : []))).toEqual([
      'crate::active',
      'crate::allowed',
      'crate::unknown',
    ]);
  });
});
