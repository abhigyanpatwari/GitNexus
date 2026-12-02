import { describe, it, expect } from 'vitest';
import { extractResponseShapes } from '../../src/core/ingestion/route-extractors/response-shapes.js';
import { extractConsumerAccessedKeys } from '../../src/core/ingestion/call-processor.js';

describe('extractResponseShapes', () => {
  it('extracts unquoted keys from .json() call', () => {
    const content = `return NextResponse.json({ data: [], pagination: {} });`;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toContain('data');
    expect(result.responseKeys).toContain('pagination');
  });

  it('extracts single-quoted property keys from .json() call', () => {
    const content = `return NextResponse.json({ 'courses': coursesData, 'articles': articlesData });`;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toContain('courses');
    expect(result.responseKeys).toContain('articles');
    // Must not contain quotes
    for (const key of result.responseKeys!) {
      expect(key).not.toMatch(/['"]/);
    }
  });

  it('extracts double-quoted property keys from .json() call', () => {
    const content = `return NextResponse.json({ "items": data, "count": total });`;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toContain('items');
    expect(result.responseKeys).toContain('count');
  });

  it('extracts backtick-quoted property keys from .json() call', () => {
    const content = 'return NextResponse.json({ `users`: data, `total`: count });';
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toContain('users');
    expect(result.responseKeys).toContain('total');
  });

  it('classifies error keys by status code', () => {
    const content = `
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    `;
    const result = extractResponseShapes(content);
    expect(result.errorKeys).toContain('error');
    expect(result.responseKeys).toBeUndefined();
  });

  it('separates success and error keys from same handler', () => {
    const content = `
      if (bad) return NextResponse.json({ error: 'fail', details: 'x' }, { status: 400 });
      return NextResponse.json({ data: items, total: count });
    `;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toEqual(expect.arrayContaining(['data', 'total']));
    expect(result.errorKeys).toEqual(expect.arrayContaining(['error', 'details']));
  });
});

describe('extractResponseShapes: keys and values', () => {
  const keysOf = (object: string): string[] =>
    extractResponseShapes(`res.json(${object});`).responseKeys ?? [];

  it.each([
    { label: 'an identifier', object: '{ data: items }', keys: ['data'] },
    { label: 'a literal', object: '{ ok: true, next: null }', keys: ['ok', 'next'] },
    {
      label: 'a member access',
      object: '{ count: list.length, me: session.user }',
      keys: ['count', 'me'],
    },
    {
      label: 'a conditional',
      object: '{ state: done ? ready : pending, id }',
      keys: ['state', 'id'],
    },
    {
      label: 'an array',
      object: '{ items: [first, second, third], total }',
      keys: ['items', 'total'],
    },
    { label: 'a call', object: '{ sum: add(a, b, c), n }', keys: ['sum', 'n'] },
    {
      label: 'an arrow function',
      object: '{ pick: (a, b, c) => a + b, id }',
      keys: ['pick', 'id'],
    },
    {
      label: 'a conditional on strings',
      object: "{ label: active ? 'on' : 'off', id }",
      keys: ['label', 'id'],
    },
    {
      label: 'a string with an escaped quote',
      object: "{ msg: 'it\\'s, x: y', b }",
      keys: ['msg', 'b'],
    },
    {
      label: 'a type assertion',
      object: '{ data: rows as Map<string, Row>, total }',
      keys: ['data', 'total'],
    },
    {
      label: 'next to a quoted key',
      object: `{ 'courses': coursesData, "n": count }`,
      keys: ['courses', 'n'],
    },
  ])('reads the keys and not the value when it is $label', ({ object, keys }) => {
    expect(keysOf(object)).toEqual(keys);
  });

  it.each([
    { label: 'a spread', object: '{ ...rest, id }' },
    { label: 'a spread of a member', object: '{ ...user.profile, id }' },
    { label: 'a computed key', object: '{ [key]: value, id }' },
    { label: 'a method', object: "{ toJSON() { return { 'x': 1, y }; }, id }" },
  ])('reads no key from $label', ({ object }) => {
    expect(keysOf(object)).toEqual(['id']);
  });

  it.each([
    {
      label: 'a line comment with a comma',
      object: '{\n  // the list, paginated\n  data,\n  total, // rows in all\n}',
      keys: ['data', 'total'],
    },
    {
      label: 'a line comment with a colon',
      object: '{\n  // pagination: offset based\n  items,\n  total,\n}',
      keys: ['items', 'total'],
    },
    {
      label: 'a line comment with an apostrophe',
      object: "{\n  // don't count drafts\n  total,\n}",
      keys: ['total'],
    },
    { label: 'a block comment', object: '{ a: 1 /* x, y: 2 */, b /* last */ }', keys: ['a', 'b'] },
  ])('reads no key from $label', ({ object, keys }) => {
    expect(keysOf(object)).toEqual(keys);
  });

  it.each([
    {
      label: 'escaped slashes',
      object: "{ path: url.replace(/\\/\\//g, '/'), id }",
      keys: ['path', 'id'],
    },
    { label: 'a quote', object: `{ ok: /['"]/.test(s), id }`, keys: ['ok', 'id'] },
    { label: 'a closing brace', object: '{ ok: /}/.test(s), id }', keys: ['ok', 'id'] },
    { label: 'a comma', object: '{ re: /a,b/g.source, id }', keys: ['re', 'id'] },
    {
      label: 'a slash in a class',
      object: `{ clean: name.replace(/[/'"]/g, ''), id }`,
      keys: ['clean', 'id'],
    },
  ])('reads past a regular expression that holds $label', ({ object, keys }) => {
    expect(keysOf(object)).toEqual(keys);
  });

  // Inside a function of the object, where statements stand.
  const keysAround = (body: string): string[] => keysOf(`{ a: (() => { ${body} })(), b }`);

  it.each([
    { label: 'return', body: 'return /}/.test(x);' },
    { label: 'the head of an if', body: 'if (x) /}/.test(x); return 1;' },
    { label: 'else', body: 'if (x) y(); else /}/.test(x); return 1;' },
    { label: 'a division', body: 'return x / /}/.source.length;' },
    { label: 'do', body: 'do /}/.test(x); while (0); return 1;' },
    {
      label: 'of in the head of a for',
      body: 'for (const m of /}/g[Symbol.matchAll](s)) y(m); return 1;',
    },
    {
      label: 'the head of a for await',
      body: 'return (async () => { for await (const x of xs) /}/.test(x); })();',
    },
  ])('reads a regular expression that follows $label', ({ body }) => {
    expect(keysAround(body)).toEqual(['a', 'b']);
  });

  it.each([
    { label: 'the head of an if', body: 'if (x) { y(); } /}/.test(x); return 1;' },
    { label: 'else', body: 'if (x) y(); else { z(); } /}/.test(x); return 1;' },
    { label: 'a statement', body: 'y(); { z(); } /}/.test(x); return 1;' },
    { label: 'another block', body: 'if (x) { y(); } { z(); } /}/.test(x); return 1;' },
    { label: 'a label', body: 'top: { break top; } /}/.test(x); return 1;' },
    { label: 'a case', body: 'switch (k) { case 1: { y(); } /}/.test(x); } return 1;' },
    {
      label: 'a label, in the block of a do',
      body: 'do { top: { break top; } /}/.test(x); } while (0); return 1;',
    },
  ])('reads a regular expression after the block that follows $label', ({ body }) => {
    expect(keysAround(body)).toEqual(['a', 'b']);
  });

  it.each([
    { label: 'return', body: 'return {} / /}/.source.length;' },
    { label: 'the colon of a conditional', body: 'return c ? 1 : {} / /}/.source.length;' },
    { label: 'a decimal in a conditional', body: 'return c ?.5 : {} / /}/.source.length;' },
    { label: 'an opening bracket', body: 'return [{} / /}/.source.length];' },
    { label: 'the colon of a property', body: 'return { c: {} / /}/.source.length };' },
    { label: 'a template substitution', body: "return `${ {} / /}/.test(s) ? '`' : 1 }`;" },
  ])('divides the object literal that follows $label', ({ body }) => {
    expect(keysAround(body)).toEqual(['a', 'b']);
  });

  it.each(['o.', 'this.#'])(
    'divides after `await (p)` that follows the property %sfor',
    (owner) => {
      const body = `return (async () => { x = ${owner}for\nawait (p) / 2 })() / 1;`;
      expect(keysAround(body)).toEqual(['a', 'b']);
    },
  );

  it.each([
    { label: 'an operand', object: '{ a: x / y, b: z / 2, c }' },
    { label: 'a closing parenthesis', object: '{ a: (x + y) / 2, b: (x - y) / 2, c }' },
    {
      label: 'a property named like a keyword',
      object: '{ a: stats.in / stats.out, b: n / 2, c }',
    },
    { label: 'an increment', object: '{ a: n++ / m, b: k / 2, c }' },
    { label: 'an object literal', object: '{ a: {} / 2, b: {} / 2, c }' },
    { label: 'a regular expression', object: '{ a: /x/ / 2, b: /y/ / 2, c }' },
    { label: 'a variable named of', object: '{ a: of / 2, b: of / 2, c }' },
    { label: 'an awaited operand', object: '{ a: await (p) / y, b: await (q) / 2, c }' },
  ])('takes a slash after $label for a division', ({ object }) => {
    expect(keysOf(object)).toEqual(['a', 'b', 'c']);
  });

  it.each([
    { label: 'optional chaining', object: '{ a: u?.name, b: u?.[0], c }' },
    { label: 'nullish coalescing', object: '{ a: x ?? y, b: z ?? 1, c }' },
    { label: 'an optional parameter', object: '{ a: (v?) => v, b: [1], c }' },
  ])('does not wait for the colon of $label', ({ object }) => {
    expect(keysOf(object)).toEqual(['a', 'b', 'c']);
  });

  it.each([
    { label: 'a closing brace', object: '{ a: `${ `}` }`, b }' },
    { label: 'another template', object: '{ a: `x ${ `${y}, z: ` } w`, b }' },
    { label: 'an object', object: '{ a: `${ { c: 1 }.c }, d: `, b }' },
  ])('reads past a template substitution that holds $label', ({ object }) => {
    expect(keysOf(object)).toEqual(['a', 'b']);
  });

  it.each([
    { label: 'a type assertion', object: '{ a: x as Record<string, string> | undefined, b }' },
    { label: 'satisfies', object: '{ a: y satisfies Config<any, Context, any>, b }' },
    { label: 'a function type', object: '{ a: x as Map<(v: number) => void, string> | null, b }' },
    { label: 'an object type', object: '{ a: x as Map<string, { k: number }> | undefined, b }' },
    { label: 'string literal types', object: "{ a: x as Pick<T, 'k' | '>'> | undefined, b }" },
    { label: 'a conditional type', object: '{ a: x as Pair<T extends U ? V : W, X> | null, b }' },
    {
      label: 'nested type arguments',
      object: '{ a: x as Map<Set<number>, string> | undefined, b }',
    },
    {
      label: 'a bracket in a string type',
      object: "{ a: x as Map<string, { k: ']' }> | undefined, b }",
    },
    { label: 'a generic function', object: '{ a: <T, U>(v: T, w: U) => v, b }' },
    {
      label: 'a comment in a function type',
      object: '{ a: x as Triple<( /* ) */ v: string) => number, Foo, Bar>, b }',
    },
    {
      label: 'a comment between the arguments',
      object: '{ a: x as Map<string /* > */, Foo> | null, b }',
    },
  ])('reads no key from the type arguments of $label', ({ object }) => {
    expect(keysOf(object)).toEqual(['a', 'b']);
  });

  it.each([
    { label: 'a key', object: '{ a: x < y, b: z > (w), c }' },
    { label: 'a key after a conditional', object: '{ a: x < y ? 1 : 2, b: z > (w), c }' },
    { label: 'a spread', object: '{ a: x < y, b, ...z > w, c }' },
    { label: 'the end of the object', object: '{ a: x < y, b, c }' },
    { label: 'a shift', object: '{ a: x << 2, b: y >> 1, c }' },
    { label: 'nullish coalescing', object: '{ a: x < y ?? z, b: w > (v), c }' },
    { label: 'optional chaining', object: '{ a: x < y?.z, b: w > (v), c }' },
  ])('takes for comparisons the angle brackets around $label', ({ object }) => {
    expect(keysOf(object)).toEqual(['a', 'b', 'c']);
  });

  it('does not look for type arguments past the end of the object', () => {
    const shapes = extractResponseShapes('[res.json({ a: n < 1, b, c }), y > 2];');
    expect(shapes.responseKeys).toEqual(['a', 'b', 'c']);
  });

  it.each([
    { label: 'a carriage return', end: '\r' },
    { label: 'a line separator', end: ' ' },
    { label: 'a paragraph separator', end: ' ' },
  ])('ends a line comment at $label', ({ end }) => {
    expect(keysOf(`{ data, // note${end} total }`)).toEqual(['data', 'total']);
  });

  it('does not read a regular expression across the end of a line', () => {
    // The slash of `</p>` could open one. `n / 2` is on the next line.
    const object = '{ view: render(() => { return <p>x</p>;\r }), half: n / 2, name }';
    expect(keysOf(object)).toEqual(['view', 'half', 'name']);
  });

  it('reads a key written with letters outside ASCII', () => {
    expect(keysOf('{ données: rows, clé, 名前: n }')).toEqual(['données', 'clé', '名前']);
  });

  it('reads a key written with letters outside the basic plane', () => {
    expect(keysOf('{ 𐐀: 1, a𐐀b, c }')).toEqual(['𐐀', 'a𐐀b', 'c']);
  });

  it('reads a name that ends like a keyword as a name', () => {
    // `𐐀return` is an operand: the slash after it divides.
    expect(keysAround('return 𐐀return / 2 / /}/.source.length;')).toEqual(['a', 'b']);
  });

  it('reads the keys after a member access written with spaces', () => {
    // `in` names a property of `stats` here, so the slash after it divides.
    const object = '{ avg: stats . in / count, total: sum / scale, done: true }';
    expect(keysOf(object)).toEqual(['avg', 'total', 'done']);
  });

  it.each([
    { label: 'a space after the dot', access: 'stats. in' },
    { label: 'spaces around the dot', access: 'stats . typeof' },
    { label: 'an optional chain', access: 'stats ?. in' },
    { label: 'a comment after the dot', access: 'stats./* } */in' },
    { label: 'a line comment after the dot', access: 'stats. // }\n  in' },
    { label: 'the dot on the next line', access: 'stats\n  . return' },
    { label: 'two such names', access: 'stats . in . of' },
    { label: 'a method called', access: 'stats . if (x)' },
    { label: 'a name that ends with a digit', access: 'a1. in' },
    { label: 'a hexadecimal number', access: '0x1f. in' },
    { label: 'a number with a fraction', access: '1.5. in' },
  ])('divides after a property named like a keyword: $label', ({ access }) => {
    expect(keysOf(`{ a: ${access} / 2 / /}/.source.length, b }`)).toEqual(['a', 'b']);
  });

  it('divides after a private name spelled like a keyword', () => {
    const member = 'm() { return this.#in / 2 / /}/.source.length; }';
    expect(keysOf(`{ a: class { #in = 1; ${member} }, b }`)).toEqual(['a', 'b']);
  });

  it.each([
    { label: 'a decimal point', value: '1. in /}/' },
    { label: 'a decimal point after a separator', value: '1_000. in /}/' },
    { label: 'the dots of a spread', value: '[...typeof /}/]' },
  ])('keeps a keyword a keyword after $label', ({ value }) => {
    expect(keysOf(`{ a: ${value}, b }`)).toEqual(['a', 'b']);
  });

  it('reads no key from a number', () => {
    expect(keysOf("{ 1e3: x, 0x1f: y, 404: 'gone', id }")).toEqual(['id']);
  });

  it('reads a dollar and a brace in a plain string as text', () => {
    expect(keysOf("{ open: '${', id }")).toEqual(['open', 'id']);
  });

  it('closes a nested block over what it cannot read inside', () => {
    // JSX is not parsed: the `)` and the `(` of its text are read as code.
    // Neither closes the call around the function nor stays open after it.
    expect(keysOf('{ view: render(() => { return <p>:) (</p>; }), name }')).toEqual([
      'view',
      'name',
    ]);
  });

  it('keeps a shorthand key written against the closing brace', () => {
    expect(keysOf('{user}')).toEqual(['user']);
    expect(keysOf('{data:items,total}')).toEqual(['data', 'total']);
  });

  it('reads error keys the same way', () => {
    const shapes = extractResponseShapes(
      "res.status(404).json({ error: 'nope', retry: false, code: err.code });",
    );
    expect(shapes.errorKeys).toEqual(['error', 'retry', 'code']);
    expect(shapes.responseKeys).toBeUndefined();
  });
});

describe('extractConsumerAccessedKeys', () => {
  it('extracts destructured keys from .json()', () => {
    const content = `const { data, pagination } = await res.json();`;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).toContain('data');
    expect(keys).toContain('pagination');
  });

  it('extracts property access on response variables', () => {
    const content = `
      const data = await fetch('/api/test').then(r => r.json());
      console.log(data.items);
      console.log(data.total);
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).toContain('items');
    expect(keys).toContain('total');
  });

  it('filters out common response methods', () => {
    const content = `
      const items = data.map(x => x.name);
      data.forEach(item => process(item));
      const len = data.length;
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).not.toContain('map');
    expect(keys).not.toContain('forEach');
    expect(keys).not.toContain('length');
  });

  it('filters out DOM manipulation methods', () => {
    const content = `
      const { url } = await response.json();
      const link = document.createElement('a');
      link.href = url;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).not.toContain('appendChild');
    expect(keys).not.toContain('removeChild');
    expect(keys).not.toContain('createElement');
    expect(keys).not.toContain('click');
  });

  it('still captures real response keys alongside DOM code', () => {
    const content = `
      const data = await res.json();
      const url = data.downloadUrl;
      const link = document.createElement('a');
      document.body.appendChild(link);
      document.body.removeChild(link);
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).toContain('downloadUrl');
    expect(keys).not.toContain('appendChild');
    expect(keys).not.toContain('removeChild');
  });

  it('does not blocklist legitimate API field names', () => {
    const content = `
      const data = await res.json();
      console.log(data.type);
      console.log(data.href);
      console.log(data.target);
      console.log(data.style);
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).toContain('type');
    expect(keys).toContain('href');
    expect(keys).toContain('target');
    expect(keys).toContain('style');
  });
});
