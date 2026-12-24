import { describe, expect, it } from 'vitest';
import { findDanglingEdges, getRelationships, useFixture } from './resolvers/helpers.js';

const directoryForm = useFixture('rust-dir-build', {
  'Cargo.toml': '[package]\nname="dir-build"\nversion="0.1.0"\nedition="2021"\n',
  'src/lib.rs': `mod build;
pub fn probe() {
    build::entry();
}
`,
  'src/build/mod.rs': `mod part;
pub fn entry() {
    part::read();
}
`,
  'src/build/part.rs': `pub fn read() {}
`,
});

const fileForm = useFixture('rust-file-build', {
  'Cargo.toml': '[package]\nname="file-build"\nversion="0.1.0"\nedition="2021"\n',
  'src/lib.rs': `mod build;
pub fn probe() {
    build::entry();
}
`,
  'src/build.rs': `mod part;
pub fn entry() {
    part::read();
}
`,
  'src/build/part.rs': `pub fn read() {}
`,
});

const pathForm = useFixture('rust-dir-build-path', {
  'Cargo.toml': '[package]\nname="dir-build-path"\nversion="0.1.0"\nedition="2021"\n',
  'src/lib.rs': `#[path = "build/mod.rs"]
mod build;
pub fn probe() {
    build::entry();
}
`,
  'src/build/mod.rs': `mod part;
pub fn entry() {
    part::read();
}
`,
  'src/build/part.rs': `pub fn read() {}
`,
});

const bothForms = useFixture('rust-both-build', {
  'Cargo.toml': '[package]\nname="both-build"\nversion="0.1.0"\nedition="2021"\n',
  'src/lib.rs': `mod build;
pub fn probe() {
    build::entry();
}
`,
  'src/build.rs': `mod part;
pub fn entry() {
    part::read();
}
`,
  'src/build/mod.rs': `mod part;
pub fn entry() {
    part::read();
}
`,
  'src/build/part.rs': `pub fn read() {}
`,
});

function callTargets(
  result: ReturnType<typeof directoryForm>,
  caller: string,
  callee: string,
): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.target === callee)
    .map((edge) => `${edge.sourceFilePath} -> ${edge.targetFilePath}`)
    .sort();
}

describe('Rust directory-form build module', () => {
  it('records calls through src/build/mod.rs and its declared child', () => {
    const result = directoryForm();
    expect(findDanglingEdges(result)).toEqual([]);
    expect(callTargets(result, 'probe', 'entry')).toEqual(['src/lib.rs -> src/build/mod.rs']);
    expect(callTargets(result, 'entry', 'read')).toEqual(['src/build/mod.rs -> src/build/part.rs']);
  });

  it('still records the same calls for the file-form owner', () => {
    const result = fileForm();
    expect(findDanglingEdges(result)).toEqual([]);
    expect(callTargets(result, 'probe', 'entry')).toEqual(['src/lib.rs -> src/build.rs']);
    expect(callTargets(result, 'entry', 'read')).toEqual(['src/build.rs -> src/build/part.rs']);
  });

  it('records calls when the directory-form owner is declared with a path attribute', () => {
    const result = pathForm();
    expect(findDanglingEdges(result)).toEqual([]);
    expect(callTargets(result, 'probe', 'entry')).toEqual(['src/lib.rs -> src/build/mod.rs']);
    expect(callTargets(result, 'entry', 'read')).toEqual(['src/build/mod.rs -> src/build/part.rs']);
  });

  it('records neither call when both owner spellings exist', () => {
    const result = bothForms();
    expect(callTargets(result, 'probe', 'entry')).toEqual([]);
    expect(callTargets(result, 'entry', 'read')).toEqual([]);
  });
});
