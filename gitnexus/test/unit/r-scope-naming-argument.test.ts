/**
 * R scope query: only the argument that names a class or an import yields
 * `@declaration.name` / `@import.source`. The query captures every candidate
 * argument; `emitRScopeCaptures` drops the rest. Each negative is paired with a
 * positive control, and a scaling group guards the cost against a quadratic
 * regression (an argument-prefix pattern in the query was quadratic in the number
 * of leading comments and named arguments).
 */
import { describe, expect, it } from 'vitest';
import { emitRScopeCaptures } from '../../src/core/ingestion/languages/r/captures.js';
import { MAX_RATIO, SHAPES, measureScaling } from '../helpers/r-argument-scaling.js';

function tagTexts(source: string, tag: string): string[] {
  return emitRScopeCaptures(source, 'fixture.R')
    .map((m) => m[tag]?.text)
    .filter((t): t is string => t !== undefined);
}

const importSources = (source: string) => tagTexts(source, '@import.source');
/**
 * Every class declared by the scope query. Selected by capture kind (the match carries
 * `@declaration.class`), not by spelling, so a lowercase class or a wrongly captured
 * lowercase string is visible.
 */
const classNames = (source: string) =>
  emitRScopeCaptures(source, 'fixture.R')
    .filter((m) => m['@declaration.class'] !== undefined)
    .map((m) => m['@declaration.name']?.text)
    .filter((t): t is string => t !== undefined);

describe('R scope query: imports name only their first argument', () => {
  it('imports the first argument (positive controls)', () => {
    expect(importSources('library(pkg)')).toEqual(['pkg']);
    expect(importSources('require("pkg")')).toEqual(['"pkg"']);
    expect(importSources('source("a.R")')).toEqual(['"a.R"']);
  });

  it('leaves the source unresolved when an abbreviation can consume its position', () => {
    expect(importSources('library(pack = pkg, "Wrong")')).toEqual([]);
    expect(importSources('source("Wrong.R", fi = target)')).toEqual([]);
  });

  it('does not import a later argument', () => {
    expect(importSources('library(pkg, lib.loc = lib)')).toEqual(['pkg']);
    expect(importSources('source("a.R", local = env)')).toEqual(['"a.R"']);
    expect(importSources('require(pkg, quietly = "yes")')).toEqual(['pkg']);
  });

  it('imports the first unnamed argument after named arguments', () => {
    expect(importSources('library(lib.loc = lib, pkg)')).toEqual(['pkg']);
    expect(importSources('source(local = env, "a.R")')).toEqual(['"a.R"']);
  });

  it('imports the argument named by package = / file =', () => {
    expect(importSources('library(package = pkg)')).toEqual(['pkg']);
    expect(importSources('source(file = "a.R")')).toEqual(['"a.R"']);
    expect(importSources('source(file = path)')).toEqual([]);
    expect(importSources('library(package = pkg, "other")')).toEqual(['pkg']);
  });

  it('does not import an unnamed argument once a later argument is spelled package = / file =', () => {
    expect(importSources('library("other", package = pkg)')).toEqual(['pkg']);
    expect(importSources('source("b.R", local = env, file = "a.R")')).toEqual(['"a.R"']);
  });

  it('imports the first argument when a comment precedes it', () => {
    expect(importSources('library(\n  # the package\n  pkg, lib.loc = lib)')).toEqual(['pkg']);
    expect(importSources('source(\n  # c\n  "a.R", local = env)')).toEqual(['"a.R"']);
  });
});

describe('R scope query: library() arguments that change what is attached', () => {
  it('imports nothing when exclude, include.only or character.only is spelled', () => {
    expect(importSources('library(pkg, exclude = f)')).toEqual([]);
    expect(importSources('library(pkg, excl = f)')).toEqual([]);
    expect(importSources('require(pkg, char = TRUE)')).toEqual([]);
    expect(importSources('library(pkg, exclude = c("f", "g"))')).toEqual([]);
    expect(importSources('require(pkg, include.only = "f")')).toEqual([]);
    expect(importSources('library(pkg, character.only = TRUE)')).toEqual([]);
    expect(importSources('library(character.only = TRUE, pkg)')).toEqual([]);
    expect(importSources('library("pkg", `exclude` = f)')).toEqual([]);
  });

  it('still imports with other arguments, and never changes source()', () => {
    expect(importSources('library(pkg, quietly = TRUE)')).toEqual(['pkg']);
    expect(importSources('library(pkg, character.only = FALSE)')).toEqual(['pkg']);
    expect(importSources('library(pkg, char = FALSE)')).toEqual(['pkg']);
    expect(importSources('require(pkg, char = FALSE, excl = "f")')).toEqual([]);
    expect(importSources('library(pkg, character.only = flag)')).toEqual([]);
    expect(importSources('source("a.R", exclude = f)')).toEqual(['"a.R"']);
  });
});

describe('R scope query: setClass declares only its naming argument', () => {
  it('declares the class from the first argument (positive control)', () => {
    expect(classNames('setClass("A", contains = "VIRTUAL")')).toEqual(['A']);
    expect(classNames('setRefClass("R", contains = "Base")')).toEqual(['R']);
  });

  it('declares the class an unambiguous abbreviation of Class names, in either argument order', () => {
    expect(classNames('setClass(Cl = "A", "B")')).toEqual(['A']);
    expect(classNames('setRefClass("B", `Cla` = "A")')).toEqual(['A']);
    expect(classNames('setClass(Cla = "A")')).toEqual(['A']);
  });

  it('declares no class from an ambiguous or foreign abbreviation', () => {
    expect(classNames('setClass(p = "A")')).toEqual([]);
    expect(classNames('setClass(c = "A")')).toEqual([]);
    expect(classNames('setClass(co = "A")')).toEqual([]);
    expect(classNames('setClass(Cla = "A", Cl = "B")')).toEqual([]);
  });

  it('declares a lowercase class name (positive controls)', () => {
    expect(classNames('setClass("a", contains = "VIRTUAL")')).toEqual(['a']);
    expect(classNames('setRefClass("r")')).toEqual(['r']);
    expect(classNames('setClass(Class = "a")')).toEqual(['a']);
  });

  it('does not declare a lowercase class from a non-naming argument', () => {
    expect(classNames('setClass("A", contains = "numeric")')).toEqual(['A']);
    expect(classNames('setRefClass("R", contains = "base")')).toEqual(['R']);
    expect(classNames('setClass("a", contains = "numeric", package = "pkg")')).toEqual(['a']);
    expect(classNames('setClass("A", representation("numeric", x = "character"))')).toEqual(['A']);
  });

  it('declares only Class = when it follows an unnamed argument', () => {
    expect(classNames('setClass(a = "Q", "B", Class = "A")')).toEqual(['A']);
    expect(classNames('setRefClass("B", Class = "A")')).toEqual(['A']);
  });

  it('declares the class when a comment precedes it', () => {
    expect(classNames('setClass(\n  # doc\n  "A", contains = "VIRTUAL")')).toEqual(['A']);
  });

  it('declares the class from Class = after a named contains =', () => {
    expect(classNames('setClass(contains = "Base", Class = "A")')).toEqual(['A']);
    expect(classNames('setClass(representation = representation(x = "numeric"), "A")')).toEqual([
      'A',
    ]);
  });
});

describe('R scope query: methods:: and base:: qualified calls', () => {
  it('declares the class of a qualified setClass or setRefClass like the bare call', () => {
    expect(classNames('methods::setClass("A", contains = "VIRTUAL")')).toEqual(['A']);
    expect(classNames('methods::setRefClass("A")')).toEqual(['A']);
    expect(classNames('methods::setClass(Class = "A", contains = "B")')).toEqual(['A']);
  });

  it('imports the package of a qualified library or require like the bare call', () => {
    expect(importSources('base::library(pkg)')).toEqual(['pkg']);
    expect(importSources('base::require("pkg")')).toEqual(['"pkg"']);
    expect(importSources('base::source("a.R")')).toEqual(['"a.R"']);
    expect(importSources('base::library(pkg, exclude = f)')).toEqual([]);
  });

  it('does not read a qualifier under which R does not find the function', () => {
    expect(classNames('base::setClass("A")')).toEqual([]);
    expect(classNames('base::setRefClass("A")')).toEqual([]);
    expect(importSources('methods::library(pkg)')).toEqual([]);
    expect(importSources('methods::require("pkg")')).toEqual([]);
    expect(importSources('methods::source("a.R")')).toEqual([]);
  });

  it('does not read a call of another package of the same name', () => {
    expect(classNames('mypkg::setClass("A")')).toEqual([]);
    expect(classNames('mypkg::setRefClass("A")')).toEqual([]);
    expect(importSources('mypkg::library(pkg)')).toEqual([]);
    expect(importSources('mypkg::require(pkg)')).toEqual([]);
    expect(classNames('methods:::setClass("A")')).toEqual([]);
  });

  it('keeps the quoted and backticked Class formal', () => {
    expect(classNames('methods::setClass(`Class` = "A")')).toEqual(['A']);
    expect(classNames('methods::setClass("Class" = "A")')).toEqual(['A']);
  });
});

describe('R scope query: cost is linear in the argument count', () => {
  /** What the query kept: the match count and the naming captures, in source order. */
  const run = (source: string) => () => {
    const matches = emitRScopeCaptures(source, 'fixture.R');
    const naming: string[] = [];
    for (const m of matches) {
      for (const tag of ['@declaration.name', '@import.source']) {
        const text = m[tag]?.text;
        if (text !== undefined) naming.push(`${tag}=${text}`);
      }
    }
    return { count: matches.length, naming };
  };

  // Every shape keeps exactly one naming capture regardless of the argument count: the
  // count and the name are asserted at both sizes, so an early-return or empty parse
  // cannot pass as "fast".
  const cases = [
    { shape: SHAPES.listNamedArguments, expected: { count: 2, naming: [] } },
    { shape: SHAPES.setClassNamedBefore, expected: { count: 4, naming: ['@declaration.name=A'] } },
    { shape: SHAPES.libraryNamedBefore, expected: { count: 3, naming: ['@import.source=pkg'] } },
    {
      shape: SHAPES.setClassCommentsBefore,
      expected: { count: 4, naming: ['@declaration.name=A'] },
    },
    { shape: SHAPES.libraryCommentsBefore, expected: { count: 3, naming: ['@import.source=pkg'] } },
    {
      shape: SHAPES.setClassUnnamedStrings,
      expected: { count: 4, naming: ['@declaration.name=s0'] },
    },
    {
      shape: SHAPES.libraryUnnamedStrings,
      expected: { count: 3, naming: ['@import.source="s0"'] },
    },
  ] as const;

  it.each(cases)(
    '$shape.name',
    ({ shape, expected }) => {
      const { small, large, ratio } = measureScaling(run, shape.build);
      expect(small).toEqual(expected);
      expect(large).toEqual(expected);
      expect(ratio).toBeLessThan(MAX_RATIO);
    },
    120_000,
  );
});
