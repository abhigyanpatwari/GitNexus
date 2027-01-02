import assert from 'node:assert/strict';
import test from 'node:test';
import { parseRustLlvmIr } from './rustc-report.mjs';

test('parseRustLlvmIr resolves calls across lexical blocks, invokes, and filters std/intrinsics', () => {
  const ll = `
define hidden void @_RNvCs1_4main4main() unnamed_addr #0 !dbg !10 {
bb0:
  call void @llvm.dbg.value(), !dbg !11
  call void @_RNvNtCs1_4main3std7println() #1, !dbg !12
  invoke void @_RNvNtCs1_4main6helper5greet() to label %bb1 unwind label %bb2, !dbg !13
bb1:
  ret void
bb2:
  ret void
}

define internal void @_RNvNtCs1_4main6helper5greet() unnamed_addr #0 !dbg !20 {
bb0:
  ret void
}

!1 = !DIFile(filename: "src/main.rs", directory: "/repo")
!2 = !DIFile(filename: "src/helper.rs", directory: "/repo")
!3 = !DIFile(filename: "library/std/src/io.rs", directory: "/rustc/abc")
!10 = distinct !DISubprogram(name: "main", linkageName: "_RNvCs1_4main4main", file: !1, line: 4)
!14 = distinct !DILexicalBlock(scope: !10, file: !1, line: 5, column: 5)
!11 = !DILocation(line: 5, column: 5, scope: !14)
!12 = !DILocation(line: 6, column: 5, scope: !14)
!13 = !DILocation(line: 7, column: 5, scope: !14)
!20 = distinct !DISubprogram(name: "greet", linkageName: "_RNvNtCs1_4main6helper5greet", file: !2, line: 2)
!30 = distinct !DISubprogram(name: "println", linkageName: "_RNvNtCs1_4main3std7println", file: !3, line: 10)
`;

  const report = parseRustLlvmIr(ll, '/repo');
  assert.equal(report.producer, 'rustc');
  assert.deepEqual(report.edges, [{ from: 'src/main.rs#4', to: 'src/helper.rs#2' }]);
  const multiline = ll.replace(' to label', '\r\n          to label');
  assert.deepEqual(parseRustLlvmIr(multiline, '/repo').edges, report.edges);
  assert.deepEqual(report.declarations, [
    { file: 'src/helper.rs', line: 2, name: 'greet' },
    { file: 'src/main.rs', line: 4, name: 'main' },
  ]);
});

test('parseRustLlvmIr walks inlinedAt to the fixture call site', () => {
  const ll = `
define hidden void @_RNvCs1_4main3run() unnamed_addr #0 !dbg !10 {
bb0:
  call void @_RNvCs1_4main4leaf() #1, !dbg !21
  ret void
}

define internal void @_RNvCs1_4main4leaf() unnamed_addr #0 !dbg !30 {
  ret void
}

!1 = !DIFile(filename: "src/lib.rs", directory: "/repo")
!2 = !DIFile(filename: "library/core/src/ops.rs", directory: "/rustc/abc")
!10 = distinct !DISubprogram(name: "run", linkageName: "_RNvCs1_4main3run", file: !1, line: 10)
!20 = distinct !DISubprogram(name: "wrapper", linkageName: "_RNvCs1_4core7wrapper", file: !2, line: 5)
!21 = !DILocation(line: 6, column: 9, scope: !20, inlinedAt: !22)
!22 = !DILocation(line: 11, column: 5, scope: !10)
!30 = distinct !DISubprogram(name: "leaf", linkageName: "_RNvCs1_4main4leaf", file: !1, line: 2)
`;

  const report = parseRustLlvmIr(ll, '/repo');
  assert.deepEqual(report.edges, [{ from: 'src/lib.rs#10', to: 'src/lib.rs#2' }]);
});

test('parseRustLlvmIr decodes LLVM hex-escaped UTF-8 paths without mojibake', () => {
  const ll = `
define hidden void @_RNvCs1_4main3run() unnamed_addr #0 !dbg !10 {
bb0:
  call void @_RNvCs1_4main4leaf() #1, !dbg !11
  ret void
}

define internal void @_RNvCs1_4main4leaf() unnamed_addr #0 !dbg !20 {
  ret void
}

!1 = !DIFile(filename: "src/caf\\C3\\A9.rs", directory: "/repo")
!10 = distinct !DISubprogram(name: "run", linkageName: "_RNvCs1_4main3run", file: !1, line: 5)
!11 = !DILocation(line: 6, column: 5, scope: !10)
!20 = distinct !DISubprogram(name: "leaf", linkageName: "_RNvCs1_4main4leaf", file: !1, line: 1)
`;

  const report = parseRustLlvmIr(ll, '/repo');
  assert.deepEqual(report.edges, [{ from: 'src/café.rs#5', to: 'src/café.rs#1' }]);
  assert.deepEqual(report.declarations, [
    { file: 'src/café.rs', line: 1, name: 'leaf' },
    { file: 'src/café.rs', line: 5, name: 'run' },
  ]);
});

test('uses definition symbols without linkage names and attributes inline calls by their debug scope', () => {
  const report = parseRustLlvmIr(
    `
define void @wrapper() !dbg !10 {
  call void @target(), !dbg !14
  call void @target(), !dbg !14
}
define void @target() !dbg !11 {
  ret void
}
!1 = !DIFile(filename: "src/lib.rs", directory: "/repo")
!2 = !DIFile(filename: "lib.rs", directory: "/external")
!10 = !DISubprogram(name: "wrapper", file: !1, line: 1)
!11 = !DISubprogram(name: "target", file: !1, line: 5)
!12 = !DISubprogram(name: "caller", linkageName: "caller", file: !1, line: 9)
!13 = !DISubprogram(name: "external", file: !2, line: 4)
!14 = !DILocation(line: 5, column: 7, scope: !13, inlinedAt: !15)
!15 = !DILocation(line: 10, column: 5, scope: !16)
!16 = !DILexicalBlockFile(scope: !12, file: !1)
`,
    '/repo',
  );
  assert.deepEqual(report.edges, [{ from: 'src/lib.rs#9', to: 'src/lib.rs#5' }]);
  assert.deepEqual(
    report.declarations.map((decl) => decl.name),
    ['wrapper', 'target', 'caller'],
  );
});
