import { describe, it, expect } from 'vitest';
import { buildTypeEnv } from '../../src/core/ingestion/type-env.js';
import { fastestWithin, timeWork } from '../helpers/timing-attempts.js';
import Parser from 'tree-sitter';
import R from '@eagleoutice/tree-sitter-r';
import { SupportedLanguages } from 'gitnexus-shared';

const parser = new Parser();

const parse = (code: string) => {
  parser.setLanguage(R);
  return parser.parse(code);
};

function flatGet(typeEnv: ReturnType<typeof buildTypeEnv>, varName: string): string | undefined {
  for (const [, scopeMap] of typeEnv.allScopes()) {
    const val = scopeMap.get(varName);
    if (val) return val;
  }
  return undefined;
}

function flatSize(typeEnv: ReturnType<typeof buildTypeEnv>): number {
  let count = 0;
  for (const [, scopeMap] of typeEnv.allScopes()) count += scopeMap.size;
  return count;
}

/**
 * Identifiers named `varName` in the body of the function assigned to `fnName`
 * (not in its formals, and not inside a function nested in it): the nodes a
 * receiver lookup starts from.
 */
function bodyIdentifiers(tree: ReturnType<typeof parse>, fnName: string, varName: string) {
  const fnNode = tree.rootNode
    .descendantsOfType('binary_operator')
    .find((n) => n.childForFieldName('lhs')?.text === fnName)
    ?.childForFieldName('rhs');
  if (fnNode?.type !== 'function_definition') throw new Error(`no function ${fnName}`);
  return fnNode.descendantsOfType('identifier').filter((id) => {
    if (id.text !== varName) return false;
    let current = id.parent;
    while (current && current.id !== fnNode.id) {
      if (current.type === 'parameters' || current.type === 'function_definition') return false;
      current = current.parent;
    }
    return true;
  });
}

function lookupIn(
  tree: ReturnType<typeof parse>,
  typeEnv: ReturnType<typeof buildTypeEnv>,
  fnName: string,
  varName: string,
): string | undefined {
  const [node] = bodyIdentifiers(tree, fnName, varName);
  if (!node) throw new Error(`no ${varName} in ${fnName}`);
  return typeEnv.lookup(varName, node);
}

describe('buildTypeEnv', () => {
  describe('R roxygen2 annotations', () => {
    it('extracts @param type bindings from roxygen2 comments', () => {
      const tree = parse(`
DataFrame <- R6::R6Class("DataFrame", public = list(rows = function() 1))

#' @param data DataFrame
#' @param outliers DataFrame
AddOutlierStatuses <- function(data, outliers) {
  data
}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'data')).toBe('DataFrame');
      expect(flatGet(typeEnv, 'outliers')).toBe('DataFrame');
    });

    it('binds a formal written in backticks to the type its @param tag gives the symbol', () => {
      const tree = parse(`
DataFrame <- R6::R6Class("DataFrame", public = list(rows = function() 1))

#' @param data DataFrame
Summarise <- function(\`data\`) {
  \`data\`$rows()
}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, '`data`')).toBe('DataFrame');
    });

    it('binds nothing for a type the file does not define (primitive or capitalised)', () => {
      const tree = parse(`
#' @param x numeric
#' @param name Character
process <- function(x, name) {
  x
}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'x')).toBeUndefined();
      expect(flatGet(typeEnv, 'name')).toBeUndefined();
    });

    it('extracts no types when no roxygen2 comments present', () => {
      const tree = parse(`
process <- function(x, y) {
  x + y
}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatSize(typeEnv)).toBe(0);
    });

    it.each([
      ['<-', 'helper <- function(repo) {\n  repo\n}'],
      ['=', 'helper = function(repo) {\n  repo\n}'],
      ['<<-', 'helper <<- function(repo) {\n  repo\n}'],
    ])('extracts types from %s function definitions', (_op, definition) => {
      const tree = parse(`
UserRepo <- R6::R6Class("UserRepo", public = list(save = function() 1))

#' @param repo UserRepo
${definition}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'repo')).toBe('UserRepo');
      expect(lookupIn(tree, typeEnv, 'helper', 'repo')).toBe('UserRepo');
      expect(typeEnv.fileScope().get('repo')).toBeUndefined();
    });

    it('returns constructor binding for R6 obj <- ClassName$new()', () => {
      const tree = parse(`
rs <- ResultSet$new(items)
`);
      const { constructorBindings } = buildTypeEnv(tree, SupportedLanguages.R);
      const binding = constructorBindings.find((b) => b.varName === 'rs');
      expect(binding).toBeDefined();
      expect(binding!.calleeName).toBe('ResultSet');
    });

    it('returns constructor binding for S4 obj <- new("ClassName")', () => {
      const tree = parse(`
model <- new("DataModel", name = "test")
`);
      const { constructorBindings } = buildTypeEnv(tree, SupportedLanguages.R);
      const binding = constructorBindings.find((b) => b.varName === 'model');
      expect(binding).toBeDefined();
      expect(binding!.calleeName).toBe('DataModel');
    });

    it.each([
      ['Class= after another argument', 'model <- new(name = "test", Class = "DataModel")'],
      ['Class= first', 'model <- new(Class = "DataModel", name = "test")'],
      ['a leading named argument', 'model <- new(name = "test", "DataModel")'],
      ['an abbreviated Class=', 'model <- new(Cla = "DataModel", name = "test")'],
      ['a methods:: callee', 'model <- methods::new("DataModel", name = "test")'],
    ])('returns the S4 constructor binding for new() with %s', (_form, code) => {
      const { constructorBindings } = buildTypeEnv(parse(code), SupportedLanguages.R);
      expect(constructorBindings.find((b) => b.varName === 'model')?.calleeName).toBe('DataModel');
    });

    it('does not read new() of another package as the methods constructor', () => {
      const { constructorBindings } = buildTypeEnv(
        parse('model <- mypkg::new("DataModel")'),
        SupportedLanguages.R,
      );
      expect(constructorBindings.find((b) => b.varName === 'model')).toBeUndefined();
    });

    it('does not take a later string as the class of new() when Class= is another value', () => {
      const { constructorBindings } = buildTypeEnv(
        parse('model <- new(Class = base_class, "Other")'),
        SupportedLanguages.R,
      );
      expect(constructorBindings.find((b) => b.varName === 'model')).toBeUndefined();
    });

    it('extracts @param types when @examples block is present', () => {
      const tree = parse(`
DataFrame <- R6::R6Class("DataFrame", public = list(rows = function() 1))
Config <- R6::R6Class("Config", public = list(get = function() 1))

#' @param data DataFrame
#' @param config {Config} configuration object
#' @return Result
#' @examples
#' result <- process(my_data, my_config)
#' print(result)
process <- function(data, config) {
  data
}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'data')).toBe('DataFrame');
      expect(flatGet(typeEnv, 'config')).toBe('Config');
    });

    it('extracts @param types when regular comments appear before function', () => {
      const tree = parse(`
DataFrame <- R6::R6Class("DataFrame", public = list(rows = function() 1))

#' @param x DataFrame
# TODO: refactor this later
compute <- function(x) { x }
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'x')).toBe('DataFrame');
    });

    it('binds a parameter only when the tag names a class the file defines', () => {
      const tree = parse(`
#' @param data DataFrame
#' @param name Character
process <- function(data, name) {
  data
}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'data')).toBeUndefined();
      expect(flatGet(typeEnv, 'name')).toBeUndefined();
    });

    it('does not bind a lowercase word even when the file defines a class of that name', () => {
      const tree = parse(`
setClass("repo", representation(name = "character"))

#' @param r repo
save <- function(r) { r }
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'r')).toBeUndefined();
    });

    describe('description prose is not a type', () => {
      it.each([
        ['R6', 'Data', 'df', 'Data frame of observations', 'Data <- R6::R6Class("Data")'],
        ['S4', 'Data', 'df', 'Data frame of observations', 'setClass("Data", representation())'],
        ['R6', 'Config', 'cfg', 'Config object to read from', 'Config <- R6::R6Class("Config")'],
        [
          'S4',
          'Config',
          'cfg',
          'Config object to read from',
          'setClass("Config", representation())',
        ],
      ])(
        'does not bind the first word of a description that names a %s class %s',
        (_kind, _className, param, description, definition) => {
          const tree = parse(`
${definition}

#' @param ${param} ${description}
run <- function(${param}) {
  ${param}
}
`);
          const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
          expect(flatGet(typeEnv, param)).toBeUndefined();
        },
      );

      it('does not bind an article or determiner that happens to be a class name', () => {
        const tree = parse(`
A <- R6::R6Class("A", public = list(go = function() 1))

#' @param x A numeric vector
f <- function(x) { x }
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(flatGet(typeEnv, 'x')).toBeUndefined();
      });

      it('does not bind from the first line of a description that continues on the next line', () => {
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

#' @param df Data
#'   frame of observations
run <- function(df) {
  df$fit()
}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(flatGet(typeEnv, 'df')).toBeUndefined();
      });

      it('binds a braced type whose prose continues on the next line', () => {
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

#' @param df {Data} the observations,
#'   one row per case
run <- function(df) {
  df$fit()
}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(flatGet(typeEnv, 'df')).toBe('Data');
      });
    });

    it('reads a tag only at the start of a roxygen line', () => {
      const tree = parse(`
UserRepo <- R6::R6Class("UserRepo", public = list(save = function() 1))

#' Write the tag as #' @param repo UserRepo in your own comments.
save <- function(repo) {
  repo
}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'repo')).toBeUndefined();
    });

    it('does not read a tag written mid-line, even when it names a defined class', () => {
      const tree = parse(`
UserRepo <- R6::R6Class("UserRepo", public = list(save = function() 1))

#' Write the tag as @param repo UserRepo
save <- function(repo) {
  repo
}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'repo')).toBeUndefined();
    });

    it('does not read a longer tag name that starts with param', () => {
      const tree = parse(`
UserRepo <- R6::R6Class("UserRepo", public = list(save = function() 1))

#' @paramfoo repo UserRepo
save <- function(repo) {
  repo
}
`);
      const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
      expect(flatGet(typeEnv, 'repo')).toBeUndefined();
    });

    describe('the binding belongs to the documented function', () => {
      const userRepo = 'UserRepo <- R6::R6Class("UserRepo", public = list(save = function() 1))';

      it('does not bind a name that is not a formal of the documented function', () => {
        const tree = parse(`
${userRepo}

#' @param repo UserRepo
f <- function(x) { x }

g <- function(repo) { repo$save() }

h <- function() {
  repo <- 1
  repo$save()
}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(lookupIn(tree, typeEnv, 'f', 'x')).toBeUndefined();
        expect(lookupIn(tree, typeEnv, 'g', 'repo')).toBeUndefined();
        expect(lookupIn(tree, typeEnv, 'h', 'repo')).toBeUndefined();
        expect(typeEnv.fileScope().get('repo')).toBeUndefined();
        expect(flatGet(typeEnv, 'repo')).toBeUndefined();
      });

      it('binds a documented formal inside its function only', () => {
        const tree = parse(`
${userRepo}

#' @param repo UserRepo
f <- function(repo) { repo$save() }

g <- function(repo) { repo$save() }

h <- function() {
  repo <- 1
  repo$save()
}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(lookupIn(tree, typeEnv, 'f', 'repo')).toBe('UserRepo');
        expect(lookupIn(tree, typeEnv, 'g', 'repo')).toBeUndefined();
        expect(lookupIn(tree, typeEnv, 'h', 'repo')).toBeUndefined();
        expect(typeEnv.fileScope().get('repo')).toBeUndefined();
      });

      it('binds a formal that has a default value', () => {
        const tree = parse(`
${userRepo}

#' @param repo UserRepo
f <- function(x, repo = NULL) { repo$save() }

g <- function(repo) { repo$save() }
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(lookupIn(tree, typeEnv, 'f', 'repo')).toBe('UserRepo');
        expect(lookupIn(tree, typeEnv, 'g', 'repo')).toBeUndefined();
        expect(typeEnv.fileScope().get('repo')).toBeUndefined();
      });

      it('skips the dots formal and still binds a named formal beside it', () => {
        const tree = parse(`
${userRepo}

#' @param ... UserRepo
#' @param repo UserRepo
f <- function(..., repo) { repo$save() }
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(lookupIn(tree, typeEnv, 'f', 'repo')).toBe('UserRepo');
        expect(flatGet(typeEnv, '...')).toBeUndefined();
        expect(typeEnv.fileScope().get('repo')).toBeUndefined();
      });

      it.each([
        ['a plain value', 'repo <- 1'],
        ['a call', 'setup()'],
      ])('binds nothing when the block is followed by %s (guard)', (_label, statement) => {
        const tree = parse(`
${userRepo}

#' @param repo UserRepo
${statement}

g <- function(repo) { repo$save() }
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(lookupIn(tree, typeEnv, 'g', 'repo')).toBeUndefined();
        expect(typeEnv.fileScope().get('repo')).toBeUndefined();
      });

      it('does not carry an outer function documentation into a function nested in it', () => {
        const tree = parse(`
${userRepo}

#' @param repo UserRepo
outer <- function(repo) {
  inner <- function(repo) { repo$save() }
  repo$save()
}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(lookupIn(tree, typeEnv, 'outer', 'repo')).toBe('UserRepo');
        expect(lookupIn(tree, typeEnv, 'inner', 'repo')).toBeUndefined();
      });

      it('binds a documented nested function only inside itself', () => {
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

outer <- function(x) {
  #' @param y Data
  inner <- function(y) { y$fit() }
  y
}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(lookupIn(tree, typeEnv, 'inner', 'y')).toBe('Data');
        expect(lookupIn(tree, typeEnv, 'outer', 'y')).toBeUndefined();
        expect(typeEnv.fileScope().get('y')).toBeUndefined();
      });
    });

    describe('class definition forms', () => {
      it.each([
        ['bare R6Class', 'UserRepo <- R6Class("UserRepo", public = list(save = function() 1))'],
        [
          'namespaced R6::R6Class',
          'UserRepo <- R6::R6Class("UserRepo", public = list(save = function() 1))',
        ],
        ['setClass', 'setClass("UserRepo", representation(name = "character"))'],
        ['setRefClass', 'setRefClass("UserRepo", fields = list(name = "character"))'],
      ])('binds a type defined with %s', (_form, definition) => {
        const tree = parse(`
#' @param repo UserRepo
save <- function(repo) {
  repo
}

${definition}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(flatGet(typeEnv, 'repo')).toBe('UserRepo');
      });

      it('binds a backticked R6 class name, as it does a backticked formal', () => {
        const tree = parse(`
#' @param repo UserRepo
save <- function(repo) {
  repo
}

\`UserRepo\` <- R6::R6Class("UserRepo", public = list(save = function() 1))
`);
        expect(flatGet(buildTypeEnv(tree, SupportedLanguages.R), 'repo')).toBe('UserRepo');
      });

      it.each([
        ['setClass', 'setClass(contains = "Base", Class = "Derived")'],
        ['setRefClass', 'setRefClass(fields = list(n = "numeric"), Class = "Derived")'],
        ['a backticked Class', 'setClass(contains = "Base", `Class` = "Derived")'],
      ])('names the class from Class= when %s puts it after another argument', (_form, call) => {
        const tree = parse(`
#' @param a Derived
#' @param b Base
save <- function(a, b) {
  a
}

${call}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(flatGet(typeEnv, 'a')).toBe('Derived');
        // `Base` is only a parent named by contains=; the file does not define it.
        expect(flatGet(typeEnv, 'b')).toBeUndefined();
      });

      it('still names the class from the first unnamed argument', () => {
        const tree = parse(`
#' @param a Derived
save <- function(a) {
  a
}

setClass(contains = "Base", "Derived")
`);
        expect(flatGet(buildTypeEnv(tree, SupportedLanguages.R), 'a')).toBe('Derived');
      });

      it('binds the braced form, with or without prose after it', () => {
        const tree = parse(`
UserRepo <- R6::R6Class("UserRepo", public = list(save = function() 1))

#' @param repo {UserRepo} the repository
#' @param backup {UserRepo}
save <- function(repo, backup) {
  repo
}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(flatGet(typeEnv, 'repo')).toBe('UserRepo');
        expect(flatGet(typeEnv, 'backup')).toBe('UserRepo');
      });
    });

    describe('dotted formal names', () => {
      it.each([
        ['na.rm', 'na.rm'],
        ['a leading dot', '.data'],
        ['dots and underscores', 'max_n.rows'],
      ])('binds the documented type of %s', (_label, formal) => {
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

#' @param ${formal} Data
#' @param other Data
run <- function(${formal}, other) {
  ${formal}
}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(flatGet(typeEnv, formal)).toBe('Data');
        expect(flatGet(typeEnv, 'other')).toBe('Data');
      });

      it('keeps the braced form and the continuation lines of a dotted name', () => {
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

#' @param na.rm {Data}
#'   second line of prose
run <- function(na.rm) na.rm
`);
        expect(flatGet(buildTypeEnv(tree, SupportedLanguages.R), 'na.rm')).toBe('Data');
      });

      it('binds nothing for a dotted name the function does not have', () => {
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

#' @param na.rm Data
run <- function(x) x
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        expect(flatGet(typeEnv, 'na.rm')).toBeUndefined();
        expect(flatGet(typeEnv, 'x')).toBeUndefined();
      });
    });

    describe('adversarial long lines', () => {
      // A roxygen line is repository-controlled text. The name pattern used to retry
      // quadratically on a long name followed by punctuation: 20 lines of 32,000
      // characters took over ten seconds then and take milliseconds now, so the bound
      // has a wide margin on a slow machine.
      const LONG = 32_000;
      const LINES = 20;
      const BOUND_MS = 2_000;

      // Each attempt parses afresh, so a per-tree cache warmed by an earlier one cannot hide the cost.
      const timedEnv = (parsed: ReturnType<typeof parse>) =>
        fastestWithin(BOUND_MS, () =>
          timeWork(() => {
            const tree = parse(parsed.rootNode.text);
            return () => buildTypeEnv(tree, SupportedLanguages.R);
          }),
        );

      it('finishes promptly on a long name followed by punctuation', () => {
        const line = "#' @param " + 'a'.repeat(LONG) + '!';
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

${Array(LINES).fill(line).join('\n')}
#' @param ok Data
run <- function(ok) ok
`);
        const { value: typeEnv, ms } = timedEnv(tree);
        expect(ms).toBeLessThan(BOUND_MS);
        // The malformed lines are skipped; the well-formed tag after them still binds.
        expect(flatGet(typeEnv, 'ok')).toBe('Data');
      });

      it('binds a dotted name that is followed by a very long description', () => {
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

#' @param na.rm {Data} ${'word '.repeat(LONG / 5)}
run <- function(na.rm) na.rm
`);
        const { value: typeEnv, ms } = timedEnv(tree);
        expect(ms).toBeLessThan(BOUND_MS);
        expect(flatGet(typeEnv, 'na.rm')).toBe('Data');
      });

      it('does not bind a name made only of dots, however long', () => {
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

#' @param ${'.'.repeat(LONG)} Data
run <- function(x) x
`);
        const { value: typeEnv, ms } = timedEnv(tree);
        expect(ms).toBeLessThan(BOUND_MS);
        expect(flatGet(typeEnv, 'x')).toBeUndefined();
      });
    });

    describe('forms that are not bound (guards)', () => {
      it.each([
        ['\\code{Data} markup', "#' @param df \\code{Data}", ['df']],
        ['\\linkS4class{Data} markup', "#' @param df \\linkS4class{Data}", ['df']],
        ['a comma-separated name list', "#' @param x,y Data", ['x', 'y']],
        ['the dots parameter', "#' @param ... Data", ['...']],
      ])('does not bind %s', (_label, tag, names) => {
        const tree = parse(`
Data <- R6::R6Class("Data", public = list(fit = function() 1))

${tag}
run <- function(x, y, df, ..., na.rm = FALSE) {
  x
}
`);
        const typeEnv = buildTypeEnv(tree, SupportedLanguages.R);
        for (const name of names) expect(flatGet(typeEnv, name)).toBeUndefined();
      });
    });
  });
});
