import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import Cpp from 'tree-sitter-cpp';
import { cppProvider } from '../../src/core/ingestion/languages/c-cpp.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../src/core/ingestion/languages/typescript.js';
import { definitionCaptureMap } from '../../src/core/ingestion/utils/ast-helpers.js';
import JavaScript from 'tree-sitter-javascript';
import TypeScript from 'tree-sitter-typescript';
import {
  TYPESCRIPT_QUERIES,
  JAVASCRIPT_QUERIES,
  PYTHON_QUERIES,
  JAVA_QUERIES,
  C_QUERIES,
  GO_QUERIES,
  CPP_QUERIES,
  CSHARP_QUERIES,
  RUST_QUERIES,
  PHP_QUERIES,
  RUBY_QUERIES,
  SWIFT_QUERIES,
  DART_QUERIES,
  LUA_QUERIES,
} from '../../src/core/ingestion/tree-sitter-queries.js';
import {
  createParserForLanguage,
  isLanguageAvailable,
} from '../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from 'gitnexus-shared';

function capturedDefinitionFunctionNames(
  language: Parameters<Parser['setLanguage']>[0],
  querySource: string,
  src: string,
): string[] {
  const parser = new Parser();
  parser.setLanguage(language);
  const query = new Parser.Query(language, querySource);
  const tree = parser.parse(src);
  const names: string[] = [];
  for (const match of query.matches(tree.rootNode)) {
    let isFunction = false;
    let name: string | undefined;
    for (const capture of match.captures) {
      if (capture.name === 'definition.function') isFunction = true;
      if (capture.name === 'name') name = capture.node.text;
    }
    if (isFunction && name !== undefined) names.push(name);
  }
  return names;
}

describe('tree-sitter queries', () => {
  it.each([
    ['form.js', JavaScript, javascriptProvider, 'load()', '() => save()'],
    ['form.ts', TypeScript.typescript, typescriptProvider, 'load<T>()', '<Handler>(() => save())'],
    ['form.tsx', TypeScript.tsx, typescriptProvider, '<Button />', '(() => save()) as Handler'],
  ] as const)(
    'only names callable fields as methods in %s',
    (file, grammar, provider, value, fn) => {
      const parser = new Parser();
      parser.setLanguage(grammar);
      // Identifier names use the generic extractor. Literal names use the provider.
      const source = `class Form { ['data'] = ${value}; ['submit'] = ${fn}; reset = () => clear(); }`;
      const root = parser.parse(source).rootNode;
      expect(root.hasError).toBe(false);
      const fields = root.namedChild(0)?.childForFieldName('body')?.namedChildren ?? [];
      expect(
        fields.map((field) => provider.methodExtractor?.extractFunctionName?.(field, file)),
      ).toEqual([null, { funcName: 'submit', label: 'Method' }, null]);
      const methods = new Parser.Query(grammar, provider.treeSitterQueries)
        .matches(root)
        .filter((m) => m.captures.some((c) => c.name === 'definition.method'))
        .map((m) => [
          m.captures.find((c) => c.name === 'name')?.node.text,
          m.captures.some((c) => c.name === 'name.literal'),
        ]);
      expect(methods).toEqual([
        ["['submit']", true],
        ['reset', false],
      ]);
      const declarations = provider
        .emitScopeCaptures?.(source, file)
        .filter((match) => match['@declaration.method'] || match['@declaration.property'])
        .map((match) => [
          match['@declaration.name'].text,
          match['@declaration.method'] ? 'Method' : 'Property',
        ]);
      expect(declarations).toEqual([
        ['data', 'Property'],
        ['submit', 'Method'],
        ['reset', 'Method'],
      ]);
    },
  );

  describe('TypeScript queries', () => {
    it('captures class declarations', () => {
      expect(TYPESCRIPT_QUERIES).toContain('class_declaration');
      expect(TYPESCRIPT_QUERIES).toContain('@definition.class');
    });

    it('captures interface declarations', () => {
      expect(TYPESCRIPT_QUERIES).toContain('interface_declaration');
      expect(TYPESCRIPT_QUERIES).toContain('@definition.interface');
    });

    it('captures function declarations', () => {
      expect(TYPESCRIPT_QUERIES).toContain('function_declaration');
      expect(TYPESCRIPT_QUERIES).toContain('@definition.function');
    });

    it('marks literal enum names while preserving ordinary identifier captures', () => {
      const parser = new Parser();
      parser.setLanguage(TypeScript.typescript);
      const tree = parser.parse(
        `enum Mode { Plain, Named = 1, "auto-key", "quoted-key" = 2, ["computed-key"] = 3 }`,
      );
      const query = new Parser.Query(TypeScript.typescript, TYPESCRIPT_QUERIES);
      const members = query
        .matches(tree.rootNode)
        .filter(({ captures }) => captures.some(({ name }) => name === 'definition.property'))
        .map(({ captures }) => [
          captures.find(({ name }) => name === 'name')?.node.text,
          captures.some(({ name }) => name === 'name.literal'),
        ]);
      expect(members).toEqual([
        ['Plain', false],
        ['Named', false],
        ['"auto-key"', true],
        ['"quoted-key"', true],
        ['["computed-key"]', true],
      ]);
    });

    it('captures method definitions', () => {
      expect(TYPESCRIPT_QUERIES).toContain('method_definition');
      expect(TYPESCRIPT_QUERIES).toContain('@definition.method');
    });

    it('captures arrow functions in variable declarations', () => {
      expect(TYPESCRIPT_QUERIES).toContain('arrow_function');
    });

    it('captures imports', () => {
      expect(TYPESCRIPT_QUERIES).toContain('import_statement');
      expect(TYPESCRIPT_QUERIES).toContain('@import');
    });

    it('captures call expressions', () => {
      expect(TYPESCRIPT_QUERIES).toContain('call_expression');
      expect(TYPESCRIPT_QUERIES).toContain('@call');
    });
  });

  describe('JavaScript queries', () => {
    it('captures function and class definitions', () => {
      expect(JAVASCRIPT_QUERIES).toContain('@definition.class');
      expect(JAVASCRIPT_QUERIES).toContain('@definition.function');
      expect(JAVASCRIPT_QUERIES).toContain('@definition.method');
    });

    it('does not have interface declarations', () => {
      expect(JAVASCRIPT_QUERIES).not.toContain('interface_declaration');
    });

    it('captures generator function declarations as function definitions', () => {
      const names = capturedDefinitionFunctionNames(
        JavaScript as Parameters<Parser['setLanguage']>[0],
        JAVASCRIPT_QUERIES,
        `
        export function userText() { return ''; }
        export async function* runCoachLoop() {
          yield 'ready';
        }
        export function* plainGen() {
          yield 1;
        }
      `,
      );

      expect(names).toContain('userText');
      expect(names).toContain('runCoachLoop');
      expect(names).toContain('plainGen');
    });
  });

  describe('Python queries', () => {
    it('captures class and function definitions', () => {
      expect(PYTHON_QUERIES).toContain('class_definition');
      expect(PYTHON_QUERIES).toContain('function_definition');
    });

    it('captures imports including from-imports', () => {
      expect(PYTHON_QUERIES).toContain('import_statement');
      expect(PYTHON_QUERIES).toContain('import_from_statement');
    });
  });

  describe('Java queries', () => {
    it('captures all major declaration types', () => {
      expect(JAVA_QUERIES).toContain('@definition.class');
      expect(JAVA_QUERIES).toContain('@definition.interface');
      expect(JAVA_QUERIES).toContain('@definition.enum');
      expect(JAVA_QUERIES).toContain('@definition.method');
      expect(JAVA_QUERIES).toContain('@definition.constructor');
      expect(JAVA_QUERIES).toContain('@definition.annotation');
    });

    it('captures method references as calls', () => {
      expect(JAVA_QUERIES).toContain('(method_reference) @call');
    });
  });

  describe('C queries', () => {
    it('captures function definitions', () => {
      expect(C_QUERIES).toContain('function_definition');
      expect(C_QUERIES).toContain('@definition.function');
    });

    it('captures struct, union, enum, typedef', () => {
      expect(C_QUERIES).toContain('@definition.struct');
      expect(C_QUERIES).toContain('@definition.union');
      expect(C_QUERIES).toContain('@definition.enum');
      expect(C_QUERIES).toContain('@definition.typedef');
    });

    it('captures macros', () => {
      expect(C_QUERIES).toContain('@definition.macro');
    });

    it('captures includes as imports', () => {
      expect(C_QUERIES).toContain('preproc_include');
    });
  });

  describe('Go queries', () => {
    it('captures function and method declarations', () => {
      expect(GO_QUERIES).toContain('function_declaration');
      expect(GO_QUERIES).toContain('method_declaration');
    });

    it('captures struct and interface types', () => {
      expect(GO_QUERIES).toContain('@definition.struct');
      expect(GO_QUERIES).toContain('@definition.interface');
    });

    it('captures import declarations', () => {
      expect(GO_QUERIES).toContain('import_declaration');
    });
  });

  describe('C++ queries', () => {
    it.each(['A', 'A::B', 'A::B::C::D::E'])('captures each method in %s exactly once', (ns) => {
      const owner = ns + '::Converter::';
      const definitions = [
        ['void ' + owner + 'save() {}', 'save'],
        ['int* ' + owner + 'ptr() { return nullptr; }', 'ptr'],
        ['int** ' + owner + 'table() { return nullptr; }', 'table'],
        ['int& ' + owner + 'ref() { static int n; return n; }', 'ref'],
        [owner + '~Converter() {}', '~Converter'],
        [owner + 'operator double() const { return 1; }', 'operator double() const'],
        ['int ' + owner + 'operator+(int n) { return n; }', 'operator+'],
      ];
      const source = [
        `namespace ${ns} { struct Converter {
          void save(); int* ptr(); int** table(); int& ref(); ~Converter();
          operator double() const; int operator+(int);
        }; }`,
        ...definitions.map(([text]) => text),
      ].join('\n');
      const language = Cpp as Parameters<Parser['setLanguage']>[0];
      const parser = new Parser();
      parser.setLanguage(language);
      const query = new Parser.Query(language, CPP_QUERIES);
      const methods = query
        .matches(parser.parse(source).rootNode)
        .map((match) => definitionCaptureMap(match, cppProvider))
        .filter((captures) => captures['definition.method']?.type === 'function_definition')
        .map((captures) => [captures['definition.method'].text, captures.name?.text]);
      // The grammar's operator_cast node spans the type, its parameter list and the qualifier.
      expect(methods).toEqual(definitions);
    });

    it('captures class, struct, namespace', () => {
      expect(CPP_QUERIES).toContain('@definition.class');
      expect(CPP_QUERIES).toContain('@definition.struct');
      expect(CPP_QUERIES).toContain('@definition.namespace');
    });

    it('captures templates', () => {
      expect(CPP_QUERIES).toContain('@definition.template');
      expect(CPP_QUERIES).toContain('template_declaration');
    });
  });

  describe('C# queries', () => {
    it('captures all major types', () => {
      expect(CSHARP_QUERIES).toContain('@definition.class');
      expect(CSHARP_QUERIES).toContain('@definition.interface');
      expect(CSHARP_QUERIES).toContain('@definition.struct');
      expect(CSHARP_QUERIES).toContain('@definition.enum');
      expect(CSHARP_QUERIES).toContain('@definition.record');
      expect(CSHARP_QUERIES).toContain('@definition.delegate');
    });

    it('captures namespace declarations', () => {
      expect(CSHARP_QUERIES).toContain('@definition.namespace');
    });

    it('captures constructor and property', () => {
      expect(CSHARP_QUERIES).toContain('@definition.constructor');
      expect(CSHARP_QUERIES).toContain('@definition.property');
    });
  });

  describe('Rust queries', () => {
    it('captures function items', () => {
      expect(RUST_QUERIES).toContain('function_item');
      expect(RUST_QUERIES).toContain('@definition.function');
    });

    it('captures struct, enum, trait, impl', () => {
      expect(RUST_QUERIES).toContain('@definition.struct');
      expect(RUST_QUERIES).toContain('@definition.enum');
      expect(RUST_QUERIES).toContain('@definition.trait');
      expect(RUST_QUERIES).toContain('@definition.impl');
    });

    it('captures module, const, static, macro', () => {
      expect(RUST_QUERIES).toContain('@definition.module');
      expect(RUST_QUERIES).toContain('@definition.const');
      expect(RUST_QUERIES).toContain('@definition.static');
      expect(RUST_QUERIES).toContain('@definition.macro');
    });
  });

  describe('PHP queries', () => {
    it('captures class, interface, trait, enum', () => {
      expect(PHP_QUERIES).toContain('@definition.class');
      expect(PHP_QUERIES).toContain('@definition.interface');
      expect(PHP_QUERIES).toContain('@definition.trait');
      expect(PHP_QUERIES).toContain('@definition.enum');
    });

    it('captures top-level function definitions', () => {
      expect(PHP_QUERIES).toContain('function_definition');
      expect(PHP_QUERIES).toContain('@definition.function');
    });

    it('captures method declarations', () => {
      expect(PHP_QUERIES).toContain('method_declaration');
      expect(PHP_QUERIES).toContain('@definition.method');
    });

    it('captures class properties', () => {
      expect(PHP_QUERIES).toContain('property_declaration');
      expect(PHP_QUERIES).toContain('@definition.property');
    });

    it('captures namespace definitions', () => {
      expect(PHP_QUERIES).toContain('namespace_definition');
      expect(PHP_QUERIES).toContain('@definition.namespace');
    });
  });

  describe('Swift queries', () => {
    it('captures class, struct, enum', () => {
      expect(SWIFT_QUERIES).toContain('@definition.class');
      expect(SWIFT_QUERIES).toContain('@definition.struct');
      expect(SWIFT_QUERIES).toContain('@definition.enum');
    });

    it('captures protocols as interfaces', () => {
      expect(SWIFT_QUERIES).toContain('protocol_declaration');
      expect(SWIFT_QUERIES).toContain('@definition.interface');
    });

    it('captures init declarations as constructors', () => {
      expect(SWIFT_QUERIES).toContain('init_declaration');
      expect(SWIFT_QUERIES).toContain('@definition.constructor');
    });

    it('captures function declarations', () => {
      expect(SWIFT_QUERIES).toContain('function_declaration');
      expect(SWIFT_QUERIES).toContain('@definition.function');
    });

    it('captures protocol method declarations', () => {
      expect(SWIFT_QUERIES).toContain('protocol_function_declaration');
      expect(SWIFT_QUERIES).toContain('@definition.method');
    });

    it('captures properties', () => {
      expect(SWIFT_QUERIES).toContain('property_declaration');
      expect(SWIFT_QUERIES).toContain('@definition.property');
    });

    it('captures type aliases', () => {
      expect(SWIFT_QUERIES).toContain('typealias_declaration');
      expect(SWIFT_QUERIES).toContain('@definition.type');
    });

    it('captures extensions as classes', () => {
      expect(SWIFT_QUERIES).toContain('"extension"');
    });

    it('captures actors as classes', () => {
      expect(SWIFT_QUERIES).toContain('"actor"');
    });
  });

  describe('Dart queries', () => {
    it('captures class, mixin, extension, enum declarations', () => {
      expect(DART_QUERIES).toContain('@definition.class');
      expect(DART_QUERIES).toContain('@definition.trait');
      expect(DART_QUERIES).toContain('@definition.enum');
    });

    it('captures top-level functions and methods', () => {
      expect(DART_QUERIES).toContain('@definition.function');
      expect(DART_QUERIES).toContain('@definition.method');
    });

    it('captures constructors including factory constructors', () => {
      expect(DART_QUERIES).toContain('@definition.constructor');
      expect(DART_QUERIES).toContain('factory_constructor_signature');
    });

    it('captures field declarations and getters/setters', () => {
      expect(DART_QUERIES).toContain('@definition.property');
      expect(DART_QUERIES).toContain('getter_signature');
      expect(DART_QUERIES).toContain('setter_signature');
    });

    it('captures import statements', () => {
      expect(DART_QUERIES).toContain('@import');
      expect(DART_QUERIES).toContain('library_import');
    });

    it('captures direct calls and method chains', () => {
      expect(DART_QUERIES).toContain('expression_statement');
      expect(DART_QUERIES).toContain('unconditional_assignable_selector');
      expect(DART_QUERIES).toContain('@call');
    });

    it('captures await expressions as calls', () => {
      expect(DART_QUERIES).toContain('await_expression');
    });

    it('captures named argument calls (widget children)', () => {
      expect(DART_QUERIES).toContain('named_argument');
    });

    it('captures list literal calls (widget children lists)', () => {
      expect(DART_QUERIES).toContain('list_literal');
    });

    it('captures cascade calls (obj..method())', () => {
      expect(DART_QUERIES).toContain('cascade_section');
    });

    it('captures arrow function body calls (=> expr)', () => {
      expect(DART_QUERIES).toContain('function_body "=>"');
    });

    it('captures lambda body calls (() => expr)', () => {
      expect(DART_QUERIES).toContain('function_expression_body');
    });
  });

  describe('Lua queries', () => {
    it('captures a bare middleclass local as a Class definition', async () => {
      if (!isLanguageAvailable(SupportedLanguages.Lua)) return;
      const parser = await createParserForLanguage(SupportedLanguages.Lua);
      const language = parser.getLanguage();
      const query = new Parser.Query(language, LUA_QUERIES);
      const source = 'local Foo = class("Foo")';
      const matches = query.matches(parser.parse(source).rootNode);

      expect(
        matches.some((match) =>
          match.captures.some(
            (capture) => capture.name === 'definition.class' && capture.node.text === source,
          ),
        ),
      ).toBe(true);
    });
  });

  // ---------------------------------------------------------------------------
  // Variable/constant declaration capture tests
  // ---------------------------------------------------------------------------

  describe('Variable/constant declaration captures', () => {
    it('TypeScript captures const/let as @definition.const', () => {
      expect(TYPESCRIPT_QUERIES).toContain('@definition.const');
      expect(TYPESCRIPT_QUERIES).toContain('lexical_declaration');
    });

    it('TypeScript captures var as @definition.variable', () => {
      expect(TYPESCRIPT_QUERIES).toContain('@definition.variable');
      expect(TYPESCRIPT_QUERIES).toContain('variable_declaration');
    });

    it('JavaScript captures const/let as @definition.const', () => {
      expect(JAVASCRIPT_QUERIES).toContain('@definition.const');
    });

    it('JavaScript captures var as @definition.variable', () => {
      expect(JAVASCRIPT_QUERIES).toContain('@definition.variable');
    });

    it('Python captures plain assignments as @definition.variable', () => {
      expect(PYTHON_QUERIES).toContain('@definition.variable');
    });

    it('Go captures const_declaration and var_declaration', () => {
      expect(GO_QUERIES).toContain('@definition.const');
      expect(GO_QUERIES).toContain('@definition.variable');
      expect(GO_QUERIES).toContain('short_var_declaration');
    });

    it('Java captures local_variable_declaration', () => {
      expect(JAVA_QUERIES).toContain('local_variable_declaration');
      expect(JAVA_QUERIES).toContain('@definition.variable');
    });

    it('C captures init_declarator as @definition.variable', () => {
      expect(C_QUERIES).toContain('init_declarator');
      expect(C_QUERIES).toContain('@definition.variable');
    });

    it('C++ captures init_declarator as @definition.variable', () => {
      expect(CPP_QUERIES).toContain('init_declarator');
      expect(CPP_QUERIES).toContain('@definition.variable');
    });

    it('C# captures local_declaration_statement', () => {
      expect(CSHARP_QUERIES).toContain('local_declaration_statement');
      expect(CSHARP_QUERIES).toContain('@definition.variable');
    });

    it('Rust retains const_item and static_item captures', () => {
      expect(RUST_QUERIES).toContain('@definition.const');
      expect(RUST_QUERIES).toContain('@definition.static');
    });

    it('PHP captures const_declaration', () => {
      expect(PHP_QUERIES).toContain('const_declaration');
      expect(PHP_QUERIES).toContain('@definition.const');
    });

    it('Ruby captures constant assignments', () => {
      expect(RUBY_QUERIES).toContain('@definition.const');
    });

    it('Dart captures declaration as @definition.variable', () => {
      expect(DART_QUERIES).toContain('(declaration');
      expect(DART_QUERIES).toContain('@definition.variable');
    });
  });
});
