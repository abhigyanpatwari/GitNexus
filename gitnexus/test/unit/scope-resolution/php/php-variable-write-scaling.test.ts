import { describe, expect, it } from 'vitest';
import { emitPhpScopeCaptures } from '../../../../src/core/ingestion/languages/php/index.js';
import { getPhpParser } from '../../../../src/core/ingestion/languages/php/query.js';

type Shape = 'forward' | 'backward' | 'alias' | 'conditional' | 'closure';
const shapes: Shape[] = ['forward', 'backward', 'alias', 'conditional', 'closure'];

function phpSource(shape: Shape, n: number): string {
  const ids = Array.from({ length: n }, (_, i) => i);
  const declarations =
    '<?php\nclass A { function m() { return "A"; } }\nclass B { function m() { return "B"; } }';
  if (shape === 'closure') {
    const body = ids.map((i) => `$unused = ${i};`).join('\n');
    const reads = ids.map(() => '$p = $factory();').join('\n');
    return `${declarations}\nfunction run(A $p) {\n$factory = function () {\n${body}\nreturn new B(); };\n${reads}\nreturn $p->m(); }\necho run(new A()), PHP_EOL;`;
  }
  if (shape === 'conditional') {
    const formals = ids.map((i) => `A $param_${i}`);
    const argumentsUsed = ids.map(() => 'new A()');
    const writes = ids.map((i) => `$param_${i} = new A();`);
    return `${declarations}\nfunction run(bool $flag, ${formals.join(', ')}) {\nif ($flag) {\n${writes.join('\n')}\n}\nreturn $param_0->m(); }\necho run(true, ${argumentsUsed.join(', ')}), PHP_EOL;`;
  }
  const statements = ids.map((i) => {
    if (shape === 'forward') return `goto done_${i}; $p = new B(); done_${i}:`;
    if (shape === 'backward')
      return `start_${i}: $p = new B(); if ($again) { $again = false; goto start_${i}; }`;
    return `$alias_${i} =& $p;`;
  });
  if (shape === 'alias') statements.push(`$alias_${n - 1} = new B();`);
  return `${declarations}\nfunction run(A $p, bool $again) {\n${statements.join('\n')}\nreturn $p->m(); }\necho run(new A(), true), PHP_EOL;`;
}

/** Count accesses to the actual tree-sitter labels, aliases or parameter targets rather than wall time. */
function countWork(shape: Shape, n: number): { count: number; resumed: number; changed: number } {
  const source = phpSource(shape, n);
  const tree = getPhpParser().parse(source);
  let proto = Object.getPrototypeOf(tree.rootNode);
  while (proto && !Object.hasOwn(proto, 'endIndex')) proto = Object.getPrototypeOf(proto);
  if (!proto) throw new Error('Missing tree-sitter node accessors');
  let count = 0;
  const restore: Array<() => void> = [];
  for (const key of ['startIndex', 'endIndex', 'text', 'namedChildren']) {
    const old = Object.getOwnPropertyDescriptor(proto, key);
    const get = old?.get;
    if (!old || !get) throw new Error(`Missing tree-sitter getter ${key}`);
    Object.defineProperty(proto, key, {
      ...old,
      get() {
        const value = get.call(this);
        if (key === 'namedChildren') {
          if (
            shape === 'closure' &&
            this.type === 'compound_statement' &&
            this.parent?.type === 'anonymous_function'
          )
            count += value.length;
        } else if (key === 'text') {
          if (
            shape === 'conditional' &&
            this.type === 'variable_name' &&
            value.startsWith('$param_')
          )
            count++;
        } else if (this.type === 'named_label_statement' || this.type === 'goto_statement') count++;
        return value;
      },
    });
    restore.push(() => Object.defineProperty(proto, key, old));
  }
  const set = Map.prototype.set;
  Map.prototype.set = function (key, value) {
    if (shape === 'alias' && typeof key === 'string' && key.startsWith('$alias_')) count++;
    return set.call(this, key, value);
  };
  try {
    const matches = emitPhpScopeCaptures(source, 'scale.php', tree);
    return {
      count,
      resumed: matches.filter((match) => match['@type-binding.resume']).length,
      changed: matches.filter(
        (match) =>
          match['@type-binding.name']?.text === '$p' && match['@type-binding.type']?.text === 'B',
      ).length,
    };
  } finally {
    Map.prototype.set = set;
    for (const reset of restore) reset();
  }
}

describe('PHP variable write indexing', () => {
  it.each(shapes)('bounds %s work when the source doubles', (shape) => {
    const small = countWork(shape, 48);
    const large = countWork(shape, 96);
    expect(small.count).toBeGreaterThan(0);
    expect(large.count).toBeLessThan(2.8 * small.count);
    if (shape === 'forward') expect(large.changed).toBe(0);
    if (shape === 'alias') expect(large.changed).toBe(1);
    if (shape === 'backward' || shape === 'conditional' || shape === 'closure')
      expect(large.resumed).toBeGreaterThanOrEqual(96);
  });
});
