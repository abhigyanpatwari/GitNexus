import Parser from 'tree-sitter';
import Python from 'tree-sitter-python';
import { describe, expect, it } from 'vitest';
import { pythonDecoratorRouteMethods } from '../../src/core/ingestion/route-extractors/python-decorator-handler.js';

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
    ['one method', '@app.route("/x", methods=["POST"])', ['POST']],
    ['several methods', '@app.route("/x", methods=["GET", "POST"])', ['GET', 'POST']],
    ['a tuple', '@app.route("/x", methods=("PUT", "DELETE"))', ['PUT', 'DELETE']],
    ['a set', '@app.route("/x", methods={"PATCH"})', ['PATCH']],
    ['lower case and repeats', "@app.route('/x', methods=['post', 'POST'])", ['POST']],
    ['another argument first', '@app.route("/x", endpoint="e", methods=["POST"])', ['POST']],
    ['a comment in the list', '@app.route("/x", methods=[\n  # write\n  "POST",\n])', ['POST']],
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
    ['joined lists', '@app.route("/x", methods=["GET"] + ["PUT", "POST"])', ['GET', 'PUT', 'POST']],
    ['a list joined to a variable', '@app.route("/x", methods=["GET"] + EXTRA)', ['GET', '*']],
    ['methods after an unpacked list', '@app.route("/x", methods=[*BASE, "POST"])', ['*', 'POST']],
  ])('reads %s', (_name, decorator, expected) => {
    expect(methodsOf(decorator)).toEqual(expected);
  });

  it.each([
    ['no methods argument', '@app.route("/x")'],
    ['methods=None', '@app.route("/x", methods=None)'],
    ['methods=(None)', '@app.route("/x", methods=(None))'],
  ])('defaults to GET with %s', (_name, decorator) => {
    expect(methodsOf(decorator)).toEqual(['GET']);
  });

  it.each([
    ['a variable', '@app.route("/x", methods=ALLOWED)'],
    ['a list of variables', '@app.route("/x", methods=[FIRST, SECOND])'],
    ['another operator', '@app.route("/x", methods=["POST"] * count)'],
    ['a conditional', '@app.route("/x", methods=["POST"] if writable else ["GET"])'],
    ['joined strings in the list', '@app.route("/x", methods=["GET" + "POST"])'],
    ['joined strings', '@app.route("/x", methods="GET" + "POST")'],
    ['an f-string', '@app.route("/x", methods=[f"{verb}"])'],
    ['an empty list', '@app.route("/x", methods=[])'],
    ['unpacked options', '@app.route("/x", **{"methods": ["POST"]})'],
  ])('does not guess a method for %s', (_name, decorator) => {
    expect(methodsOf(decorator)).toEqual(['*']);
  });

  it.each(['@app.post("/x")', '@router.get("/x")', '@app.tool()', '@route', '@app.route'])(
    'leaves %s to the decorator name',
    (decorator) => {
      expect(methodsOf(decorator)).toBeUndefined();
    },
  );
});
