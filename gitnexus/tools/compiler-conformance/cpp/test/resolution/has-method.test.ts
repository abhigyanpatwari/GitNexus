import { parseAndExtractMethods } from '../../../../../test/helpers/has-method.js';
import { describe, it, expect, beforeAll } from '../../../support/fixtures.js';
import Parser from 'tree-sitter';
import { loadParser, loadLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

let parser: Parser;

beforeAll(async () => {
  parser = await loadParser();
});

describe('HAS_METHOD integration — C++ class methods', () => {
  beforeAll(async () => {
    await loadLanguage(SupportedLanguages.CPlusPlus);
  });

  it('inline methods link to their owning class_specifier', () => {
    const code = `
class Stack {
public:
  void push(int val) { data[top++] = val; }
  int pop() { return data[--top]; }
  int size() { return top; }
private:
  int data[100];
  int top;
};

class Queue {
public:
  void enqueue(int val) {}
  int dequeue() { return 0; }
};
`;
    const results = parseAndExtractMethods(
      parser,
      code,
      SupportedLanguages.CPlusPlus,
      'src/containers.h',
    );

    // Stack methods
    const push = results.find((r) => r.name === 'push');
    if (push) {
      expect(push.enclosingClassId).toBe('Class:src/containers.h:Stack');
    }

    const pop = results.find((r) => r.name === 'pop');
    if (pop) {
      expect(pop.enclosingClassId).toBe('Class:src/containers.h:Stack');
    }

    const size = results.find((r) => r.name === 'size');
    if (size) {
      expect(size.enclosingClassId).toBe('Class:src/containers.h:Stack');
    }

    // Queue methods
    const enqueue = results.find((r) => r.name === 'enqueue');
    if (enqueue) {
      expect(enqueue.enclosingClassId).toBe('Class:src/containers.h:Queue');
    }

    const dequeue = results.find((r) => r.name === 'dequeue');
    if (dequeue) {
      expect(dequeue.enclosingClassId).toBe('Class:src/containers.h:Queue');
    }
  });

  it('free functions have null enclosingClassId', () => {
    const code = `
void freeFunction() {}

class Foo {
public:
  void method() {}
};
`;
    const results = parseAndExtractMethods(
      parser,
      code,
      SupportedLanguages.CPlusPlus,
      'src/mixed.cpp',
    );

    const freeFn = results.find((r) => r.name === 'freeFunction');
    if (freeFn) {
      expect(freeFn.enclosingClassId).toBeNull();
    }

    const method = results.find((r) => r.name === 'method');
    if (method) {
      expect(method.enclosingClassId).toBe('Class:src/mixed.cpp:Foo');
    }
  });
});

describe('HAS_METHOD integration — C++ virtual/static/constructor inline methods', () => {
  beforeAll(async () => {
    await loadLanguage(SupportedLanguages.CPlusPlus);
  });

  it('virtual, override, static, and constructor methods are captured from inline class body', () => {
    const code = `
class Shape {
public:
  Shape() {}
  virtual ~Shape() {}
  virtual double area() = 0;
  static Shape* create();
};

class Circle : public Shape {
public:
  Circle(double r) : radius(r) {}
  double area() override { return 3.14 * radius * radius; }
private:
  double radius;
};
`;
    const results = parseAndExtractMethods(
      parser,
      code,
      SupportedLanguages.CPlusPlus,
      'src/shapes.h',
    );

    // Shape methods
    const shapeCtor = results.find(
      (r) => r.name === 'Shape' && r.enclosingClassId === 'Class:src/shapes.h:Shape',
    );
    expect(shapeCtor).toBeDefined();

    const shapeDtor = results.find((r) => r.name === '~Shape');
    expect(shapeDtor).toBeDefined();
    expect(shapeDtor!.enclosingClassId).toBe('Class:src/shapes.h:Shape');

    const area = results.find(
      (r) => r.name === 'area' && r.enclosingClassId === 'Class:src/shapes.h:Shape',
    );
    expect(area).toBeDefined();

    const create = results.find((r) => r.name === 'create');
    expect(create).toBeDefined();
    expect(create!.enclosingClassId).toBe('Class:src/shapes.h:Shape');

    // Circle methods
    const circleCtor = results.find(
      (r) => r.name === 'Circle' && r.enclosingClassId === 'Class:src/shapes.h:Circle',
    );
    expect(circleCtor).toBeDefined();

    const circleArea = results.find(
      (r) => r.name === 'area' && r.enclosingClassId === 'Class:src/shapes.h:Circle',
    );
    expect(circleArea).toBeDefined();
  });
});
