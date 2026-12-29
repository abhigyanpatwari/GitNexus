import { describe, expect, it } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/captures.js';
import { pythonProvider } from '../../../../src/core/ingestion/languages/python.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { getPythonParser } from '../../../../src/core/ingestion/languages/python/query.js';
import { pythonFunctionDefinitionLabel } from '../../../../src/core/ingestion/languages/python/simple-hooks.js';

function bindingScopes(source: string, name: string) {
  const parsed = extractParsedFile(pythonProvider, source, 'globals.py');
  expect(parsed).toBeDefined();
  return parsed!.scopes.filter((scope) => scope.bindings.has(name)).map((scope) => scope.kind);
}

describe('Python global declaration ownership', () => {
  it('keeps a class-body nonlocal function in its enclosing function namespace', () => {
    const source = `def outer():
    target = None
    class Installer:
        nonlocal target
        def target(value): return value
`;
    const parsed = extractParsedFile(pythonProvider, source, 'globals.py')!;
    const outer = parsed.scopes.find(
      (scope) => scope.kind === 'Function' && scope.range.startLine === 1,
    )!;
    const installer = parsed.scopes.find((scope) => scope.kind === 'Class')!;
    expect(installer.bindings.has('target')).toBe(false);
    expect(outer.bindings.get('target')?.some((binding) => binding.def.type === 'Function')).toBe(
      true,
    );
    expect(
      emitPythonScopeCaptures(source, 'globals.py').some(
        (match) => match['@type-binding.self'] !== undefined,
      ),
    ).toBe(false);
    const tree = getPythonParser().parse(source);
    const target = tree.rootNode.descendantsOfType('function_definition')[1]!;
    expect(pythonFunctionDefinitionLabel(target, 'Function')).toBe('Function');
  });

  it.each(['def target(): pass', 'class target: pass'])(
    'binds an explicitly global declaration at module scope: %s',
    (declaration) => {
      expect(
        bindingScopes(`def boot():\n    global target\n    ${declaration}\n`, 'target'),
      ).toEqual(['Module']);
    },
  );

  it.each(['def target(): pass', 'class target: pass'])(
    'does not promote a function-local declaration because a nested class declares it global: %s',
    (declaration) => {
      const source = `def boot():
    class Inner:
        global target
    ${declaration}
`;
      expect(bindingScopes(source, 'target')).toEqual(['Function']);
    },
  );

  it.each(['def target(): pass', 'class target: pass'])(
    'does not promote a declaration because a deeper function declares it global: %s',
    (declaration) => {
      const source = `def boot():
    def deeper():
        global target
    ${declaration}
`;
      expect(bindingScopes(source, 'target')).toEqual(['Function']);
    },
  );

  it.each(['def target(self): pass', 'class target: pass'])(
    'does not inherit global declarations across a nested class boundary: %s',
    (declaration) => {
      const source = `def boot():
    global target
    class Inner:
        ${declaration}
`;
      expect(bindingScopes(source, 'target')).toEqual(['Class']);
    },
  );

  it('does not inherit a global declaration across a nested function boundary', () => {
    const source = `def boot():
    global target
    def deeper():
        def target(): pass
`;
    expect(bindingScopes(source, 'target')).toEqual(['Function']);
  });

  it('applies class-owned globals to class and function declarations through control flow', () => {
    const source = `class Installer:
    global target, Target
    if True:
        def target(value): return value
        class Target: pass
`;
    expect(bindingScopes(source, 'target')).toEqual(['Module']);
    expect(bindingScopes(source, 'Target')).toEqual(['Module']);
    const matches = emitPythonScopeCaptures(source, 'globals.py');
    const target = matches.find((match) => match['@declaration.name']?.text === 'target')!;
    expect(target['@declaration.function']).toBeDefined();
    expect(target['@declaration.method']).toBeUndefined();
    expect(target['@declaration.parameter-count']?.text).toBe('1');
    expect(target['@declaration.required-parameter-count']?.text).toBe('1');
    expect(matches.some((match) => match['@type-binding.self'] !== undefined)).toBe(false);

    const tree = getPythonParser().parse(source);
    const functionNode = tree.rootNode.descendantsOfType('function_definition')[0]!;
    expect(pythonFunctionDefinitionLabel(functionNode, 'Function')).toBe('Function');
  });

  it('does not treat comments or strings as global declarations', () => {
    const source = `def boot():
    # global target
    description = "global target"
    def target(): pass
`;
    expect(bindingScopes(source, 'target')).toEqual(['Function']);
  });

  it('withholds inferred value types only for module variables rebound through global', () => {
    const source = `class Foo: pass
class Bar: pass
declared: Foo = Foo()
current = Foo()
stable = Foo()
alias = stable
[(comp := Foo()) for _ in range(1)]
def refresh():
    global declared, current, alias, comp
    declared = Foo()
    current = Bar()
    alias = Bar()
    comp = Bar()
def local_use():
    current = Foo()
`;
    const typeBindings = emitPythonScopeCaptures(source, 'globals.py').flatMap((match) => {
      const name = match['@type-binding.name'];
      if (name === undefined) return [];
      const kind = ['annotation', 'constructor', 'alias'].find(
        (suffix) => match[`@type-binding.${suffix}`] !== undefined,
      );
      return [`${kind} ${name.text}@${name.range.startLine}`];
    });
    // The annotation survives, an untouched module variable keeps its inferred
    // type, and a function-local of the same name is not the module variable.
    // Every inferred value of a global-written name is withheld, including the
    // comprehension walrus that binds in the module. The comprehension's own
    // target `_` is not a module variable, so its binding stays.
    expect(typeBindings.sort()).toEqual([
      'alias _@7',
      'annotation declared@3',
      'constructor current@15',
      'constructor stable@5',
    ]);
  });

  it('keeps a comprehension target that shares its name with a global-written variable', () => {
    const source = `class Foo: pass
class Bar: pass
items: list[Foo] = []
current = Foo()
def refresh():
    global current
    current = Bar()
[current for current in items]
`;
    const targets = emitPythonScopeCaptures(source, 'globals.py')
      .filter((match) => match['@type-binding.alias'] !== undefined)
      .map(
        (match) =>
          `${match['@type-binding.name']?.text}@${match['@type-binding.name']?.range.startLine}`,
      );
    expect(targets).toEqual(['current@8']);
  });

  it('withholds a global-written for-loop target, whose anchor is the loop header', () => {
    const source = `class Foo: pass
items: list[Foo] = []
current = None
def refresh():
    global current
    for current in items:
        pass
def local_loop():
    for other in items:
        pass
`;
    const loopTargets = emitPythonScopeCaptures(source, 'globals.py')
      .filter((match) => match['@type-binding.alias'] !== undefined)
      .map((match) => match['@type-binding.name']?.text);
    // The header anchor (`for current in items`) is not a whole node, so the
    // global-write check must still find the loop it starts (#4483).
    expect(loopTargets).toEqual(['other']);
  });

  it('hosts a nonlocal for-loop target in the enclosing function', () => {
    const source = `class Foo: pass
def outer(items: list[Foo]):
    cur = None
    def inner():
        nonlocal cur
        for cur in items:
            pass
    inner()
`;
    const parsed = extractParsedFile(pythonProvider, source, 'globals.py');
    const fn = (line: number) =>
      parsed.scopes.find((scope) => scope.kind === 'Function' && scope.range.startLine === line);
    const holds = (scope: (typeof parsed.scopes)[number]) =>
      scope.typeBindings.has('cur') || (scope.typeBindingTakeovers?.has('cur') ?? false);
    // The header anchor still finds the loop's environment, so the type fact
    // goes where `nonlocal` puts the variable (#4483).
    expect(holds(fn(4))).toBe(false);
    expect(holds(fn(2))).toBe(true);
  });
});
