import Parser from 'tree-sitter';
import Python from 'tree-sitter-python';
import { describe, expect, it, vi } from 'vitest';
import type { CaptureMatch } from 'gitnexus-shared';
import {
  emitPythonScopeCaptures,
  interpretPythonTypeBinding,
} from '../../../../src/core/ingestion/languages/python/index.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { pythonProvider } from '../../../../src/core/ingestion/languages/python.js';
import { synthesizeConstructorFieldTypeBindings } from '../../../../src/core/ingestion/languages/python/receiver-binding.js';

// tree-sitter exports the class, but its typings declare only the interface.
const { SyntaxNode } = Parser as unknown as { SyntaxNode: { prototype: Parser.SyntaxNode } };

function constructorFieldBindings(source: string): CaptureMatch[] {
  return emitPythonScopeCaptures(source, 'fixture.py').filter(
    (match) => match['@type-binding.instance-field'] !== undefined,
  );
}

function interpretedBindings(source: string): Array<{
  boundName: string;
  rawTypeName: string;
  source: string;
}> {
  return constructorFieldBindings(source).map((match) => {
    const binding = interpretPythonTypeBinding(match);
    expect(binding).not.toBeNull();
    return binding!;
  });
}

describe('Python constructor field type bindings', () => {
  it.each([
    ['an optional parameter with a fallback', 'service: Optional[Service] = None', 'service'],
    ['a quoted annotation', 'service: "Service"', 'service'],
  ])('reads %s and a construction as one type', (_, parameter, name) => {
    const source = `
class Facade:
    def __init__(self, ${parameter}):
        self.service = ${name}
        if ${name} is None:
            self.service = Service()
`;
    expect(interpretedBindings(source)).toMatchObject([{ rawTypeName: 'Service' }]);
  });

  it.each([
    ['self.first = self.second = None', ['first', 'second']],
    ['self.first, self.second = None, None', ['first', 'second']],
    ['self.first, self.second = Other(), None', ['second']],
    ['self.first, self.second = pair', []],
    ['self.first, *self.second = None, None', []],
  ])('follows each value of `%s`', (reset, kept) => {
    const source = `
class Facade:
    def __init__(self):
        self.first = Service()
        self.second = Service()
    def reset(self, pair):
        ${reset}
`;
    expect(interpretedBindings(source).map(({ boundName }) => boundName)).toEqual(kept);
  });

  it.each([
    ['self.service = deepcopy(service)', 'Service'],
    ['with lock: self.service = service.clone()', 'Service'],
    ['self.service = Other()', 'Other'],
  ])('after the parameter write, `%s` leaves %s', (later, rawTypeName) => {
    const source = `
class Facade:
    def __init__(self, service: Service):
        self.service = service
        ${later}
`;
    expect(interpretedBindings(source)).toMatchObject([{ rawTypeName }]);
  });

  it.each([
    ['the same annotation', 'service: Service', ['service']],
    ['another annotation', 'service: Other', []],
    ['no annotation', 'service', []],
  ])('handles a setter whose parameter has %s', (_, parameter, fields) => {
    const source = `
class Facade:
    def __init__(self, service: Service):
        self.service = service

    def replace(self, ${parameter}):
        self.service = service
`;
    expect(interpretedBindings(source).map(({ boundName }) => boundName)).toEqual(fields);
  });

  it('types a field from the last unconditional write in the constructor', () => {
    const source = `
class Facade:
    def __init__(self, first: Service, second: Service):
        self.first = first
        self.first = Other()
        self.second = Other()
        self.second = second
`;
    expect(interpretedBindings(source)).toEqual([
      expect.objectContaining({ boundName: 'first', rawTypeName: 'Other' }),
      expect.objectContaining({ boundName: 'second', rawTypeName: 'Service' }),
    ]);
  });

  it.each([
    [
      'class with its own receiver',
      'class Fake:\n            def __init__(self): self.service = Other()',
      ['service: Service', 'service: Other'],
    ],
    [
      'function with its own receiver',
      'def swap(self): self.service = Other()',
      ['service: Service'],
    ],
    ['closure over the receiver', 'def swap(): self.service = Other()', []],
  ])('handles a nested %s', (_, nested, fields) => {
    const source = `
class Facade:
    def __init__(self, service: Service):
        self.service = service

    def build(self):
        ${nested}
`;
    expect(
      interpretedBindings(source).map((field) => `${field.boundName}: ${field.rawTypeName}`),
    ).toEqual(fields);
  });

  it('counts a closure that can run after the constructor assignment it precedes', () => {
    const source = `
class Facade:
    def __init__(self):
        def reset():
            self.service = Other()
        self.service = Service()
        reset()
`;
    expect(interpretedBindings(source)).toEqual([]);
  });

  it('reads each parameter annotation once when a setter replaces many fields', () => {
    const indices = Array.from({ length: 32 }, (_, i) => i);
    const parameters = indices.map((i) => `p${i}: Client`).join(', ');
    const source = [
      'class Batch:',
      '    def __init__(self):',
      ...indices.map((i) => `        self.f${i} = Client()`),
      `    def replace(self, ${parameters}):`,
      ...indices.map((i) => `        self.f${i} = p${i}`),
      '',
    ].join('\n');
    const parser = new Parser();
    parser.setLanguage(Python);
    const [init] = parser.parse(source).rootNode.descendantsOfType('function_definition');
    const original = SyntaxNode.prototype.childForFieldName;
    let annotationReads = 0;
    const read = vi.spyOn(SyntaxNode.prototype, 'childForFieldName').mockImplementation(function (
      this: Parser.SyntaxNode,
      field: string,
    ) {
      if (field === 'type' && this.type === 'typed_parameter') annotationReads++;
      return original.call(this, field);
    });
    try {
      expect(synthesizeConstructorFieldTypeBindings(init)).toHaveLength(indices.length);
      expect(annotationReads).toBe(indices.length);
    } finally {
      read.mockRestore();
    }
  });

  it('keeps annotations in a nested function separate from those in its enclosing method', () => {
    const source = `
class Batch:
    def __init__(self):
        self.a = Client()
        self.b = Client()
    def replace(self, p: Client):
        self.a = p
        def inner(p: Other):
            self.b = p
        inner(Other())
`;
    expect(interpretedBindings(source).map(({ boundName }) => boundName)).toEqual(['a']);
  });

  it.each([8, 32, 128])('scans each method once for a class with %i fields', (count) => {
    const indices = Array.from({ length: count }, (_, i) => i);
    const source = [
      'class Big:',
      '    def __init__(self):',
      ...indices.map((i) => `        self.field${i} = Client()`),
      ...indices.flatMap((i) => [`    def use${i}(self):`, `        return self.field${i}.go()`]),
      '',
    ].join('\n');
    const scan = vi.spyOn(SyntaxNode.prototype, 'descendantsOfType');
    try {
      expect(constructorFieldBindings(source)).toHaveLength(count);
      const writeScans = scan.mock.calls.filter(([types]) =>
        types.includes('augmented_assignment'),
      );
      // Rescanning the methods for each field took count * (count + 1) scans.
      expect(writeScans).toHaveLength(count + 1);
    } finally {
      scan.mockRestore();
    }
  });

  it.each([
    {
      name: 'annotated constructor parameter',
      source: `
class Facade:
    def __init__(self, service: Service):
        self.service = service
`,
    },
    {
      name: 'typed default parameter with a nullable forward reference',
      source: `
class Facade:
    def __init__(self, service: "Service | None" = None):
        self.service = service
`,
    },
    {
      name: 'custom receiver name',
      source: `
class Facade:
    def __init__(this, service: Service):
        this.service = service
`,
    },
  ])('synthesizes a parameter-derived class field for $name', ({ source }) => {
    expect(interpretedBindings(source)).toEqual([
      { boundName: 'service', rawTypeName: 'Service', source: 'parameter-annotation' },
    ]);
  });

  it('preserves explicit field-annotation provenance', () => {
    const source = `
class Facade:
    def __init__(self, service):
        self.service: Service = service
`;

    expect(interpretedBindings(source)).toEqual([
      { boundName: 'service', rawTypeName: 'Service', source: 'annotation' },
    ]);
  });

  it.each([
    {
      name: 'an unannotated constructor parameter',
      source: `
class Facade:
    def __init__(self, service):
        self.service = service
`,
    },
    {
      name: 'an assignment on a different receiver',
      source: `
class Facade:
    def __init__(self, service: Service):
        other.service = service
`,
    },
    {
      name: 'a non-constructor method',
      source: `
class Facade:
    def configure(self, service: Service):
        self.service = service
`,
    },
    {
      name: 'a static constructor-shaped method',
      source: `
class Facade:
    @staticmethod
    def __init__(self, service: Service):
        self.service = service
`,
    },
    {
      name: 'an annotation inside a nested function',
      source: `
class Facade:
    def __init__(self, value):
        def configure():
            self.service: Service = value
`,
    },
    {
      name: 'an annotation inside a nested class',
      source: `
class Facade:
    def __init__(self, value):
        class Nested:
            self.service: Service = value
`,
    },
    {
      name: 'an assignment inside an if branch',
      source: `
class Facade:
    def __init__(self, service: Service, enabled: bool):
        if enabled:
            self.service = service
`,
    },
    {
      name: 'an assignment inside a for loop',
      source: `
class Facade:
    def __init__(self, services: list[Service]):
        for service in services:
            self.service: Service = service
`,
    },
    {
      name: 'an assignment inside a while loop',
      source: `
class Facade:
    def __init__(self, service: Service, enabled: bool):
        while enabled:
            self.service = service
`,
    },
    {
      name: 'an assignment inside a try statement',
      source: `
class Facade:
    def __init__(self, service: Service):
        try:
            self.service = service
        except RuntimeError:
            pass
`,
    },
  ])('does not synthesize a binding for $name', ({ source }) => {
    expect(constructorFieldBindings(source)).toEqual([]);
  });

  it('uses the final inferred assignment for a repeatedly assigned field', () => {
    const source = `
class Facade:
    def __init__(self, primary: PrimaryService, fallback: FallbackService):
        self.service = primary
        self.service = fallback
`;

    expect(interpretedBindings(source)).toEqual([
      {
        boundName: 'service',
        rawTypeName: 'FallbackService',
        source: 'parameter-annotation',
      },
    ]);
  });

  it('prefers an explicit field annotation over the parameter annotation', () => {
    const source = `
class Facade:
    def __init__(self, service: Protocol):
        self.service: ConcreteService = service
`;

    expect(interpretedBindings(source)).toEqual([
      { boundName: 'service', rawTypeName: 'ConcreteService', source: 'annotation' },
    ]);
  });

  it('hoists only the synthesized field binding to the enclosing class scope', () => {
    const parsed = extractParsedFile(
      pythonProvider,
      `
class Facade:
    def __init__(self, service: Service):
        self.service = service
`,
      'fixture.py',
    );
    expect(parsed).toBeDefined();

    const classScope = parsed!.scopes.find((scope) => scope.kind === 'Class');
    const constructorScope = parsed!.scopes.find((scope) => scope.kind === 'Function');
    expect(classScope?.typeBindings.get('service')).toMatchObject({
      rawName: 'Service',
      source: 'parameter-annotation',
    });
    expect(constructorScope?.typeBindings.get('service')).toMatchObject({
      rawName: 'Service',
      source: 'parameter-annotation',
    });
  });

  it('does not override a class-body field annotation with constructor inference', () => {
    const parsed = extractParsedFile(
      pythonProvider,
      `
class Facade:
    service: ServiceProtocol

    def __init__(self, service: ConcreteService):
        self.service = service
`,
      'fixture.py',
    );
    expect(parsed).toBeDefined();

    const classScope = parsed!.scopes.find((scope) => scope.kind === 'Class');
    expect(classScope?.typeBindings.get('service')).toMatchObject({
      rawName: 'ServiceProtocol',
      source: 'annotation',
    });
  });

  it('is deterministic across repeated capture runs', () => {
    const source = `
class Facade:
    def __init__(self, service: Service):
        self.service = service
`;

    expect(constructorFieldBindings(source)).toEqual(constructorFieldBindings(source));
  });
});
