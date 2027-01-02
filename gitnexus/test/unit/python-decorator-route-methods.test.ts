import Parser from 'tree-sitter';
import Python from 'tree-sitter-python';
import { describe, expect, it } from 'vitest';
import { PYTHON_QUERIES } from '../../src/core/ingestion/tree-sitter-queries.js';
import { pythonStringLiteral } from '../../src/core/ingestion/languages/python/string-literal.js';
import {
  normalizedPythonRoutes,
  pythonDecoratorRoutePath,
  pythonDecoratorRouteMethods,
} from '../../src/core/ingestion/languages/python/decorator-routes.js';

// #4873: `@app.route(path, methods=[...])` declares its verbs in an argument.

const parser = new Parser();
parser.setLanguage(Python);

const methodsOf = (decorator: string): readonly string[] | undefined => {
  const [node] = parser
    .parse(`${decorator}\ndef handler(): pass\n`)
    .rootNode.descendantsOfType('decorator');
  return pythonDecoratorRouteMethods(node);
};

describe('pythonDecoratorRouteMethods', () => {
  it.each([
    ['normalized attribute', '@app.ｒoute("/x", methods=["POST", "PUT"])', ['POST', 'PUT']],
    ['normalized keyword', '@app.route("/x", ｍethods=["POST", "PUT"])', ['POST', 'PUT']],
    ['one method', '@app.route("/x", methods=["POST"])', ['POST']],
    ['several methods', '@app.route("/x", methods=["GET", "POST"])', ['GET', 'POST']],
    ['a tuple', '@app.route("/x", methods=("PUT", "DELETE"))', ['PUT', 'DELETE']],
    ['a set', '@app.route("/x", methods={"PATCH"})', ['PATCH']],
    [
      'dictionary keys only',
      '@app.route("/x", methods={"post": "GET", "POST": x, "PUT": False})',
      ['POST', 'PUT'],
    ],
    [
      'a dictionary unpacked into a list',
      '@bp.route(PATH, methods=[*{"GET": 1, "POST": 2}, "get"])',
      ['GET', 'POST'],
    ],
    [
      'literal and unknown dictionary keys',
      '@app.route("/x", methods={**{"HEAD": 1}, verb: 2, **other, "PATCH": 3})',
      ['HEAD', '*', 'PATCH'],
    ],
    ['lower case and repeats', "@app.route('/x', methods=['post', 'POST'])", ['POST']],
    ['another argument first', '@app.route("/x", endpoint="e", methods=["POST"])', ['POST']],
    ['a comment in the list', '@app.route("/x", methods=[\n  # write\n  "POST",\n])', ['POST']],
    [
      'one explicit line continuation between entries',
      '@app.route("/x", methods=["GET", \\\n "POST"])',
      ['GET', 'POST'],
    ],
    [
      'one explicit line continuation between lists',
      '@app.route("/x", methods=["GET"] \\\n + ["POST"])',
      ['GET', 'POST'],
    ],
    ['a blueprint receiver', '@users.route("/x", methods=["POST"])', ['POST']],
    ['methods next to unpacked options', '@app.route("/x", methods=["POST"], **opts)', ['POST']],
    [
      'a method the graph cannot name',
      '@app.route("/x", methods=["GET", "PROPFIND"])',
      ['GET', '*'],
    ],
    [
      'methods around a variable',
      '@app.route("/x", methods=["GET", EXTRA, "POST"])',
      ['GET', '*', 'POST'],
    ],
    [
      'literal options with repeated verbs',
      '@app.route("/form", **{"methods": ["GET", "POST", "get"]})',
      ['GET', 'POST'],
    ],
    [
      'nested options with a mixed tuple',
      '@users.route(rule=PATH, **({"endpoint": label, **{"methods": ("PATCH", OTHER)}}))',
      ['PATCH', '*'],
    ],
    [
      'the last value of a dictionary key',
      '@app.route("/x", **{"methods": ["GET"], **opts, ("meth" "ods"): {"PUT"}})',
      ['PUT'],
    ],
    [
      'known methods in separate keyword expansions',
      '@app.route("/x", **{"methods": ["DELETE"]}, **other)',
      ['DELETE'],
    ],
    ['a parenthesized list', '@app.route("/x", methods=(["POST"]))', ['POST']],
    ['a parenthesized entry', '@app.route("/x", methods=[("POST"), "GET"])', ['POST', 'GET']],
    [
      'a comment in a parenthesized entry',
      '@app.route("/x", methods=[( # write\n "POST")])',
      ['POST'],
    ],
    [
      'a comment in a parenthesized list',
      '@app.route("/x", methods=( # write\n ["POST"]))',
      ['POST'],
    ],
    [
      'a comment between joined lists',
      '@app.route("/x", methods=(["GET"] # read\n + ["POST"]))',
      ['GET', 'POST'],
    ],
    ['a repeated list', '@app.route("/x", methods=["POST", "PUT"] * 2)', ['POST', 'PUT']],
    ['a repeated tuple', '@bp.route(PATH, methods=(2) * ("get", OTHER, "GET"))', ['GET', '*']],
    [
      'repeated joined lists',
      '@app.route("/bulk", methods=(["POST"] + ["PUT"]) * 2)',
      ['POST', 'PUT'],
    ],
    [
      'repeated joined tuples',
      '@bp.route(PATH, methods=2 * (("put",) + ("PATCH",)))',
      ['PUT', 'PATCH'],
    ],
    ['nested list repeats', '@app.route("/x", methods=3 * (["GET"] * 2))', ['GET']],
    ['nested tuple repeats', '@bp.route(PATH, methods=("POST",) * 2 * 3)', ['POST']],
    ['mixed repetitions', '@app.route("/x", methods=(["GET"] * 0 + 2 * ["POST"]) * 3)', ['POST']],
    ['zero joined lists', '@app.route("/x", methods=["POST"] + (["GET"] + ["PUT"]) * 0)', ['POST']],
    [
      'zero joined tuples',
      '@bp.route(PATH, methods=0 * (("GET",) + ("PUT",)) + ("POST",))',
      ['POST'],
    ],
    [
      'a repeated spread',
      '@bp.route(PATH, methods=[*(2 * (["PUT"] + [VERB])), "put"])',
      ['PUT', '*'],
    ],
    ['a repeated dynamic join', '@bp.route(PATH, methods=(("POST",) + EXTRA) * 2)', ['POST', '*']],
    ['a large count', '@app.route("/x", methods=(["GET"] + ["get"]) * 999_999_999)', ['GET']],
    ['joined zero repeats', '@app.route("/x", methods=["POST"] + ["DELETE"] * 0)', ['POST']],
    ['leading zero repeats', '@bp.route(PATH, methods=(0) * ("GET",) + ("POST",))', ['POST']],
    ['unpacked zero repeats', '@app.route("/x", methods=[*([VERB] * 0), "PUT"])', ['PUT']],
    ['unknown repeat count', '@app.route("/x", methods=["POST"] + ["GET"] * n)', ['POST', '*']],
    ['joined lists', '@app.route("/x", methods=["GET"] + ["PUT", "POST"])', ['GET', 'PUT', 'POST']],
    ['a list joined to a variable', '@app.route("/x", methods=["GET"] + EXTRA)', ['GET', '*']],
    [
      'unpacked literals and variables',
      '@app.route("/x", methods=[*("POST", "get"), *EXTRA, *["post", "PUT"]])',
      ['POST', 'GET', '*', 'PUT'],
    ],
    [
      'unpacked literals in a tuple',
      '@bp.route(PATH, methods=(*{"PATCH"}, "PUT", *()))',
      ['PATCH', 'PUT'],
    ],
    [
      'a set union with an unknown operand',
      '@bp.route(PATH, methods=({"HEAD"} | MORE | {"OPTIONS", "head"}))',
      ['HEAD', '*', 'OPTIONS'],
    ],
    [
      'wildcards and unknown verbs only once',
      '@app.route("/x", methods=["*", "PROPFIND", VERB, "*", "TRACE", "connect"])',
      ['*', 'TRACE', 'CONNECT'],
    ],
    [
      'adjacent literals and escapes',
      String.raw`@app.route("/x", methods=["P" "OST", "\x47ET"])`,
      ['POST', 'GET'],
    ],
    [
      'a None operand without inventing GET',
      '@app.route("/x", methods=None + ["POST"])',
      ['*', 'POST'],
    ],
    ['methods after an unpacked list', '@app.route("/x", methods=[*BASE, "POST"])', ['*', 'POST']],
  ])('reads %s', (_name, decorator, expected) => {
    expect(methodsOf(decorator)).toEqual(expected);
  });

  it.each([
    ['a literal key', '@app.route("/x", **{"ｍethods": ["POST"]})'],
    ['no methods argument', '@app.route("/x")'],
    ['empty options', '@app.route("/plain", **{})'],
    ['unrelated options', '@app.route("/x", **{"endpoint": name}, **{"strict_slashes": False})'],
    ['unpacked None', '@app.route("/x", **{"methods": (None)})'],
    ['methods=None', '@app.route("/x", methods=None)'],
    ['methods=(None)', '@app.route("/x", methods=(None))'],
  ])('defaults to GET with %s', (_name, decorator) => {
    expect(methodsOf(decorator)).toEqual(['GET']);
  });

  it.each([
    ['a variable', '@app.route("/x", methods=ALLOWED)'],
    ['a list of variables', '@app.route("/x", methods=[FIRST, SECOND])'],
    ['zero repetitions', '@app.route("/x", methods=["POST"] * 0)'],
    ['a computed repeat count', '@bp.route(PATH, methods=(["POST"] + ["PUT"]) * (1 + 1))'],
    ['a repeated union', '@bp.route(PATH, methods=({"POST"} | {"PUT"}) * 2)'],
    ['a repeated dictionary', '@bp.route(PATH, methods={"POST": 1} * 2)'],
    ['a repeated joined string', '@bp.route(PATH, methods=("PO" + "ST") * 2)'],
    ['another operator', '@app.route("/x", methods=["POST"] * count)'],
    ['a conditional', '@app.route("/x", methods=["POST"] if writable else ["GET"])'],
    ['joined strings in the list', '@app.route("/x", methods=["GET" + "POST"])'],
    ['joined strings', '@app.route("/x", methods="GET" + "POST")'],
    ['an f-string', '@app.route("/x", methods=[f"{verb}"])'],
    ['padded verb names', '@app.route("/x", methods=[" GET", "POST "])'],
    ['an unpacked string', '@app.route("/x", methods=[*"GET"])'],
    ['non-string entries', '@app.route("/x", methods=[None, ["POST"]])'],
    ['an empty list', '@app.route("/x", methods=[])'],
    ['an empty dictionary', '@app.route("/x", methods={})'],
    ['a dictionary used as one entry', '@app.route("/x", methods=[{"POST": 1}])'],
    ['unpacked options', '@app.route("/x", **options)'],
    ['an unknown key', '@app.route("/x", **{key: ["PUT"]})'],
    ['unpacked dynamic methods', '@app.route("/x", **{"methods": verbs})'],
    ['a possible override', '@app.route("/x", **{"methods": ["POST"], **options})'],
    ['an unknown expansion beside an empty one', '@app.route("/x", **options, **{})'],
  ])('does not guess a method for %s', (_name, decorator) => {
    expect(methodsOf(decorator)).toEqual(['*']);
  });

  it.each([
    '@app.post("/x")',
    '@router.get("/x")',
    '@app.put("/x")',
    '@bp.patch("/x")',
    '@router.delete("/x")',
    '@app.tool()',
    '@route',
    '@app.route',
  ])('leaves %s to the decorator name', (decorator) => {
    expect(methodsOf(decorator)).toBeUndefined();
  });

  it.each([
    [
      'an api_route method list',
      '@router.api_route("/x", methods=["POST", "PUT"])',
      ['POST', 'PUT'],
    ],
    ['an api_route without methods', '@router.api_route("/x")', ['GET']],
    [
      'api_route literal unpacked methods',
      '@router.api_route("/x", **{"methods": ["POST"]})',
      ['POST'],
    ],
    ['api_route unknown unpacked options', '@router.api_route("/x", **options)', ['*']],
    [
      'api_route prefixed and triple-quoted methods',
      "@router.api_route('/x', methods=[r'POST', '''PUT'''])",
      ['POST', 'PUT'],
    ],
    [
      'a normalized api_route attribute',
      '@router.ａｐｉ_ｒｏｕｔｅ("/x", methods=["DELETE"])',
      ['DELETE'],
    ],
  ])('reads %s', (_name, decorator, expected) => {
    expect(methodsOf(decorator)).toEqual(expected);
  });
});

describe('Python route receivers', () => {
  it.each(['', '()', '(object)'])('excludes plain Docs%s for both path forms', (bases) => {
    const setup = `class Docs${bases}:
    def route(self, rule, methods): return lambda fn: fn
docs = Docs()`;
    for (const path of ['"/pay"', 'rule="/pay"']) {
      expect(methodsOf(`${setup}\n@docs.route(${path}, methods=["DELETE"])`)).toEqual([]);
    }
  });

  it.each([
    'from flask import Flask as App\napp = App(__name__)',
    'from flask import Blueprint as App\napp = App("bp", __name__)',
    'from fastapi import FastAPI as App\napp = App()',
    'app = App()\nfrom project import router as app',
    'app = App()\napp = create_app()',
  ])('respects a later binding in %s', (binding) => {
    const setup = `class App:
    def route(self, rule, methods): return lambda fn: fn
${binding}`;
    for (const path of ['"/pay"', 'rule="/pay"']) {
      expect(methodsOf(`${setup}\n@app.route(${path}, methods=["GET", "POST"])`)).toEqual([
        'GET',
        'POST',
      ]);
    }
  });
});

describe('local route decorators', () => {
  const identity = 'def route(self, rule, **opts): return lambda fn: fn';
  const forward = 'def route(self, rule, **opts): return app.route(rule, **opts)';

  it('ignores a local stub with no registration', () => {
    const setup = 'class Stub:\n    def route(self, **opts): pass\nstub = Stub()';
    expect(methodsOf(`${setup}\n@stub.route(rule="/x")`)).toEqual([]);
  });

  it.each(['docs', 'Docs', 'Base'])('keeps a route replaced on %s', (target) => {
    const setup = `class Base:
    ${identity}
class Docs(Base): pass
docs = Docs()`;
    for (const write of [
      `${target}.route = app.route`,
      `setattr(${target}, "route", app.route)`,
      `builtins.setattr(${target}, "route", app.route)`,
      `alias = ${target}\nsetattr(alias, "route", app.route)`,
      `from builtins import setattr as install\ninstall(${target}, "route", app.route)`,
      `import builtins as bi\nbi.setattr(${target}, "route", app.route)`,
      `change = setattr\nchange(${target}, "route", app.route)`,
      `import builtins as bi\nchange = (bi.setattr)\nchange(${target}, "route", app.route)`,
    ]) {
      const code = `${setup}\n${write}\n@docs.route`;
      expect(methodsOf(`${code}("/x")`)).toEqual(['GET']);
      expect(methodsOf(`${code}(rule=PATH, methods=["POST", "PATCH"])`)).toEqual(['POST', 'PATCH']);
    }
  });

  it.each([
    'getattr',
    'from builtins import getattr as read\nread',
    'from builtins import setattr as change\nchange = getattr\nchange',
    'import other as bi\nbi.setattr',
  ])('ignores a call without a known setter binding in %s', (callee) => {
    const setup = `class Docs:
    ${identity}
docs = Docs()
${callee}(docs, "route", app.route)`;
    expect(methodsOf(`${setup}\n@docs.route("/pay", methods=["DELETE"])`)).toEqual([]);
  });

  it.each([
    'alias = docs',
    'Docs = Docs()\nalias = Docs',
    'alias = saved = docs',
    'Docs = alias = Docs()',
    'Factory = Docs\ndocs = Factory()\nalias = docs',
    'Factory = (Docs)\nDocs = Flask\nalias = Factory()',
    'Factory = Docs\nalias = Factory()\nFactory = app\nFactory.route = other',
    'alias = docs\nalias.route: object',
    'alias = docs\nfrom project import docs\ndocs.route = app.route',
    'alias = (docs)\ndocs = app',
    'alias = docs\ndocs = Docs()\ndocs.__dict__["route"] = app.route',
    'alias = docs\nalias.__dict__["label"] = app.route',
    'alias = docs\nvars(alias).update(label=app.route)',
    'alias = docs\ndef vars(obj): return {}\nvars(alias).update(route=app.route)',
    'alias = docs\nalias.__dict__.update(label=app.route)',
    'alias = docs\ndocs.__dict__.update({"title": app.route})',
    'alias = docs\nother.__dict__.update(route=app.route)',
    'alias = docs\ndocs.__dict__ |= {"label": app.route}',
    'alias = docs\nmetadata["route"] = app.route',
    'alias = docs\nother.route, docs.application = app.route, app',
    'alias = docs\ncache[docs.route], docs.application = app.route, app',
    'alias = docs\ndocs.route, docs.application = app.route, app\ndel docs.route',
    'alias = docs\ndocs.__dict__["route",] = app.route',
  ])('excludes a local identity through a receiver alias in %s', (bindings) => {
    const setup = `class Docs:
    ${identity}
docs = Docs()
${bindings}`;
    expect(methodsOf(`${setup}\n@alias.route(rule="/pay", methods=["DELETE"])`)).toEqual([]);
    expect(methodsOf(`${setup}\n@alias.route("/pay")`)).toEqual([]);
  });

  it.each([
    ['docs.__dict__["route"] = app.route', 'docs'],
    ['alias.__dict__["route"] = app.route', 'docs'],
    ['vars(docs).update(route=app.route)', 'docs'],
    ['vars(alias)["route"] = app.route', 'docs'],
    ['docs.__dict__.update(route=app.route)', 'docs'],
    ['alias.__dict__.update({"route": app.route})', 'docs'],
    ['docs.__dict__.update(**{"route": app.route})', 'alias'],
    ['docs.__dict__.update(options)', 'docs'],
    ['docs.__dict__ |= {"route": app.route}', 'docs'],
    ['docs.__dict__ = {"route": app.route}', 'alias'],
    ['alias.__dict__[key] = app.route', 'docs'],
    ['setattr(docs, key, app.route)', 'alias'],
    ['((alias).__dict__)[("ro" "ute")] = app.route', 'docs'],
    ['docs.route = app.route', 'alias'],
    ['docs.route, docs.application = app.route, app', 'alias'],
    ['[docs.app, (alias.title, alias.route)] = [app, ("docs", app.route)]', 'docs'],
    ['(other.route, docs.route) = (app.route, app.route)', 'docs'],
    ['alias.app, docs.__dict__["route"] = app, app.route', 'docs'],
    ['docs: object\ndocs.route = app.route', 'docs'],
    ['alias: object\nalias.__dict__["route"] = app.route', 'docs'],
    ['Docs: type\nsetattr(Docs, "route", app.route)', 'alias'],
    ['Factory = Docs\nFactory.route = app.route', 'docs'],
    ['Factory = Docs\nalias = Factory()\nFactory = app\nalias.route = app.route', 'alias'],
    ['setattr(alias, "route", app.route)', 'docs'],
    ['alias = app', 'alias'],
  ])('keeps a registration after %s', (write, receiver) => {
    const setup = `class Docs:
    ${identity}
docs = Docs()
alias = docs
${write}`;
    expect(methodsOf(`${setup}\n@${receiver}.route("/pay", methods=["POST", "PATCH"])`)).toEqual([
      'POST',
      'PATCH',
    ]);
    expect(methodsOf(`${setup}\n@alias.route(rule=PATH)`)).toEqual(['GET']);
  });

  it.each([
    ['docs.bind(app)', ['GET', 'POST']],
    ['(docs.bind(bp))', ['GET', 'POST']],
    ['not (docs.bind(app))', ['GET', 'POST']],
    ['docs.bind(app) is True', ['GET', 'POST']],
    ['True is (docs.bind(app))', ['GET', 'POST']],
    ['not (docs.bind(app) is None)', ['GET', 'POST']],
    ['docs.bind(app) is True is True', ['GET', 'POST']],
    ['True is docs.bind(app) is True', ['GET', 'POST']],
    ['False is True is docs.bind(app)', []],
    ['flag and docs.bind(app) is True', ['GET', 'POST']],
    ['flag and (other and docs.bind(app))', ['GET', 'POST']],
    ['False or (flag and docs.bind(app))', ['GET', 'POST']],
    ['not (flag or not docs.bind(app))', ['GET', 'POST']],
    ['flag or docs.bind(app)', []],
    ['(flag and docs.bind(app)) or other', []],
    ['flag and (False and docs.bind(app))', []],
    ['False and (flag and docs.bind(app))', []],
    ['True or docs.bind(app) is None', []],
    ['True if flag else docs.bind(app) is None', []],
    ['(True or docs.bind(app)) is True', []],
    ['not (False and docs.bind(app))', []],
    ['False and docs.bind(app)', []],
  ])('checks a setter in the condition %s before the decorated branch', (condition, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
    def bind(self, application):
        self.route = application.route
        return True
docs = Docs()
if ${condition}:
    @docs.route("/pay", methods=["GET", "POST"])
    def pay(): pass
`);
    const [route] = tree.rootNode.descendantsOfType('decorator');
    expect(pythonDecoratorRouteMethods(route)).toEqual(expected);
  });

  it.each([
    ['and', 'True', ['POST'], []],
    ['or', 'False', [], ['PUT']],
  ])('only applies a setter in %s to the branch that requires it', (op, value, yes, no) => {
    const tree = parser.parse(`class Docs:
    ${identity}
    def bind(self, app):
        self.route = app.route
        return ${value}
docs = Docs()
if flag ${op} docs.bind(app):
    @docs.route("/yes", methods=["POST"])
    def yes(): pass
else:
    @docs.route("/no", methods=["PUT"])
    def no(): pass
@docs.route("/later")
def later(): pass
`);
    expect(tree.rootNode.hasError).toBe(false);
    const [consequence, alternative, later] = tree.rootNode.descendantsOfType('decorator');
    expect(pythonDecoratorRouteMethods(later)).toEqual([]);
    expect(pythonDecoratorRouteMethods(alternative)).toEqual(no);
    expect(pythonDecoratorRouteMethods(consequence)).toEqual(yes);
  });

  it.each([
    ['staticmethod', '()', []],
    ['classmethod', '(cls)', []],
    ['unknown', '()', ['DELETE']],
  ])('checks an unrelated @%s method beside an identity route', (wrapper, params, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
    @${wrapper}
    def title${params}: return "Documentation"
docs = Docs()
@docs.route(rule="/pay", methods=["DELETE"])
@app.route("/pay", methods=["POST", "PUT"])
def pay(): pass
`);
    const [, metadata, route] = tree.rootNode.descendantsOfType('decorator');
    expect(pythonDecoratorRouteMethods(metadata)).toEqual(expected);
    expect(pythonDecoratorRouteMethods(route)).toEqual(['POST', 'PUT']);
  });

  it.each([
    [identity, forward, ['DELETE']],
    [forward, identity, []],
  ])('looks up the base after deleting the override %s', (override, base, expected) => {
    const setup = `class Base:
    ${base}
class Docs(Base):
    ${override}
docs = Docs()
del Docs.route`;
    expect(methodsOf(`${setup}\n@docs.route(rule="/save", methods=["DELETE"])`)).toEqual(expected);
  });

  it.each([
    ['', '', []],
    ['    docs = app\n', '', ['DELETE']],
    ['    docs.route = app.route\n', '', ['DELETE']],
    ['', '    docs = app', []],
    ['', 'docs = app', []],
    ['', 'docs.route = app.route', []],
  ])('looks up class decorators in execution order (%s, %s)', (before, after, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
docs = Docs()
class Views:
${before}    @docs.route(rule="/pay", methods=["DELETE"])
    @app.route("/pay", methods=["POST", "PUT"])
    def pay(): pass
${after}
`);
    expect(tree.rootNode.hasError).toBe(false);
    expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual([
      expected,
      ['POST', 'PUT'],
    ]);
  });

  const liveOnly = [['POST', 'PUT'], []];
  const both = [['POST', 'PUT'], ['DELETE']];
  it.each([
    ['initialize()', 'app', ['POST', 'PUT']],
    ['run = initialize\nrun()', 'app', ['POST', 'PUT']],
    ['initialize()\nalias = app', 'alias', ['POST', 'PUT']],
    ['alias = app\ninitialize()', 'alias', []],
    ['initialize()\napp = Docs()', 'app', []],
    ['applications = [initialize()]', 'app', ['POST', 'PUT']],
    ['applications = (other, initialize())', 'app', ['POST', 'PUT']],
    ['applications = other, initialize()', 'app', ['POST', 'PUT']],
    ['applications = {initialize()}', 'app', ['POST', 'PUT']],
    ['applications = {initialize(): 1}', 'app', ['POST', 'PUT']],
    ['applications = {**{"app": [*[initialize()]]}}', 'app', ['POST', 'PUT']],
    ['def run(): return {"app": (initialize(),)}\nrun()', 'app', ['POST', 'PUT']],
    ['def run(): return [False and initialize()]\nrun()', 'app', []],
    ['applications = [lambda: initialize()]', 'app', []],
    ['applications = (initialize() for _ in items)', 'app', []],
    ['applications = [initialize() for _ in ()]', 'app', []],
    ['False and initialize()', 'app', []],
    ['def later(): initialize()', 'app', []],
    ['def local(): app = Flask(__name__)\nlocal()', 'app', []],
  ])('checks the receiver binding after %s', (action, receiver, expected) => {
    const setup = `class Docs:
    ${identity}
app = Docs()
def initialize():
    global app
    app = Flask(__name__)
${action}`;
    expect(methodsOf(`${setup}\n@${receiver}.route("/save", methods=["POST", "PUT"])`)).toEqual(
      expected,
    );
  });

  it.each([
    ['with initialize().app_context(): pass', ['POST', 'PUT']],
    ['with other(), initialize().app_context() as ctx: pass', ['POST', 'PUT']],
    ['def run():\n    with initialize().app_context() as ctx: pass\nrun()', ['POST', 'PUT']],
    ['def later():\n    with initialize().app_context(): pass', []],
    ['with nullcontext(True or initialize()): pass', []],
  ])('checks a receiver initialized by the context expression in %s', (action, expected) => {
    const setup = `class Stub:
    ${identity}
app = Stub()
def initialize():
    global app
    app = Flask(__name__)
    return app
${action}`;
    expect(methodsOf(`${setup}\n@app.route("/pay", methods=["POST", "PUT"])`)).toEqual(expected);
  });

  it.each([
    ['False and setattr(docs, "route", app.route)', []],
    ['True or builtins.setattr(docs, "route", app.route)', []],
    ['False and vars(docs).update(route=app.route)', []],
    ['True or (True and attach(docs))', []],
    ['(False) or attach(docs)', ['DELETE']],
    ['True and setattr(docs, "route", app.route)', ['DELETE']],
    ['with nullcontext(attach(docs)) as ctx: pass', ['DELETE']],
    ['with nullcontext(True or setattr(docs, "route", app.route)): pass', []],
    ['def run(): return True and attach(docs)\nrun()', ['DELETE']],
    [
      'def run():\n    with nullcontext(setattr(docs, "route", app.route)): pass\nrun()',
      ['DELETE'],
    ],
  ])('checks whether the route setter runs in %s', (action, expected) => {
    const setup = `class Docs:
    ${identity}
docs = Docs()
def attach(target): target.route = app.route
${action}`;
    expect(methodsOf(`${setup}\n@docs.route(rule="/pay", methods=["DELETE"])`)).toEqual(expected);
  });

  it.each([
    ['global', []],
    ['nonlocal', ['POST']],
  ])('respects a %s declaration in a nested initializer', (scope, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
def register():
    app = Docs()
    def initialize():
        ${scope} app
        app = Flask(__name__)
    initialize()
    @app.route("/live", methods=["POST"])
    def live(): pass
`);
    expect(pythonDecoratorRouteMethods(tree.rootNode.descendantsOfType('decorator')[0])).toEqual(
      expected,
    );
  });

  it.each([
    ['app, config = Flask(__name__), {}', ['GET', 'POST']],
    ['[config, (app, *rest)] = {}, (Flask(__name__),)', ['GET', 'POST']],
    ['if enabled: (config, app) = {}, Flask(__name__)', ['GET', 'POST']],
    ['options[app], config = 0, {}', []],
    ['app.title, config = "docs", {}', []],
  ])('distinguishes a global binding from a read in %s', (assignment, expected) => {
    const setup = `class Docs:
    ${identity}
app = Docs()
saved = app
def initialize():
    global app
    ${assignment}
initialize()`;
    expect(methodsOf(`${setup}\n@app.route("/pay", methods=["GET", "POST"])`)).toEqual(expected);
    expect(methodsOf(`${setup}\n@saved.route("/pay")`)).toEqual([]);
  });

  it.each([
    ['initialize()', 'Factory', ['GET', 'POST']],
    ['initialize()\nCurrent = Factory', 'Current', ['GET', 'POST']],
    ['Saved = Factory\ninitialize()', 'Saved', []],
    ['def later(): initialize()', 'Factory', []],
  ])('checks the constructor binding at construction after %s', (action, factory, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
Factory = Docs
docs = Factory()
def initialize():
    global Factory
    Factory = Flask
${action}
app = ${factory}(__name__)
@docs.route(rule="/pay", methods=["DELETE"])
@app.route("/pay", methods=["GET", "POST"])
def pay(): pass
`);
    expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual([
      [],
      expected,
    ]);
  });

  it('tracks both a nonlocal name and a route attribute in one pattern', () => {
    const tree = parser.parse(`class Docs:
    ${identity}
def register():
    app = Docs()
    docs = Docs()
    def initialize(target):
        nonlocal app
        [app, (target.route,)] = live, (live.route,)
    initialize(docs)
    @app.route("/pay", methods=["POST"])
    @docs.route("/submit", methods=["PUT"])
    def handle(): pass
`);
    expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual([
      ['POST'],
      ['PUT'],
    ]);
  });

  it.each([
    ['target.route = app.route', ['POST', 'PUT']],
    ['with another(): setattr(target, "route", app.route)', ['POST', 'PUT']],
    ['if enabled: target.route = app.route', ['POST', 'PUT']],
    ['def later(): target.route = app.route', []],
    ['return\n        target.route = app.route', []],
    ['target.route: object', []],
  ])('checks a setter inside a context manager for %s', (statement, expected) => {
    const setup = `class Docs:
    ${identity}
docs = Docs()
def install(target):
    with app.app_context():
        ${statement}
install(docs)`;
    expect(methodsOf(`${setup}\n@docs.route("/submit", methods=["POST", "PUT"])`)).toEqual(
      expected,
    );
  });

  it.each([
    ['docs.bind(app).configure()', ['POST', 'PATCH']],
    ['result = (docs.bind(app)).configure()', ['POST', 'PATCH']],
    ['def run(x): x.bind(app).configure()\nrun(docs)', ['POST', 'PATCH']],
    ['other.bind(app).configure()', []],
    ['False and docs.bind(app).configure()', []],
    ['later = lambda: docs.bind(app).configure()', []],
    ['def run(): docs.bind(app).configure()', []],
  ])('checks the eager receiver of %s', (action, expected) => {
    const setup = `class Docs:
    ${identity}
    def bind(self, application):
        self.route = application.route
        return self
    def configure(self): pass
docs = Docs()
other = Docs()
${action}`;
    expect(methodsOf(`${setup}\n@docs.route("/live", methods=["POST", "PATCH"])`)).toEqual(
      expected,
    );
  });

  it.each([
    'live.bind(app)',
    'install = live.bind\ninstall(app)',
    'def install(target): target.bind(app)\ninstall(live)',
  ])('keeps the construction class through a factory rebind for %s', (action) => {
    const tree = parser.parse(`class Live:
    ${identity}
    @classmethod
    def bind(cls, application): cls.route = staticmethod(application.route)
class Notes:
    ${identity}
Factory = Live
live = Factory()
Factory = Notes
notes = Factory()
${action}
@live.route("/pay", methods=["POST", "PUT"])
def pay(): pass
@notes.route(rule="/metadata", methods=["DELETE"])
def metadata(): pass
`);
    expect(tree.rootNode.hasError).toBe(false);
    expect(
      tree.rootNode.descendantsOfType('decorator').slice(1).map(pythonDecoratorRouteMethods),
    ).toEqual(liveOnly);
  });

  const undo = 'live.route = app.route\ndef undo(): del live.route';
  it.each([
    [undo, 'undo()', []],
    [undo, 'if False: undo()', ['GET', 'POST']],
    [undo, 'if live: return\n    undo()', ['GET', 'POST']],
    ['def undo(): live.route = app.route', 'undo()', ['GET', 'POST']],
    [
      'live.route = decoy.route = app.route\ndef undo(live): del live.route',
      'undo(live)',
      ['GET', 'POST'],
    ],
    ['live.route = app.route\ndef undo(target=live): del target.route', 'undo()', []],
    ['live.route = app.route\nundo = live.clear', 'undo()', []],
  ])('checks the delegated route change in %s via %s', (helper, action, expected) => {
    const setup = `class Docs:
    ${identity}
    def clear(self): del self.route
live = Docs()
decoy = Docs()
${helper}
def enable(live):
    ${action}
enable(decoy)`;
    expect(methodsOf(`${setup}\n@live.route("/pay", methods=["GET", "POST"])`)).toEqual(expected);
  });

  const capture = 'selected = live\ndef attach(target=selected): target.route = app.route';
  const bound = 'selected = live\nsaved = selected.bind\nselected = decoy';
  const delegate = 'def enable(target): attach(target)';
  const attach = 'def attach(target): target.route = app.route';
  const override = 'live.route = app.route\ndecoy.__dict__["route"] = app.route';
  const clear = 'def clear(x): undo(x)\nclear(decoy)';
  const noop = 'def attach(target): pass';
  const redirect = `${override}\n${noop}
def restore(target): target.route = app.route
def undo(x): del x.route; attach(x)`;

  it.each([
    ['def bind(self, app): live.route = app.route\nDocs.bind = bind\ndecoy.bind(app)', liveOnly],
    ['def bind(self, app): pass\nsetattr(Docs, "bind", bind)\nlive.bind(app)', [[], []]],
    ['def bind(self, app): self.route = app.route\nDocs.bind = bind\nlive.bind(app)', liveOnly],
    ['decoy.bind = live.bind\nDocs.bind = decoy.bind\ndecoy.bind(app)', liveOnly],
    ['saved = live.bind\nDocs.bind = decoy.bind\nsaved(app)', liveOnly],
    [`${bound}\ndef enable(): saved(app)\nenable()`, liveOnly],
    [`${bound}\ndef enable(selected): saved(app)\nenable(decoy)`, liveOnly],
    [`${bound}\ndef enable(): alias = saved; alias(app)\nenable()`, liveOnly],
    [`${bound}\nlive.bind = decoy.bind\ndef enable(): saved(app)\nenable()`, liveOnly],
    [`${bound}\nother = selected.bind\ndef enable(): saved(app); other(app)\nenable()`, both],
    [`${bound}\ndef enable(): selected.bind(app)\nenable()`, [[], ['DELETE']]],
    ['Docs.bind = live.bind\ndecoy.bind(app)', liveOnly],
    ['def enable(target): target.bind(app)\nenable(live)', liveOnly],
    ['def enable(target): target.bind(app)\nenable(live)\nenable(decoy)', both],
    ['def enable(other, target): target.bind(app)\nenable(decoy, live)', liveOnly],
    ['def enable(*, target: Docs): target.bind(app)\nenable(target=live)', liveOnly],
    ['def enable(target=live): target.bind(app)\nenable()', liveOnly],
    ['def enable(target): target = decoy; target.bind(app)\nenable(live)', [[], ['DELETE']]],
    ['decoy.bind = live.bind\ndef enable(target): target.bind(app)\nenable(decoy)', liveOnly],
    [
      'def enable(target): target.bind(app)\nenable(live)\nDocs.bind = lambda self, app: None\nenable(decoy)',
      liveOnly,
    ],
    ['ready = live.bind(app) and True', liveOnly],
    ['live.bind(app) or True', liveOnly],
    ['(live.bind(app) and False) and decoy.bind(app)', liveOnly],
    ['def enable(): return live.bind(app) and True\nenable()', liveOnly],
    ['def enable(): return True or live.bind(app)\nenable()', [[], []]],
    [`${capture}\ndef enable(): attach()\nselected = decoy\nenable()`, liveOnly],
    [`${capture}\ndef enable(selected): attach()\nenable(decoy)`, liveOnly],
    [`${capture}\ndef enable(): attach(decoy)\nenable()`, [[], ['DELETE']]],
    [
      `${capture}
selected = decoy
def second(target=selected): target.route = app.route
def enable(): attach(); second()
enable()`,
      both,
    ],
    ['def enable(): target.bind(app)\ntarget = live\nenable()', liveOnly],
    ['def enable(): x = target; x.bind(app)\ntarget = live\nenable()', liveOnly],
    ['def enable(target): target.bind(app)\ntarget = decoy\nenable(live)', liveOnly],
    ['def enable(): target.bind(app)\ntarget = live\nenable()\ntarget = decoy', liveOnly],
    ['def enable(): target.bind(app)\ntarget = live\nenable()\ntarget = decoy\nenable()', both],
    [`${attach}\ndef enable(x): attach(x); del x.route\nenable(live)`, [[], []]],
    [`${attach}\ndef enable(x): y = x; attach(y); delattr(x, "route")\nenable(live)`, [[], []]],
    [`${attach}\ndef enable(x, y): attach(x); del y.route\nenable(live, live)`, [[], []]],
    [`${attach}\nattach(live)\ndef enable(x): del x.route; attach(x)\nenable(live)`, liveOnly],
    [`${attach}\ndef enable(x): attach(x); del x.route; attach(x)\nenable(live)`, liveOnly],
    [
      `${attach}\ndef enable(x, y): attach(x); del y.route; attach(x)\nenable(live, live)`,
      liveOnly,
    ],
    [
      `${attach}\nalias = live\ndef enable(): attach(live); del alias.route; attach(live)\nenable()`,
      liveOnly,
    ],
    [`${delegate}\n${attach}\nenable(live)`, liveOnly],
    [`${delegate}\n${attach}\nenable(live)\ndef attach(target): pass\nenable(decoy)`, liveOnly],
    [`${delegate}\ndef attach(target): pass\nenable(decoy)\n${attach}\nenable(live)`, liveOnly],
    [`def enable(attach): attach(live)\n${attach}\nenable(lambda t: None)`, [[], []]],
    [`${delegate}\n${attach}`, [[], []]],
    ['def enable():\n    if live.bind(app) is None: pass\nenable()', liveOnly],
    ['def enable(): return not (None is (live.bind(app)))\nenable()', liveOnly],
    ['def enable(): ok = live.bind(app) is decoy.bind(app)\nenable()', both],
    ['def enable(): return live.bind(app) is True is decoy.bind(app)\nenable()', liveOnly],
    ['def enable(): return False and live.bind(app) is None\nenable()', [[], []]],
    [`${override}\ndel decoy.__dict__["route"]`, liveOnly],
    [`${override}\ndel vars(decoy)[("ro" "ute")]`, liveOnly],
    [`${override}\ndef undo(x): del x.__dict__["route"]\nundo(decoy)`, liveOnly],
    [`${override}\ndef undo(x): del x.route\ndef clear(x): undo(x)\nclear(decoy)`, liveOnly],
    [`${override}\n${noop}\ndef undo(x): del x.route; attach(live)\n${clear}`, liveOnly],
    [`${override}\n${noop}\ndef undo(x): del x.route; attach(x)\n${clear}`, liveOnly],
    [
      `${override}\ndef attach(target: object): pass\ndef undo(x): del x.route; attach(x)\n${clear}`,
      liveOnly,
    ],
    [
      `${override}\ndef attach(*args: object): pass\ndef undo(x): del x.route; attach(x)\n${clear}`,
      both,
    ],
    [
      `${override}
def attach(target: object): pass
def restore(target): target.route = app.route
def undo(x): del x.route; attach(x)
(globals())["attach"] = restore
${clear}`,
      both,
    ],
    [`${redirect}\nglobals()["attach"] = restore\n${clear}`, both],
    [`${redirect}\n(globals()["attach"]) = restore\n${clear}`, both],
    [`${redirect}\n(globals)()["attach"] = restore\n${clear}`, both],
    [`${redirect}\n(globals())[key] = choose()\n${clear}`, both],
    [`${redirect}\ndef globals(): return {}\n(globals())["attach"] = restore\n${clear}`, liveOnly],
    [
      `${redirect}\nns = globals()\ndef globals(): return ns\n(globals())["attach"] = restore\n${clear}`,
      both,
    ],
    [`${redirect}\n(globals())["attach"] = restore\ndef globals(): return {}\n${clear}`, both],
    [
      `${redirect}
builtin = globals
def globals(): return {}
def swap():
    global globals
    globals = builtin
swap()
(globals())["attach"] = restore
${clear}`,
      both,
    ],
    [
      `${redirect}
builtin = globals
def globals(): return {}
def swap(globals):
    globals()["globals"] = globals
swap(builtin)
(globals())["attach"] = restore
${clear}`,
      both,
    ],
    [`${redirect}\n(globals())["attach",] = restore\n${clear}`, liveOnly],
    [`${redirect}\nglobals()[("attach",)] = restore\n${clear}`, liveOnly],
    [`${redirect}\nglobals().update({"attach": restore})\n${clear}`, both],
    [`${redirect}\nglobals().ｕｐｄａｔｅ({"attach": restore})\n${clear}`, both],
    [`${redirect}\nglobals().ｕｐｄａｔｅ({"ａｔｔａｃｈ": restore})\n${clear}`, liveOnly],
    [`${redirect}\n(globals().update)({"attach": restore})\n${clear}`, both],
    [`${redirect}\nglobals().update(attach=restore)\n${clear}`, both],
    [`${redirect}\nglobals().update(**{"attach": restore})\n${clear}`, both],
    [`${redirect}\nglobals().update(**({"attach": restore}))\n${clear}`, both],
    [`${redirect}\nglobals().update(**{"*": restore})\n${clear}`, liveOnly],
    [
      `${redirect}
def globals(): return {"attach": None}
del globals()["attach"]
${clear}`,
      liveOnly,
    ],
    [
      `${redirect}
builtin = globals
def globals(): return {}
def swap(globals):
    del globals()["globals"]
swap(builtin)
ignored = globals().update({"attach": restore})
${clear}`,
      both,
    ],
    [
      `${redirect}
globals()["globals"] = None
def globals(): return {}
globals().update({"attach": restore})
${clear}`,
      liveOnly,
    ],
    [`${redirect}\nglobals().update({key: restore})\n${clear}`, both],
    [`${redirect}\nglobals().update({"other": restore})\n${clear}`, liveOnly],
    [
      `${redirect}\ndef globals(): return {}\nglobals().update({"attach": restore})\n${clear}`,
      liveOnly,
    ],
    [
      `${redirect}\ndef globals(): return {}\nignored = globals().update({"attach": restore})\n${clear}`,
      liveOnly,
    ],
    [`${redirect}\nsaved = globals()["attach"]\n${clear}`, liveOnly],
    [`${redirect}\nenabled = globals()["attach"] and True\n${clear}`, liveOnly],
    [`${redirect}\nn = 2\nkey = "n"\nsize = globals()[key] + 1\n${clear}`, liveOnly],
    [`${redirect}\nglobals()["attach"]: object\n${clear}`, liveOnly],
    [
      `${override}\n${noop}\ndef undo(x): del x.route; attach(x)\nglobals()[key] = restore\n${clear}`,
      both,
    ],
    [
      `${override}\n${noop}\ndef undo(x): del x.route; attach(x)\nglobals()["other"] = attach\n${clear}`,
      liveOnly,
    ],
    [`${override}\ndef noop(): pass\ndef undo(x): del x.route; noop()\n${clear}`, liveOnly],
    [
      `${override}\ndef attach(target): return None\ndef undo(x): del x.route; attach(1)\n${clear}`,
      liveOnly,
    ],
    [
      `${override}\n${noop}\ndef restore(x): x.route = app.route
def undo(x, attach=restore): del x.route; attach(x)
${clear}`,
      both,
    ],
    [`${override}\n${noop}\ndef undo(x): del x.route; attach(x)\n${attach}\n${clear}`, both],
    [
      `${override}\n${noop}
def swap():
    global attach
    attach = lambda x: x.bind(app)
swap()
def undo(x): del x.route; attach(x)
${clear}`,
      both,
    ],
    [`${override}\n${noop}\ndef undo(x): del x.route; attach(x.bind(app))\n${clear}`, both],
    [`${override}\n${noop}\ndef undo(x): del x.route; attach(x.value)\n${clear}`, both],
    [`${override}\n${noop}\ndef undo(x): del x.route; unknown(x); attach(x)\n${clear}`, both],
    [`${override}\ndef undo(x): del x.route; undo(x)\n${clear}`, both],
    [
      `${override}
def produce():
    decoy.route = app.route
    yield None
stream = produce()
def undo(x): del x.route; next(stream)
${clear}
def next(target): pass`,
      both,
    ],
    [`${override}\n${attach}\ndef undo(x): del x.route; attach(x)\nundo(decoy)`, both],
    [
      `${override}\n${attach}
def undo(x): del x.route; attach(x)
def clear(x): undo(x)
clear(decoy)`,
      both,
    ],
    [
      `${override}\n${attach}
def undo(x): attach(x); del x.route
def clear(x): undo(x)
clear(decoy)`,
      liveOnly,
    ],
    [
      `${override}\n${attach}
def undo(x): del x.route; attach(x); del x.route
def clear(x): undo(x)
clear(decoy)`,
      liveOnly,
    ],
    [`${override}\ndef undo(x): del x.route; return None\nundo(decoy)`, liveOnly],
    [
      `${override}\ndef undo(x): del x.route; return\ndef clear(x): undo(x)\nclear(decoy)`,
      liveOnly,
    ],
    [`${override}\ndef undo(x): return; del x.route\nundo(decoy)`, both],
    [`${override}\ndef undo(x): del x.route; return restore(x)\nundo(decoy)`, both],
    [`${override}\nif flag: del decoy.__dict__["route"]`, both],
    [`${override}\ndel decoy.__dict__[key]`, both],
    [`${override}\ndel decoy.__dict__["route",]`, both],
    [`${override}\ndel decoy.__dict__["route"]\ndecoy.bind(app)`, both],
  ])('tracks both route receivers after %s', (action, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
    def bind(self, application): self.route = application.route
live = Docs()
decoy = Docs()
${action}
@live.route("/pay", methods=["POST", "PUT"])
def pay(): pass
@decoy.route("/pay", methods=["DELETE"])
def note(): pass
`);
    expect(tree.rootNode.hasError).toBe(false);
    expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual(
      expected,
    );
  });

  it.each([
    ['setattr(a, "bind", b.bind)\na.bind(app)', [[], ['GET', 'POST']]],
    ['setattr(a, "bind", a.bind)\na.bind(app)', [['DELETE'], []]],
    ['a.bind = b.bind\na.bind = a.bind\na.bind(app)', [[], ['GET', 'POST']]],
    ['setattr(b, "bind", a.bind)\nb.bind(app)', [['DELETE'], []]],
    ['setattr(a, "bind", b.bind)\ndel a.bind\na.bind(app)', [['DELETE'], []]],
    ['alias = b\nsetattr(a, "bind", alias.bind)\nalias = a\na.bind(app)', [[], ['GET', 'POST']]],
    [
      'from builtins import setattr as put\nput(a, "run", b.bind)\na.run(app)',
      [[], ['GET', 'POST']],
    ],
    ['def setattr(*args): pass\nsetattr(a, "bind", b.bind)\na.bind(app)', [['DELETE'], []]],
    ['a.bind = b.bind\na.bind(app)', [[], ['GET', 'POST']]],
    ['b.bind = a.bind\nb.bind(app)', [['DELETE'], []]],
    ['alias = b\na.install = (alias.bind)\nalias = a\na.install(app)', [[], ['GET', 'POST']]],
    ['saved = a.bind\na.bind = b.bind\nsaved(app)', [['DELETE'], []]],
    ['a.bind = b.bind\nsaved = a.bind\ndel a.bind\nsaved(app)', [[], ['GET', 'POST']]],
    ['a.bind = b.bind\ndel a.bind\na.bind(app)', [['DELETE'], []]],
    ['a.bind = b.bind\na = Docs()\na.bind(app)', [['DELETE'], []]],
    ['saved = b.bind\na.bind = saved\na.bind(app)', [[], ['GET', 'POST']]],
    ['a.bind = b.bind\ndelattr(a, "bind")\na.bind(app)', [['DELETE'], []]],
    ['a.bind = lambda app: None\na.bind(app)', [[], []]],
    ['a.bind = b.bind', [[], []]],
  ])('retains the receiver captured by a bound method after %s', (statement, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
    def bind(self, application): self.route = application.route
a = Docs()
b = Docs()
${statement}
@a.route(rule="/pay", methods=["DELETE"])
@b.route("/pay", methods=["GET", "POST"])
def pay(): pass
`);
    expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual(
      expected,
    );
  });

  it.each([
    ['docs.bind(app)', ['GET', 'POST']],
    ['other.bind(app)', []],
    ['setattr(other, "bind", docs.bind)\nother.bind(app)', ['GET', 'POST']],
    ['setattr(docs, "bind", other.bind)\ndocs.bind(app)', []],
    ['other.install = docs.install\nother.bind(app)', ['GET', 'POST']],
    ['docs.install = other.install\ndocs.bind(app)', []],
    ['docs.install = other.install\ndel docs.install\ndocs.bind(app)', ['GET', 'POST']],
    ['docs.install = lambda application: None\ndocs.bind(app)', []],
    ['docs.install = other.install\nother.bind(app)\ndocs.bind(app)', []],
    ['alias = other.bind\nother.install = docs.install\nalias(app)', ['GET', 'POST']],
    ['other.install = docs.install\ndocs = Docs()\nother.bind(app)', []],
    [
      'docs.install = other.install\ndocs.bind(app)\ndel docs.install\ndocs.bind(app)',
      ['GET', 'POST'],
    ],
    ['docs.bind(app)\ndel docs.route', []],
  ])('tracks the instance of a delegated method after %s', (action, expected) => {
    const setup = `class Docs:
    ${identity}
    def bind(receiver: "Docs", application):
        receiver.install(application)
    def install(self, application):
        self.route = application.route
docs = Docs()
other = Docs()
${action}`;
    expect(methodsOf(`${setup}\n@docs.route("/live", methods=["GET", "POST"])`)).toEqual(expected);
  });

  it.each([
    ['docs.bind(app)\nlive.bind(app)', false],
    ['live.bind(app)\ndocs.bind(app)', false],
    ['bind = live.bind\nbind(app)', false],
    ['Docs.bind(live, app)', false],
    ['live.install = docs.install\nlive.bind(app)', true],
  ])('dispatches an inherited setter on its instance after %s', (action, overridden) => {
    const tree = parser.parse(`class Docs:
    ${identity}
    def bind(self, app): self.install(app)
    def install(self, app): pass
class Live(Docs):
    def install(self, app): self.route = app.route
docs = Docs()
live = Live()
${action}
@docs.route("/pay", methods=["DELETE"])
@live.route("/pay", methods=["GET", "POST"])
def pay(): pass
`);
    expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual([
      [],
      overridden ? [] : ['GET', 'POST'],
    ]);
  });

  it('respects a subclass that disables the inherited setter', () => {
    const setup = `class Live:
    ${identity}
    def bind(self, app): self.install(app)
    def install(self, app): self.route = app.route
class Docs(Live):
    def install(self, app): pass
docs = Docs()
docs.bind(app)`;
    expect(methodsOf(`${setup}\n@docs.route("/pay", methods=["DELETE"])`)).toEqual([]);
  });

  it.each([
    ['del self.route', 'docs.unbind()', []],
    ['delattr(self, "route")', 'docs.unbind()', []],
    ['target = self; del target.route', 'saved = docs.unbind\nsaved()', []],
    ['del self.route', 'docs.unbind()\ndocs.bind(app)', ['DELETE']],
    ['del self.route', 'if flag: docs.unbind()', ['DELETE']],
    ['\n        if flag: del self.route', 'docs.unbind()', ['DELETE']],
    ['\n        if flag: return\n        del self.route', 'docs.unbind()', ['DELETE']],
    ['return; del self.route', 'docs.unbind()', ['DELETE']],
    ['del self.route; self.route = app.route', 'docs.unbind()', ['DELETE']],
  ])('applies only a definite removal (%s) via %s', (body, action, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
    def bind(self, app): self.route = app.route
    def unbind(self): ${body}
docs = Docs()
docs.bind(app)
${action}
@docs.route("/pay", methods=["DELETE"])
@app.route("/pay", methods=["POST"])
def pay(): pass
`);
    expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual([
      expected,
      ['POST'],
    ]);
  });

  it('applies a replacement inside a block only after the write', () => {
    const tree = parser.parse(`class Docs:
    ${identity}
docs = Docs()
alias = docs
if True:
    @alias.route("/metadata", methods=["DELETE"])
    def metadata(): pass
    docs.route = app.route
    @alias.route("/live", methods=["POST"])
    def live(): pass
`);
    expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual([
      [],
      ['POST'],
    ]);
  });

  it.each([
    ['', []],
    ['other.bind(app)', []],
    ['docs.title()', []],
    ['docs.bind(app)', ['GET', 'POST']],
    ['bound = docs.bind(app)', ['GET', 'POST']],
    ['bind = docs.bind', []],
    ['bind = docs.bind\nbind(app)', ['GET', 'POST']],
    ['bind = docs.bind\nbind(app)\ndel docs.route', []],
    ['bind = other.bind\nother = docs\nbind(app)', []],
    ['bind = docs.bind\nbind = other.bind\nbind(app)', []],
    [
      'target = docs\nbind = (target.bind)\ntarget = other\ninstall = bind\nresult = install(app)',
      ['GET', 'POST'],
    ],
    ['bind = Docs.bind\ntarget = docs\nbind(target, app)', ['GET', 'POST']],
    ['bind = Docs.bind\nbind(other, app)', []],
    [
      'def enable(target): target.route = app.route\ninstall = enable\ninstall(docs)',
      ['GET', 'POST'],
    ],
    ['bound = Docs.bind(docs, app)', ['GET', 'POST']],
    ['Docs.bind(other, app)', []],
    ['Docs.share(other, docs)', ['GET', 'POST']],
    ['bound = (other.bind(app))', []],
    ['if docs.bind(app) is None: pass', ['GET', 'POST']],
    ['if None is docs.bind(app): pass', ['GET', 'POST']],
    ['if (docs.bind(app) # bound\n    is None): pass', ['GET', 'POST']],
    ['if other.bind(app) is None: pass', []],
    ['bound = False and docs.bind(app)', []],
    ['def enable(target): target.route = app.route\nbound = (enable(docs))', ['GET', 'POST']],
    ['alias = docs\nalias.bind(app)', ['GET', 'POST']],
    ['alias = saved = docs\nalias.route = app.route', ['GET', 'POST']],
    ['alias = docs = Docs()\nalias.route = app.route', ['GET', 'POST']],
    ['alias = saved = docs\ndocs = Docs()\nalias.route = app.route', []],
    ['def enable(x): alias = saved = x; alias.route = app.route\nenable(docs)', ['GET', 'POST']],
    ['def enable():\n    if not docs.bind(app): pass\nenable()', ['GET', 'POST']],
    ['def enable(): return not (False and docs.bind(app))\nenable()', []],
    ['def enable(): docs.bind(app)\nenable()', ['GET', 'POST']],
    [
      'def enable(flag):\n    if flag: enable(False)\n    docs.bind(app)\nenable(True)',
      ['GET', 'POST'],
    ],
    [
      'def attach(x): x.route = bp.route\ndef enable(x): return attach(x)\nenable(docs)',
      ['GET', 'POST'],
    ],
    ['def enable(): docs.bind(bp)', []],
    ['def enable(): other.bind(bp)\nenable()', []],
    ['def enable(): return; docs.bind(app)\nenable()', []],
    ['def enable(target): target.route = app.route; yield target\nenable(docs)', []],
    ['def enable(): docs.bind(app); yield from ()\nenable()', []],
    ['def enable():\n    def later(): yield docs\n    docs.bind(bp)\nenable()', ['GET', 'POST']],
    ['def enable(): docs.route = app.route', []],
    ['def enable(): docs.route = app.route\nenable()', ['GET', 'POST']],
    ['def enable(): target = docs; target.route = app.route\nenable()', ['GET', 'POST']],
    ['def enable(): target = docs; target = other; target.route = app.route\nenable()', []],
    [
      'def enable(): target = docs; target.route = app.route\ndocs = other\nenable()',
      ['GET', 'POST'],
    ],
    ['def enable(target): target.route = app.route\nenable(docs)', ['GET', 'POST']],
    [
      'def enable(target): target.app, target.route = app, app.route\nenable(docs)',
      ['GET', 'POST'],
    ],
    ['def enable(target):\n    if app: target.route = app.route\nenable(docs)', ['GET', 'POST']],
    ['def enable(target):\n    if app: target.route = app.route\nenable(other)', []],
    [
      'def enable(target):\n    if not app: return\n    else: x = target; x.route = app.route\nenable(docs)',
      ['GET', 'POST'],
    ],
    ['def enable(target):\n    if app: return; target.route = app.route\nenable(docs)', []],
    [
      'def enable(target):\n    if app:\n        def later(): target.route = app.route\nenable(docs)',
      [],
    ],
    ['def enable(target): x = Docs(); x.route = app.route\nenable(docs)', []],
    ['def enable(target):\n    if flag: x = target\n    x.route = app.route\nenable(docs)', []],
    ['def enable(target=docs): x = target; x.route = app.route\nenable()', ['GET', 'POST']],
    ['def enable(target): x = target; x = other; x.route = app.route\nenable(docs)', []],
    ['def enable(target): x = target; x.route = app.route\nenable(other)', []],
    [
      'def enable(target: Docs): x = target; y = (x); x = other; y.route = app.route\nenable(target=docs)',
      ['GET', 'POST'],
    ],
    ['def enable(target: Docs): target.route = app.route\nenable(docs)', ['GET', 'POST']],
    ['def enable(target: Docs): target.route = app.route\nenable(other)', []],
    ['def enable(*, target: Docs): target.route = app.route\nenable(target=docs)', ['GET', 'POST']],
    ['def enable(target: Docs): target = other; target.route = app.route\nenable(docs)', []],
    ['def enable(target: Docs = None): target.route = app.route\nenable((docs))', ['GET', 'POST']],
    ['def enable(target=docs): target.route = app.route\nenable()', ['GET', 'POST']],
    ['def enable(target=docs): target.route = app.route\nenable(other)', []],
    ['def enable(target=docs): target.route = app.route\nenable(target=other)', []],
    ['def enable(target=docs): target.route = app.route\ndocs = other\nenable()', []],
    [
      'def enable(target=docs, /, **kw): target.route = app.route\nenable(target=other)',
      ['GET', 'POST'],
    ],
    [
      'alias = docs\ndef enable(*, target: Docs = (alias)): target.route = app.route\nalias = other\nenable()',
      ['GET', 'POST'],
    ],
    ['def enable(target): target.route = app.route; target = other\nenable(docs)', ['GET', 'POST']],
    ['def enable(target, /, **kw): target.route = app.route\nenable(other, target=docs)', []],
    ['other.share(docs)', ['GET', 'POST']],
    ['def enable(target): target.route = app.route\nalias = docs\nenable(alias)', ['GET', 'POST']],
    ['docs.bind(app)\ndel docs.route', []],
    ['docs.bind(app)\nalias = docs\ndel alias.route\ndocs.bind(app)', ['GET', 'POST']],
    ['docs.bind(app)\nother.bind(app)\ndel other.route', ['GET', 'POST']],
    ['docs.bind(app)\nif flag: del docs.route', ['GET', 'POST']],
    ['docs.route = app.route\ndelattr(docs, "route")', []],
    ['docs.route = None\ndocs.route = delattr(docs, "route") or app.route', ['GET', 'POST']],
    [
      'docs.route = None\nsetattr(docs, "route", delattr(docs, "route") or app.route)',
      ['GET', 'POST'],
    ],
    [
      'docs.route = None\ndef restore(x): x.route = delattr(x, "route") or app.route\nrestore(docs)',
      ['GET', 'POST'],
    ],
    ['docs.route = None\ndocs.route = delattr(docs, "route") or app.route\ndel docs.route', []],
    ['docs.bind(app)\nclear = delattr\nresult = (clear(docs, "route"))', []],
    ['docs.bind(app)\nfrom builtins import delattr as clear\nclear(docs, "route")', []],
    ['docs.bind(app)\nimport builtins as bi\nalias = docs\nbi.delattr(alias, "route")', []],
    ['docs.bind(app)\ndelattr(docs, "route")\ndocs.bind(app)', ['GET', 'POST']],
    ['docs.bind(app)\nif flag: delattr(docs, "route")', ['GET', 'POST']],
    ['docs.bind(app)\nflag and delattr(docs, "route")', ['GET', 'POST']],
    ['docs.bind(app)\ndelattr(docs, key)', ['GET', 'POST']],
    ['docs.bind(app)\ndelattr(docs, "title")', ['GET', 'POST']],
    ['docs.bind(app)\ndef delattr(obj, key): pass\ndelattr(docs, "route")', ['GET', 'POST']],
    [
      'def attach(target):\n    try: target.route = app.route\n    except AttributeError: pass\nattach(docs)',
      ['GET', 'POST'],
    ],
    [
      'def attach(target):\n    try: pass\n    finally: target.route = app.route\nattach(docs)',
      ['GET', 'POST'],
    ],
    [
      'def attach(target):\n    try: raise ValueError\n    except ValueError: target.route = app.route\nattach(docs)',
      ['GET', 'POST'],
    ],
    [
      'def attach(target):\n    try: raise ValueError\n    except ValueError: target.route = app.route\nattach(other)',
      [],
    ],
    [
      'def attach(target):\n    try: return; target.route = app.route\n    finally: pass\nattach(docs)',
      [],
    ],
    [
      'def attach(target):\n    for _ in (1,): target.route = app.route\nattach(docs)',
      ['GET', 'POST'],
    ],
    [
      'def attach(target):\n    for _ in items: target.route = app.route\nattach(docs)',
      ['GET', 'POST'],
    ],
    [
      'def attach(target):\n    while True: target.route = app.route; break\nattach(docs)',
      ['GET', 'POST'],
    ],
    ['def attach(target):\n    while flag: target.bind(app); break\nattach(docs)', ['GET', 'POST']],
    ['def attach(target):\n    for _ in items: target.route = app.route\nattach(other)', []],
    [
      'def attach(target):\n    for _ in items: continue; target.route = app.route\nattach(docs)',
      [],
    ],
    ['def attach(target):\n    while flag: break; target.route = app.route\nattach(docs)', []],
    ['def attach(target):\n    while False: target.route = app.route\nattach(docs)', []],
    ['def attach(target):\n    for _ in (): target.route = app.route\nattach(docs)', []],
    ['def attach(target):\n    for target in (other,): target.route = app.route\nattach(docs)', []],
    [
      'def attach(target):\n    for _ in (): pass\n    else: target.route = app.route\nattach(docs)',
      ['GET', 'POST'],
    ],
    [
      'def attach(target):\n    while True: break\n    else: target.route = app.route\nattach(docs)',
      [],
    ],
    [
      'docs.bind(app)\ndef clear(target):\n    for _ in items: del target.route\nclear(docs)',
      ['GET', 'POST'],
    ],
    ['def enable(app, target): target.route = app.route\nenable(app, docs)', ['GET', 'POST']],
    ['def enable(target): target.route = app.route\nenable(target=docs)', ['GET', 'POST']],
    [
      'def enable(*extra, target): target.route = app.route\nenable(0, other, target=docs)',
      ['GET', 'POST'],
    ],
    ['def enable(*extra, target): target.route = app.route\nenable(0, docs, target=other)', []],
    [
      'def enable(*extra: int, target: Docs = docs): target.route = app.route\nenable(0, other)',
      ['GET', 'POST'],
    ],
    [
      'def enable(a, /, *extra, target): target.route = app.route\nenable(0, 1, other, **{"target": docs})',
      ['GET', 'POST'],
    ],
    ['def enable(target): target.route = app.route\nenable(*(), *[docs])', ['GET', 'POST']],
    [
      'def enable(a, target): target.route = app.route\nenable(*[], 0, target=docs)',
      ['GET', 'POST'],
    ],
    ['def enable(target=docs): target.route = app.route\nenable(*unknown)', []],
    ['def enable(target=docs): target.route = app.route\nenable(*[*unknown])', []],
    [
      'def enable(*extra, target): target.route = app.route\nenable(*unknown, target=docs)',
      ['GET', 'POST'],
    ],
    [
      'def enable(target): return setattr(target, "route", app.route)\nenable(docs)',
      ['GET', 'POST'],
    ],
    ['def enable(target): return (setattr(target, "route", app.route))\nenable(other)', []],
    [
      'def enable(target):\n    if app: return (setattr(target, "route", app.route))\nenable(docs)',
      ['GET', 'POST'],
    ],
    ['def enable(target): return lambda: setattr(target, "route", app.route)\nenable(docs)', []],
    ['def enable(target):\n    return\n    setattr(target, "route", app.route)\nenable(docs)', []],
    ['def enable(target): target = other; target.route = app.route\nenable(docs)', []],
    ['def enable(target): return; target.route = app.route\nenable(docs)', []],
    ['def enable(docs): docs.route = app.route\nenable(other)', []],
    ['def enable(): docs.route = app.route\ndef enable(): pass\nenable()', []],
  ])('counts only a called setter on the same receiver after %s', (statement, expected) => {
    const setup = `class Docs:
    ${identity}
    def share(self, target): self.route = app.route; target.route = app.route
    def bind(self, application): self.route = application.route
    def title(self): return "Docs"
docs = Docs()
other = Docs()
${statement}`;
    expect(methodsOf(`${setup}\n@docs.route("/x", methods=["GET", "POST"])`)).toEqual(expected);
  });

  it.each([
    ['', []],
    ['other.bind(app)', []],
    ['docs.bind(app)', ['GET', 'POST']],
    ['docs.bind(app)\ndel docs.route', []],
    ['Labels.bind(docs, app)', ['GET', 'POST']],
    ['bind = docs.bind\nbind(app)', ['GET', 'POST']],
    ['bind = other.bind\nbind(app)', []],
    ['Labels.bind(other, app)', []],
    ['class Child(Docs):\n    def bind(self, app): pass\ndocs = Child()\ndocs.bind(app)', []],
  ])('checks a module class in a factory and at module scope after %s', (action, expected) => {
    const setup = `class Docs:
    ${identity}
    def bind(self, app):
        self.app = app
        self.route = app.route
class Labels(Docs): pass`;
    const body = `docs = Labels()
other = Labels()
${action}
@docs.route(rule="/pay", methods=["GET", "POST"])
def pay(): pass`;
    for (const code of [body, 'def create_app():\n    ' + body.split('\n').join('\n    ')]) {
      const tree = parser.parse(`${setup}\n${code}\n`);
      const [node] = tree.rootNode.descendantsOfType('decorator');
      expect(pythonDecoratorRouteMethods(node)).toEqual(expected);
    }
  });

  it.each([
    ['Docs', '', ''],
    ['', 'from flask import Blueprint as Docs', ''],
    ['', '', 'Docs = Blueprint'],
    ['', '', 'Docs.route = app.route'],
  ])(
    'keeps a factory route when the module class is shadowed or changed (%s %s %s)',
    (param, local, later) => {
      const tree = parser.parse(`class Docs:
    ${identity}
def create_app(${param}):
    ${local}
    docs = Docs("bp", __name__)
    @docs.route("/live", methods=["POST"])
    def live(): pass
${later}
`);
      const [node] = tree.rootNode.descendantsOfType('decorator');
      expect(pythonDecoratorRouteMethods(node)).toEqual(['POST']);
    },
  );

  it.each([
    ['def enable(): docs.route = app.route', 'enable()', []],
    ['def enable(): x = docs; x.route = app.route', 'enable()', []],
    ['def enable(x=docs): x.route = app.route', 'enable()', []],
    ['def enable(x): x.route = app.route', 'enable(x=docs)', ['POST']],
    ['def enable(docs): docs.route = app.route', 'enable(docs)', ['POST']],
  ])('distinguishes free names from caller arguments in %s', (setter, call, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
docs = Docs()
${setter}
def register_views():
    docs = Docs()
    ${call}
    @docs.route(rule="/factory", methods=["POST"])
    def view(): pass
`);
    const [node] = tree.rootNode.descendantsOfType('decorator');
    expect(pythonDecoratorRouteMethods(node)).toEqual(expected);
  });

  it.each([
    ['', 'pass', []],
    [', docs', 'pass', ['DELETE']],
    ['', 'docs = app', ['DELETE']],
  ])('checks module lookup from a registration method (%s %s)', (param, local, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
docs = Docs()
class Views:
    docs = app
    def register(self${param}):
        ${local}
        @docs.route(rule="/pay", methods=["DELETE"])
        @app.route("/pay", methods=["POST", "PUT"])
        def pay(): pass
`);
    expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual([
      expected,
      ['POST', 'PUT'],
    ]);
  });

  it('follows a setter alias to an enclosing function binding', () => {
    const tree = parser.parse(`class Docs:
    ${identity}
def register_views():
    docs = Docs()
    def enable():
        target = docs
        target.route = app.route
    enable()
    @docs.route("/live", methods=["POST"])
    def live(): pass
`);
    const [node] = tree.rootNode.descendantsOfType('decorator');
    expect(pythonDecoratorRouteMethods(node)).toEqual(['POST']);
  });

  it('inspects a non-setter body once across repeated calls', () => {
    const tree = parser.parse(`class Docs:
    ${identity}
docs = Docs()
def work():
    x = 1
work()
work()
work()
@docs.route("/metadata")
def view(): pass
`);
    const body = tree.rootNode
      .descendantsOfType('function_definition')[1]
      .childForFieldName('body');
    if (!body) throw new Error('Expected a function body for work');
    const statements = body.namedChildren;
    let reads = 0;
    Object.defineProperty(body, 'namedChildren', {
      get() {
        reads++;
        return statements;
      },
    });
    const [node] = tree.rootNode.descendantsOfType('decorator');
    expect(pythonDecoratorRouteMethods(node)).toEqual([]);
    expect(reads).toBe(1);
  });

  it.each(['attach(one, two)', 'attach(second=two, first=one)'])(
    'tracks each setter target independently after %s',
    (call) => {
      const tree = parser.parse(`class Docs:
    ${identity}
def attach(first, second):
    first.route = app.route
    recipient = second
    recipient.route = app.route
one = Docs()
two = Docs()
other = Docs()
${call}
@one.route("/first", methods=["PUT"])
@two.route("/save", methods=["GET", "POST"])
@other.route("/save", methods=["DELETE"])
def save(): pass
`);
      expect(tree.rootNode.descendantsOfType('decorator').map(pythonDecoratorRouteMethods)).toEqual(
        [['PUT'], ['GET', 'POST'], []],
      );
    },
  );

  it('excludes a grouped local instance even after a former alias changes', () => {
    const setup = `class Docs:
    ${identity}
docs = (Docs())
alias = docs
alias = other
setattr(alias, "route", app.route)`;
    expect(methodsOf(`${setup}\n@docs.route(rule="/pay", methods=["DELETE"])`)).toEqual([]);
  });

  it.each([
    ['staticmethod', 'target', 'Wiring.install(docs)', ['GET', 'POST']],
    ['staticmethod', 'target', 'w.install(docs)', ['GET', 'POST']],
    ['staticmethod', 'target', 'apply = w.install\napply(target=docs)', ['GET', 'POST']],
    ['classmethod', 'cls, target', 'Wiring.install(docs)', ['GET', 'POST']],
    ['classmethod', 'cls, target', 'w.install(docs)', ['GET', 'POST']],
    ['staticmethod', 'target', 'Wiring.install(other)', []],
    ['staticmethod', 'target', 'apply = w.install', []],
    ['custom', 'target', 'Wiring.install(docs)', []],
  ])('checks a called @%s setter (%s) after %s', (descriptor, args, action, expected) => {
    const tree = parser.parse(`class Docs:
    ${identity}
class Wiring:
    @${descriptor}
    def install(${args}): target.route = app.route
docs = Docs()
other = Docs()
w = Wiring()
${action}
@docs.route("/form", methods=["GET", "POST"])
def form(): pass
`);
    const [, route] = tree.rootNode.descendantsOfType('decorator');
    expect(pythonDecoratorRouteMethods(route)).toEqual(expected);
  });

  it.each([
    ['@staticmethod', '*, rule, methods', 'lambda fn: fn', []],
    ['@classmethod', 'cls, *, rule, methods', 'lambda fn: fn', []],
    ['@staticmethod', '*, rule, methods', 'app.route(rule, methods=methods)', ['DELETE']],
    ['@other', '*, rule, methods', 'lambda fn: fn', ['DELETE']],
    ['@staticmethod\n    @other', '*, rule, methods', 'lambda fn: fn', ['DELETE']],
  ])('checks %s route(%s) returning %s', (wrapper, args, body, expected) => {
    const extract = (code: string) => {
      const decorators = parser.parse(code).rootNode.descendantsOfType('decorator');
      return pythonDecoratorRouteMethods(decorators[decorators.length - 1]);
    };
    for (const receiver of ['Docs()', 'Docs']) {
      const code = `class Docs:
    ${wrapper}
    def route(${args}): return ${body}
docs = ${receiver}
@docs.route(rule="/pay", methods=["DELETE"])
def pay(): pass
`;
      expect(extract(code)).toEqual(expected);
      expect(extract(`staticmethod = replace\n${code}`)).toEqual(
        wrapper === '@staticmethod' ? ['DELETE'] : expected,
      );
      expect(extract(code.replace('@docs.route', 'Docs.route = app.route\n@docs.route'))).toEqual([
        'DELETE',
      ]);
    }
  });

  it.each([
    [
      'constructor parameters copied to metadata',
      'class Base: pass',
      `def __init__(self, title: str = "Docs"): self.title = (title)\n    ${identity}`,
    ],
    ['an empty base', 'class Base: pass', identity],
    [
      'a literal representation',
      'class Base: pass',
      `def __repr__(self): return "Docs"\n    ${identity}`,
    ],
    ['an inert constructor', 'class Base: pass', `def __init__(self): pass\n    ${identity}`],
    ['an inert subclass constructor', `class Base:\n    ${identity}`, 'def __init__(self): ...'],
    [
      'literal instance metadata',
      'class Base: pass',
      `def __init__(self): self.category = "documentation"\n    ${identity}`,
    ],
    [
      'a documented constructor',
      'class Base: pass',
      `def __init__(self):\n        "Docs"\n        return None\n    ${identity}`,
    ],
    ['a class docstring', 'class Base: pass', `"""Metadata."""\n    ${identity}`],
    ['another method', 'class Base: pass', `def title(self): return "Docs"\n    ${identity}`],
    ['a string field', 'class Base: pass', `category = "documentation"\n    ${identity}`],
    ['an empty dictionary', 'class Base: pass', `category = {}\n    ${identity}`],
    ['an empty list', 'class Base: pass', `category = []\n    ${identity}`],
    ['literal tags', 'class Base: pass', `category = {"name": "documentation"}\n    ${identity}`],
    [
      'nested literals',
      'class Base: pass',
      `category = [{"tags": ({"a", "b"}, -1, None)}]\n    ${identity}`,
    ],
    [
      'instance tags',
      'class Base: pass',
      `def __init__(self): self.tags = ["api"]\n    ${identity}`,
    ],
    ['an empty tuple', 'class Base: pass', `category = ()\n    ${identity}`],
    ['a bare annotation', 'class Base: pass', `title: str\n    ${identity}`],
    ['a quoted annotation', 'class Base: pass', `title: "Text"\n    ${identity}`],
    [
      'an instance annotation',
      'class Base: pass',
      `def __init__(self): self.title: str\n    ${identity}`,
    ],
    ['a typed numeric field', 'class Base: pass', `order: int = -2\n    ${identity}`],
    ['a numeric field', 'class Base: pass', `${identity}\n    priority = (42)`],
    [
      'several literal fields',
      'class Base: pass',
      `active = True\n    ${identity}\n    tag = None`,
    ],
    ['only metadata in a subclass', `class Base:\n    ${identity}`, 'priority = 1.5'],
    [
      'a method docstring',
      'class Base: pass',
      'def route(self, rule, **opts):\n        "Docs"\n        return lambda f: f',
    ],
    [
      'unrelated writes',
      'class Base: pass',
      `${identity}\nsetattr(Docs, "label", name)\nsetattr(other, "route", app.route)`,
    ],
    [
      'a replacement on a separate local binding',
      'class Base: pass',
      `${identity}\ndef setup(Docs):\n    setattr(Docs, "route", app.route)`,
    ],
    [
      'a returned local function',
      'class Base: pass',
      'def route(self, rule, **opts):\n        def decorate(fn): return fn\n        return decorate',
    ],
    [
      'a typed parameter and return value',
      'class Base: pass',
      'def route(self, rule, **opts):\n        def decorate(fn: object) -> object: return fn\n        return decorate',
    ],
    [
      'a literal parameter annotation',
      'class Base: pass',
      'def route(self, rule, **opts):\n        def decorate(fn: "Handler"): return (fn)\n        return decorate',
    ],
    [
      'a simple return annotation',
      'class Base: pass',
      'def route(self, rule, **opts):\n        def decorate(fn) -> object: return fn\n        return decorate',
    ],
    [
      'a string return annotation',
      'class Base: pass',
      'def route(self, rule, **opts):\n        def decorate(fn) -> "object": return fn\n        return decorate',
    ],
    ['an inherited identity', `class Base:\n    ${identity}`, 'pass'],
    ['an identity overriding a forwarder', `class Base:\n    ${forward}`, identity],
    ['a base rebound after subclassing', `class Base:\n    ${identity}`, 'pass\nBase = Flask'],
  ])('excludes an identity decorator with %s', (_name, base, body) => {
    const setup = `${base}\nclass Docs(Base):\n    ${body}\ndocs = Docs()`;
    expect(methodsOf(`${setup}\n@docs.route(rule=PATH, methods=["DELETE"])`)).toEqual([]);
    expect(methodsOf(`${setup}\n@docs.route("/x")`)).toEqual([]);
  });

  it.each([
    ['direct forwarding', `class Routes:\n    ${forward}`],
    ['inherited forwarding', `class Base:\n    ${forward}\nclass Routes(Base): pass`],
    [
      'an inherited constructor replacing the override',
      `class Base:\n    def __init__(self): self.route = app.route\nclass Routes(Base):\n    ${identity}`,
    ],
    [
      'a constructor installing a route',
      `class Routes:\n    ${identity}\n    def __init__(self): self.route = app.route`,
    ],
    [
      'a constructor parameter replacing route',
      `class Routes:\n    ${identity}\n    def __init__(self, handler): self.route = handler`,
    ],
    ['a later forwarding method', `class Routes:\n    ${identity}\n    ${forward}`],
    [
      'forwarding over an inherited identity',
      `class Base:\n    ${identity}\nclass Routes(Base):\n    ${forward}`,
    ],
    [
      'a side effect before returning an identity',
      'class Routes:\n    def route(self, rule, **opts):\n        app.add_url_rule(rule, **opts)\n        return lambda fn: fn',
    ],
    [
      'a call in a parameter annotation',
      'class Routes:\n    def route(self, rule, **opts):\n        def decorate(fn: register(rule)): return fn\n        return decorate',
    ],
    [
      'a typed parameter forwarded to Flask',
      'class Routes:\n    def route(self, rule, **opts):\n        def decorate(fn: object): return app.route(rule, **opts)(fn)\n        return decorate',
    ],
    [
      'a typed variadic parameter',
      'class Routes:\n    def route(self, rule, **opts):\n        def decorate(*args: object): return args\n        return decorate',
    ],
    [
      'a call in a return annotation',
      'class Routes:\n    def route(self, rule, **opts):\n        def decorate(fn) -> register(rule): return fn\n        return decorate',
    ],
    [
      'registration inside a returned function',
      'class Routes:\n    def route(self, rule, **opts):\n        def decorate(fn):\n            app.add_url_rule(rule, view_func=fn, **opts)\n            return fn\n        return decorate',
    ],
    [
      'a returned function forwarding to Flask',
      'class Routes:\n    def route(self, rule, **opts):\n        def decorate(fn): return app.route(rule, **opts)(fn)\n        return decorate',
    ],
    [
      'a different return after a local identity',
      'class Routes:\n    def route(self, rule, **opts):\n        def decorate(fn): return fn\n        return app.route(rule, **opts)',
    ],
    [
      'a registering lambda',
      'class Routes:\n    def route(self, rule, **opts): return lambda fn: app.route(rule, **opts)(fn)',
    ],
    ['an interpolated string', `class Routes:\n    f"{register()}"\n    ${identity}`],
    ['a replaced method', `class Routes:\n    ${identity}\n    route = app.route`],
    [
      'a side effect in a type annotation',
      `class Routes:\n    ${identity}\n    value: register() = 42`,
    ],
    ['a call in a bare annotation', `class Routes:\n    ${identity}\n    title: register()`],
    ['a route annotation', `class Routes:\n    ${identity}\n    route: object`],
    ['a literal route override', `class Routes:\n    ${identity}\n    route = None`],
    ['a field initializer with a call', `class Routes:\n    ${identity}\n    value = register()`],
    ['a nested call', `class Routes:\n    ${identity}\n    value = {"key": [register()]}`],
    ['a dynamic key', `class Routes:\n    ${identity}\n    value = {register(): True}`],
    ['an unpacked mapping', `class Routes:\n    ${identity}\n    value = {**settings}`],
    ['an interpolated field', `class Routes:\n    ${identity}\n    label = f"{register()}"`],
    ['a factory constructor', `class Routes:\n    ${identity}\n    def __new__(cls): return app`],
    ['an opaque base', `class Routes(Imported):\n    ${identity}`],
    [
      'a rebound base',
      `class Base: pass\nfrom project import Base\nclass Routes(Base):\n    ${identity}`,
    ],
  ])('keeps route candidates for %s', (_name, definition) => {
    const setup = `${definition}\nroutes = Routes()`;
    expect(methodsOf(`${setup}\n@routes.route("/x")`)).toEqual(['GET']);
    expect(methodsOf(`${setup}\n@routes.route(rule=PATH, methods=["POST", "PUT"])`)).toEqual([
      'POST',
      'PUT',
    ]);
  });
});

describe('unpacked route option unions', () => {
  it.each([
    ['{"endpoint": name} | {}', ['GET']],
    ['{"methods": ["POST"]} | {"strict_slashes": False}', ['POST']],
    ['{"methods": ["POST"]} | {"methods": ("PATCH", OTHER)}', ['PATCH', '*']],
    ['{"methods": ["POST"]} | {"methods": None}', ['GET']],
    ['{"methods": ["POST"]} | {key: value}', ['*']],
    ['{"methods": ["POST"]} | other', ['*']],
    ['other | {"methods": ["PUT"]} | {}', ['PUT']],
    ['{key: value} | ({} | {"methods": ["DELETE"]})', ['DELETE']],
    ['{**({} | {"methods": ["TRACE"]})} | {}', ['TRACE']],
    ['{"methods": ["POST"]} + {}', ['*']],
  ])('reads **(%s) in override order', (options, expected) => {
    expect(methodsOf(`@app.route("/x", **(${options}))`)).toEqual(expected);
  });
});

it('recovers only non-ASCII route spellings missed by the generic decorator filter', () => {
  const plain = '@app.route("/normal")\ndef normal(): pass';
  expect(normalizedPythonRoutes(parser.parse(plain), 'app.py', 0)).toEqual([]);
  const source = `${plain}
@bp.ｒoute(ｒule="/x", methods=["POST", "post", OTHER])
@bp.ｒoute(unknown())
@obj.bp.ｒoute("/other")
@bp.ｒoutes("/other")
def update(): pass
`;
  expect(normalizedPythonRoutes(parser.parse(source), 'app.py', 10)).toEqual(
    ['POST', '*'].map((httpMethod) => ({
      filePath: 'app.py',
      httpMethod,
      decoratorName: 'route',
      decoratorReceiver: 'bp',
      routePath: '/x',
      lineNumber: 12,
      handlerName: 'update',
    })),
  );
});

describe('Python route paths from the production decorator query', () => {
  const query = new Parser.Query(Python, PYTHON_QUERIES);

  it('keeps unrecognized escapes conservative outside route paths', () => {
    const tree = parser.parse(String.raw`NAME = "/api\_status"`);
    const [literal] = tree.rootNode.descendantsOfType('string');
    expect(tree.rootNode.hasError).toBe(false);
    expect(pythonStringLiteral(literal)).toBeUndefined();
  });

  const pathsOf = (decorator: string) => {
    const tree = parser.parse(`${decorator}\ndef handler(): pass\n`);
    return query.matches(tree.rootNode).flatMap(({ captures }) => {
      const node = captures.find((capture) => capture.name === 'decorator')?.node;
      if (!node) return [];
      const captured = captures.find(
        ({ name }) => name === 'decorator.arg_str' || name === 'decorator.arg_expr',
      );
      const path = pythonDecoratorRoutePath(node, captured?.node);
      if (path === undefined) return [];
      return [path.routePathExpr ?? path.routePath];
    });
  };

  it.each([
    ['@app.route("/already-captured", methods=["POST"])', '/already-captured'],
    ['@app.route(PATH, endpoint="other")', 'PATH'],
    ['@bp.route(\n # path\n "/users", methods=["GET"])', '/users'],
    ['@app.route((PATH), methods=("GET",))', 'PATH'],
    ['@app.route(methods=["PUT"], rule=(ROOT + "/update"))', 'ROOT + "/update"'],
    ['@app.route(ｒule="/x")', '/x'],
    ['@bp.ｒｏｕｔｅ(ｒule=PATH)', 'PATH'],
    ['@app.route(rule="/api" + ("/pa" "y"))', '"/api" + ("/pa" "y")'],
    ['@app.route(rule="/api" + ("/pay"))', '"/api" + ("/pay")'],
    ['@bp.route((BASE) + (( # suffix\n "/x")))', '(BASE) + (( # suffix\n "/x"))'],
    ['@bp.route(rule="/articles", endpoint="elsewhere")', '/articles'],
    ['@app.route(*(), rule="/events", methods=["POST", "PUT"])', '/events'],
    ['@app.route(*(), *("/submit",), methods=["POST", "PUT"])', '/submit'],
    ['@bp.route(*[], *(()), *[(PATH)], *())', 'PATH'],
    ['@bp.route(*(), *[], ROOT + "/live")', 'ROOT + "/live"'],
    ['@app.route(methods=["PUT"], *[], *[PATH])', 'PATH'],
    ['@app.route(*("/submit",), methods=["POST", "PUT"])', '/submit'],
    ['@bp.route(*[(PATH)], methods=("POST",))', 'PATH'],
    ['@bp.route(*((ROOT + "/update",)))', 'ROOT + "/update"'],
    ['@bp.route(*[], **{"rule": (PATH)})', 'PATH'],
    ['@app.route(**{"rule": "/bulk", "methods": ["POST", "PUT"]})', '/bulk'],
    ['@router.api_route("/x", methods=["POST", "PUT"])', '/x'],
    ['@router.api_route(path="/x", methods=["POST"])', '/x'],
    ['@router.api_route(path=PATH, methods=["POST"])', 'PATH'],
    ['@router.api_route(**{"path": "/x", "methods": ["POST"]})', '/x'],
    ["@bp.route(**{'methods': verbs, 'rule': (PATH)})", 'PATH'],
    ['@app.route(**{"rule": "/old", "rule": "/new", "endpoint": name})', '/new'],
    [
      '@app.route(**{**opts, "rule": "/last", # path\n "methods": None, "strict_slashes": False})',
      '/last',
    ],
    ['@app.route(**({"rule": "/bulk"} | {"methods": ["POST", "PUT"]}))', '/bulk'],
    ['@bp.route(**{"rule": "/bulk", **{"methods": ["POST", "PUT"]}})', '/bulk'],
    ['@bp.route(**({"rule": "/old"} | {**opts, "rule": ((PATH))}))', 'PATH'],
    ['@app.route(**{"rule": "/old", **{"rule": "/new"}})', '/new'],
    ['@app.route(**{"rule": "/old", "ru\\154e": "/new"})', '/new'],
    [String.raw`@app.route(rule="/\x70ay", methods=["POST","PUT"])`, '/pay'],
    [String.raw`@app.route("/\u0070" "ay")`, '/pay'],
    [String.raw`@app.route(**{"rule": "/\160ay"})`, '/pay'],
    [String.raw`@app.route(rule=r"/\x70ay")`, String.raw`/\x70ay`],
    [String.raw`@app.post("/\x70ay")`, '/pay'],
    [String.raw`@app.get('/api\_status')`, String.raw`/api\_status`],
    [String.raw`@router.get("/\q\8\x70ay")`, String.raw`/\q\8pay`],
    [String.raw`@app.route(rule=f"/x\_{{id}}")`, String.raw`/x\_{id}`],
    ['@router.get("")', ''],
    ['@router.get(f"/items")', '/items'],
    ['@app.route(rule=F"/archive/{{id}}")', '/archive/{id}'],
    ['@app.route(rule="/api" f"/items")', '/api/items'],
    ['@app.post(f"/\\x70ay")', '/pay'],
    ['@router.get(rF"/\\x70ay/{{id}}")', '/\\x70ay/{id}'],
  ])('extracts exactly one path from %s', (decorator, expected) => {
    expect(pathsOf(decorator)).toEqual([expected]);
  });

  it.each([
    '@app.route(rule=f"/{user}", methods=["GET"])',
    String.raw`@app.get("/bad\x7")`,
    String.raw`@app.get("/bad\u123")`,
    String.raw`@app.get("/bad\U00110000")`,
    String.raw`@app.get("/name\N{LATIN CAPITAL LETTER A}")`,
    String.raw`@router.get(f"/api\_{user}")`,
    '@app.route(f"/{user}", methods=["GET"])',
    '@router.get(f"/{{{user}}}")',
    '@router.get(fr"/{user!r}")',
    '@app.route(rule=f"/{2 + 2}")',
    '@app.route(rule=settings.PATH, methods=["PUT"])',
    '@app.route(rule="/api" + ("/" f"{user}"))',
    '@app.route(rule="/api" + (make_path()))',
    '@app.route(rule="/api" + ("/pay",))',
    '@app.route(**{"ｒule": "/literal"})',
    '@app.route(make_path(), endpoint="/other")',
    '@app.route(*args, endpoint="/other")',
    '@app.route(*("/a", "/b"))',
    '@app.route(*[make_path()])',
    '@app.route(*(), *[])',
    '@app.route(*(), *args, *["/guess"])',
    '@app.route(*["/guess"], *args)',
    '@app.route(*["/a"], *("/b",))',
    '@app.route(*())',
    '@router.get(rule="/not-a-path")',
    '@router.api_route(rule="/x", methods=["POST"])',
    '@app.route(**{"endpoint": "/other", "methods": ["POST"]})',
    '@app.route(**{"rule": "/old", "rule": make_path()})',
    '@app.route(**{"rule": "/old", "methods": verbs, **opts})',
    '@app.route(**{"rule": "/old", key: value, "methods": verbs})',
    '@app.route(**({"rule": "/old"} | opts))',
    '@app.route(**{"rule": "/old", **{**opts, "methods": ["GET"]}})',
    '@app.route(**{"rule": f"/{name}"})',
    '@app.route(**{f"{key}rule": "/unknown"})',
  ])('does not guess the path of %s', (decorator) => {
    expect(pathsOf(decorator)).toEqual([]);
  });
});
