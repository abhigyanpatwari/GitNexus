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

  it.each([
    { label: 'return', body: 'return /}/.test(x);' },
    { label: 'the head of an if', body: 'if (x) /}/.test(x); return 1;' },
    { label: 'else', body: 'if (x) y(); else /}/.test(x); return 1;' },
    { label: 'a block', body: 'if (x) { y(); } /}/.test(x); return 1;' },
  ])('reads a regular expression that follows $label', ({ body }) => {
    expect(keysOf(`{ a: (() => { ${body} })(), b }`)).toEqual(['a', 'b']);
  });

  it.each([
    { label: 'an operand', object: '{ a: x / y, b: z / 2, c }' },
    { label: 'a closing parenthesis', object: '{ a: (x + y) / 2, b: (x - y) / 2, c }' },
    {
      label: 'a property named like a keyword',
      object: '{ a: stats.in / stats.out, b: n / 2, c }',
    },
    { label: 'an increment', object: '{ a: n++ / m, b: k / 2, c }' },
  ])('takes a slash after $label for a division', ({ object }) => {
    expect(keysOf(object)).toEqual(['a', 'b', 'c']);
  });

  it.each([
    { label: 'a closing brace', object: '{ a: `${ `}` }`, b }' },
    { label: 'another template', object: '{ a: `x ${ `${y}, z: ` } w`, b }' },
    { label: 'an object', object: '{ a: `${ { c: 1 }.c }, d: `, b }' },
  ])('reads past a template substitution that holds $label', ({ object }) => {
    expect(keysOf(object)).toEqual(['a', 'b']);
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
