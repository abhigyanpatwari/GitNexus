import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { entryOf, fixtureEntries, manifest, pythonBin, runCPythonReport } from './check.mjs';
import {
  comparePythonReports,
  pythonProductReport,
  verifyDriverCoverage,
} from './python-comparison.mjs';

const pythonReportScript = fileURLToPath(new URL('./python-report.py', import.meta.url));
const fixtureFile = 'sample.py';
const dirs = [];

test('a project driver accounts for all source calls and its external or raising observations', () => {
  const report = runReport('def run():\n    len([])\n\ndef hidden():\n    len([])\n');
  const gap = report.calls.find((site) => site.start === '5:4');
  assert.throws(() => verifyDriverCoverage(report, {}), /did not exercise sample.py:5:4\.\.5:11/);
  assert.throws(
    () => verifyDriverCoverage(report, { unexecuted: [gap] }),
    /Unpinned CPython external at sample.py:2:4\.\.2:11/,
  );
  verifyDriverCoverage(report, { unexecuted: [gap], negativeSites: report.observations });
});

function writeFixture(source, encoding = 'utf8') {
  const dir = mkdtempSync(path.join(tmpdir(), 'gitnexus-py-conformance-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, fixtureFile), source, encoding);
  return dir;
}
after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function runReport(source, entry = 'from sample import run; run()', encoding) {
  return runCPythonReport(writeFixture(source, encoding), entry);
}

const generatedClasses = [
  ['type', "Generated = type('Generated', (), {'__module__': __name__})", ''],
  [
    'types.new_class',
    "import types\ndef init(ns): ns['__module__'] = __name__\nGenerated = types.new_class('Generated', exec_body=init)",
    '',
  ],
  [
    'metaclass __call__',
    `class Maker(type):
    def __call__(cls): return type('Generated', (), {'__module__': __name__})
class Factory(metaclass=Maker): pass
Generated = Factory()`,
    '',
  ],
  ['enum.Enum', "import enum\nGenerated = enum.Enum('Generated', 'A B')", '1'],
  [
    'collections.namedtuple',
    "from collections import namedtuple\nGenerated = namedtuple('Generated', 'x')",
    '1',
  ],
  [
    'dataclasses.make_dataclass',
    "from dataclasses import make_dataclass\nGenerated = make_dataclass('Generated', [], module=__name__)",
    '',
  ],
];

for (const [factory, setup, args] of generatedClasses) {
  test(`a fixture class created by ${factory} without a source line has no indexed target`, () => {
    const call = `Generated(${args})`;
    const report = runReport(
      `${setup}\n\ndef run():\n    return ${call}\n`,
      "import sample\nassert sample.Generated.__module__ == sample.__name__\nassert sample.Generated.__dict__.get('__firstlineno__') is None\nsample.run()",
    );
    const runLine = setup.split('\n').length + 2;
    const owner = `${fixtureFile}#${runLine}:0`;
    const line = runLine + 1;
    assert.deepEqual(
      report.observations.filter((site) => site.owner === owner),
      [
        {
          file: fixtureFile,
          owner,
          start: `${line}:11`,
          end: `${line}:${11 + call.length}`,
          status: 'external',
        },
      ],
    );
    assert.deepEqual(
      report.sites.filter((site) => site.owner === owner),
      [],
    );
    assert.deepEqual(
      report.edges.filter((edge) => edge.from === owner),
      [],
    );
  });
}

// Model the product's actual edge IDs; aggregate pairs need independent
// per-site resolution outcomes, including the second occurrence of one pair.
function pipelineFor(reference, sites, outcomes = []) {
  const nodes = new Map();
  for (const d of reference.declarations) {
    const col = Number(d.target.slice(d.target.lastIndexOf(':') + 1));
    nodes.set(d.target, {
      id: d.target,
      label: 'Function',
      properties: {
        filePath: d.file,
        startLine: d.line - 1,
        startColumn: col,
        name: d.name,
      },
    });
    nodes.set(d.file, { id: d.file, label: 'File', properties: { filePath: d.file } });
  }
  const edges = sites.map(({ owner, target, start, end }) => ({
    sourceId: owner,
    targetId: target,
    id: `rel:CALLS:${owner}->${target}` + (start ? `:${start}:${end}` : ''),
  }));
  return {
    resolutionOutcomes: outcomes,
    graph: { getNode: (id) => nodes.get(id), iterRelationshipsByType: () => edges },
  };
}

const program = `class Base:
    def ping(self): return 1
class Child(Base):
    def ping(self): return super().ping()
def decorate(fn):
    def wrapped(): return fn()
    return wrapped
@decorate
def decorated(): return 2
def target(): return 3
def run(flag):
    alias = target
    _ = '🚀'; alias(); [target() for _ in range(2)]
    decorated(); Child().ping()
    if flag: target()`;
let reference;
before(() => {
  reference = runReport(program, 'from sample import run; run(False)');
});

function checkEdges(ref, rows, outcomes = [], config = {}) {
  comparePythonReports(ref, pythonProductReport(ref, pipelineFor(ref, rows, outcomes)), config);
}

for (const [description, start, end, target] of [
  ['alias', '13:14', '13:21', '10:0'],
  ['inlined comprehension', '13:24', '13:32', '10:0'],
  ['decorated call', '14:4', '14:15', '6:4'],
  ['wrapped call', '6:26', '6:30', '9:0'],
  ['super method', '4:27', '4:41', '2:4'],
]) {
  test(`${description} rejects a different declaration at its exact UTF-16 range`, () => {
    const correct = reference.sites.find((site) => site.start === start && site.end === end);
    assert.equal(correct?.target, `sample.py#${target}`);
    checkEdges(reference, reference.sites);
    const wrong = reference.sites.map((site) =>
      site === correct ? { ...site, target: 'sample.py#5:0' } : site,
    );
    assert.throws(
      () => checkEdges(reference, wrong),
      new RegExp(`sample\\.py:${start}\\.\\.${end}`),
    );
  });
}

test('a missing call site fails while another occurrence still publishes the same pair', () => {
  assert.throws(
    () =>
      checkEdges(
        reference,
        reference.sites.filter((site) => site.start !== '13:24'),
      ),
    /Missing from GitNexus: sample\.py:13:24\.\.13:32/,
  );
});

test('an extra edge at an unexecuted site fails even if the caller and target already matched', () => {
  const dead = reference.calls.find((site) => site.start === '15:13');
  assert.ok(dead);
  const extra = { ...dead, target: 'sample.py#10:0' };
  assert.throws(
    () => checkEdges(reference, [...reference.sites, extra]),
    /Unexpected in GitNexus: sample\.py:15:13\.\.15:21/,
  );
});

test('an extra owner at an executed site is not covered by a correct edge', () => {
  const extra = {
    ...reference.sites.find((site) => site.start === '13:14'),
    owner: 'sample.py#6:4',
  };
  assert.throws(
    () => checkEdges(reference, [...reference.sites, extra]),
    /Unexpected in GitNexus: sample\.py:13:14\.\.13:21/,
  );
});

test('collapsed edges require site evidence and still reject an extra unexecuted resolution', () => {
  const target = 'sample.py#10:0';
  const same = reference.sites.filter((site) => site.target === target);
  const rows = [
    ...reference.sites.filter((site) => site.target !== target),
    { owner: same[0].owner, target },
  ];
  function outcome(site) {
    const [startLine, startCol] = site.start.split(':').map(Number);
    const [endLine, endCol] = site.end.split(':').map(Number);
    return {
      kind: 'resolved',
      targetId: target,
      filePath: site.file,
      name: 'alias',
      range: { startLine, startCol, endLine, endCol },
    };
  }
  const claims = same.map(outcome);
  checkEdges(reference, rows, claims);
  assert.throws(() => checkEdges(reference, rows, claims.slice(1)), /13:14\.\.13:21/);
  const dead = reference.calls.find((site) => site.start === '15:13');
  assert.throws(() => checkEdges(reference, rows, [...claims, outcome(dead)]), /15:13\.\.15:21/);
});

test('source bindings locate repeated free calls without diagnostic outcomes', () => {
  const ref = runReport('def target(): return 1\ndef run(): return target(), target()');
  const [first, second] = ref.sites;
  const pipeline = pipelineFor(ref, [{ owner: first.owner, target: first.target }]);
  pipeline.freeCallBindings = [first, second].map((site) => {
    const [startLine, startCol] = site.start.split(':').map(Number);
    const [endLine, endCol] = site.end.split(':').map(Number);
    return {
      filePath: site.file,
      targetId: site.target,
      range: { startLine, startCol, endLine, endCol },
    };
  });
  const compare = () => comparePythonReports(ref, pythonProductReport(ref, pipeline));
  compare();
  pipeline.freeCallBindings.pop();
  assert.throws(compare, /Missing from GitNexus: sample\.py:2:28\.\.2:36/);
});

test('a shadowed class name cannot borrow a constructor call from the same caller', async () => {
  const dir = writeFixture(
    'from models import Shadowed as Real\nfrom models import *\nfrom values import *\n\ndef run():\n    Real(1)\n    Shadowed(1)\n',
  );
  writeFileSync(
    path.join(dir, 'models.py'),
    'class Shadowed:\n    def __init__(self, value): self.value = value\n',
  );
  writeFileSync(path.join(dir, 'values.py'), 'Shadowed = 1\n');
  const ref = runCPythonReport(dir, 'from sample import run\ntry: run()\nexcept TypeError: pass');
  assert.deepEqual(
    ref.sites.map((s) => [s.start, s.end, s.target]),
    [['6:4', '6:11', 'models.py#1:0']],
  );
  assert.deepEqual(
    ref.observations.map((s) => [s.start, s.end, s.exception]),
    [['7:4', '7:15', 'TypeError']],
  );
  const { runPythonPipeline } = await import('./free-call-bindings.mjs');
  const pipeline = await runPythonPipeline(dir, () => {}, { skipGraphPhases: true });
  assert.deepEqual(pipeline.resolutionOutcomes, []);
  comparePythonReports(ref, pythonProductReport(ref, pipeline));
});

test('both targets at a polymorphic site are mandatory and an extra dispatch target fails', () => {
  const ref = runReport(
    'def one(): pass\ndef two(): pass\ndef run(fn): fn()',
    'from sample import *; run(one); run(two)',
  );
  assert.deepEqual(
    ref.sites.map((s) => [s.start, s.end, s.target]),
    [
      ['3:13', '3:17', 'sample.py#1:0'],
      ['3:13', '3:17', 'sample.py#2:0'],
    ],
  );
  assert.throws(() => checkEdges(ref, ref.sites.slice(1)), /3:13\.\.3:17/);
  assert.throws(
    () => checkEdges(ref, [...ref.sites, { ...ref.sites[0], target: 'sample.py#3:0' }]),
    /3:13\.\.3:17/,
  );
});

test('a dynamic call can decline several named targets while every other target remains required', () => {
  const ref = runReport(
    'def one(): pass\ndef two(): pass\ndef three(): pass\ndef invoke(fn): fn()',
    'from sample import *; invoke(one); invoke(two); invoke(three)',
  );
  const [one, two, three] = ref.sites;
  assert.equal(ref.sites.length, 3);
  const decline = {
    file: one.file,
    start: one.start,
    end: one.end,
    targets: [one.target, two.target],
    reason: 'Two callable inputs lack a static binding',
    product: 'dynamic dispatch control',
  };
  const config = { declines: [decline] };
  checkEdges(ref, [three], [], config);
  assert.throws(() => checkEdges(ref, [], [], config), /4:16\.\.4:20/);
  assert.throws(() => checkEdges(ref, [one, three], [], config), /4:16\.\.4:20/);
  assert.throws(
    () =>
      checkEdges(ref, [three], [], {
        declines: [{ ...decline, targets: [one.target, one.target] }],
      }),
    /not observed by CPython/,
  );
});

test('raised lookups, argument rejection and external calls cannot acquire a fixture edge', () => {
  const ref = runReport(`def required(arg): pass
def run():
    for _ in range(1):
        try: missing()
        except NameError: pass
    try: required()
    except TypeError: pass
    try: object().unknown()
    except AttributeError: pass
    print('fixture output')`);
  const negatives = [
    ['4:13', '4:22', 'NameError'],
    ['6:9', '6:19', 'TypeError'],
    ['8:9', '8:27', 'AttributeError'],
    ['10:4', '10:27'],
  ];
  assert.equal(ref.sites.length, 0);
  for (const [start, end, exception] of negatives) {
    const status = exception ? 'raises' : 'external';
    const config = { negativeSites: [{ file: fixtureFile, start, end, status, exception }] };
    checkEdges(ref, [], [], config);
    const call = ref.calls.find((s) => s.start === start && s.end === end);
    assert.throws(
      () => checkEdges(ref, [{ ...call, target: 'sample.py#1:0' }], [], config),
      new RegExp(`${start}\\.\\.${end}`),
    );
  }
});

test('a lookup that fails while evaluating a callee subscript is attributed to its call', () => {
  const ref = runReport(`def f():
    raise KeyError('k')
class Box:
    attr = {}
table = {'a': {}}
obj = Box()
def run():
    try: table[missing]()
    except NameError: pass
    try: obj.attr[missing]()
    except NameError: pass
    try: table['a'][missing]()
    except NameError: pass
    try: table[missing:3]()
    except NameError: pass
    try: table[1 + missing]()
    except NameError: pass
    try: table[obj.nope]()
    except AttributeError: pass
    try: table[f()]()
    except KeyError: pass
    try: missing()
    except NameError: pass
    try: obj.nope()
    except AttributeError: pass`);
  const raised = ref.observations
    .filter((site) => site.status === 'raises')
    .map((site) => [site.start, site.end, site.exception]);
  assert.deepEqual(raised, [
    ['8:9', '8:25', 'NameError'],
    ['10:9', '10:28', 'NameError'],
    ['12:9', '12:30', 'NameError'],
    ['14:9', '14:27', 'NameError'],
    ['16:9', '16:29', 'NameError'],
    ['18:9', '18:26', 'AttributeError'],
    ['20:15', '20:18', 'KeyError'],
    ['22:9', '22:18', 'NameError'],
    ['24:9', '24:19', 'AttributeError'],
  ]);
});

test('a rejected argument does not execute its outer call; entering a raising body proves its target', () => {
  const ref = runReport(
    'def bad(x): raise ValueError(x)\ndef outer(x): pass\ndef run():\n    try: outer(bad(1))\n    except ValueError: pass',
  );
  assert.deepEqual(
    ref.sites.map((s) => [s.start, s.end, s.target]),
    [['4:15', '4:21', 'sample.py#1:0']],
  );
});

test('implicit property and builtin callbacks have no explicit call edge to the callback body', () => {
  const ref = runReport(`class Model:
    @property
    def value(self): return 1
def outer(v): return v
def run():
    return outer(Model().value), list(map(outer, [0]))`);
  assert.deepEqual(
    ref.sites.map((s) => [s.start, s.end, s.target]),
    [
      ['6:17', '6:24', 'sample.py#1:0'],
      ['6:11', '6:31', 'sample.py#4:0'],
    ],
  );
});

test('generator creation and calls inside it are located independently of next() and list()', () => {
  const ref = runReport(
    'def target(): return 1\ndef gen():\n    yield target()\ndef run():\n    it = gen()\n    return list(it)',
  );
  assert.deepEqual(
    ref.sites.map((s) => [s.start, s.end, s.target]),
    [
      ['5:9', '5:14', 'sample.py#2:0'],
      ['3:10', '3:18', 'sample.py#1:0'],
    ],
  );
});

test('module recursion, starred arguments and synthetic entry have distinct owners', () => {
  const ref = runReport(
    'def target(d):\n    if d: target(d=0)\ntarget(*(1,))',
    'from sample import target; target(0)',
  );
  assert.deepEqual(ref.edges, [
    { from: 'sample.py', to: 'sample.py#1:0' },
    { from: 'sample.py#1:0', to: 'sample.py#1:0' },
  ]);
});

test('same-line lambdas have distinct declarations and act as callers', () => {
  const ref = runReport(
    'def target(): pass\ndef run():\n    a, b = lambda: target(), lambda: 2\n    a(); b()',
  );
  assert.deepEqual(
    ref.sites.map((s) => s.target),
    ['sample.py#3:11', 'sample.py#1:0', 'sample.py#3:29'],
  );
  assert.equal(ref.sites[1].owner, 'sample.py#3:11');
});

test('PEP 263, BOM, physical newlines and astral text preserve UTF-16 coordinates', () => {
  const latin1 = runReport(
    '# coding: latin-1\ndef target(): pass\n_="café"; target()',
    'import sample',
    'latin1',
  );
  const unicode = runReport(
    '\uFEFFdef target(): pass\r\ndef run():\r\n    _="a\u2028b"\r\n    _="🚀"; target()',
  );
  assert.deepEqual([latin1.sites[0].start, latin1.sites[0].end], ['3:10', '3:18']);
  assert.deepEqual([unicode.sites[0].start, unicode.sites[0].end], ['4:12', '4:20']);
});

test('multiline method instructions map to full AST ranges, including nested constructor calls', () => {
  const ref = runReport(
    'class User:\n    def sávé(self): pass\nclass Repo:\n    def get_user(self): return User()\ndef run():\n    return (Repo()\n            .get_user()\n            .sávé())',
  );
  assert.deepEqual(
    ref.sites.filter((s) => s.start === '6:12').map((s) => s.end),
    ['6:18', '7:23', '8:19'],
  );
});

test('multiline Unicode method calls match the graph with non-ASCII text before the attribute', async () => {
  const dir = writeFixture(`class Boîte:
    def sávé(self, value): return value

def choose(label, obj: Boîte) -> Boîte: return obj

def simple(obj: Boîte):
    return (obj
            .sávé("ok"))

def prefixed(obj: Boîte):
    return (choose(
        "🚀é", obj).sávé("β"))

def run():
    obj = Boîte()
    assert simple(obj) == "ok"
    assert prefixed(obj) == "β"
`);
  const reference = runCPythonReport(dir, 'from sample import run; run()');
  assert.deepEqual(
    reference.sites
      .filter((site) => site.target === 'sample.py#2:4')
      .map((site) => [site.start, site.end]),
    [
      ['7:12', '8:23'],
      ['11:12', '12:29'],
    ],
  );
  const { runPythonPipeline } = await import('./free-call-bindings.mjs');
  const pipeline = await runPythonPipeline(dir, () => {}, { skipGraphPhases: true });
  comparePythonReports(reference, pythonProductReport(reference, pipeline));
});

test('the instruction cache is scoped to the source file lifetime', () => {
  const checks = fileURLToPath(new URL('./test_python_source.py', import.meta.url));
  const result = spawnSync(pythonBin(), ['-E', '-S', '-B', checks], {
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
});

test('decorator factory and application get separate ranges despite sharing bytecode positions', () => {
  const ref = runReport(
    'def factory():\n    def apply(fn): return fn\n    return apply\n@factory()\ndef run(): pass',
  );
  assert.deepEqual(
    ref.sites.map((s) => [s.start, s.end, s.target]),
    [
      ['4:1', '4:10', 'sample.py#1:0'],
      ['4:0', '4:10', 'sample.py#2:4'],
    ],
  );
});

for (const launch of [
  'from threading import Thread; Thread(target=lambda: None).start()',
  'from _thread import start_new; start_new(lambda: None, ())',
  'from functools import partial; from _thread import start_new; partial(start_new, lambda: None, ())()',
  'from contextvars import Context; from threading import Thread; Context().run(Thread(target=lambda: None).start)',
]) {
  test(`thread launch through ${launch.split(';')[0]} fails even when fixture code catches the exception`, () => {
    const dir = writeFixture(
      `def target(): pass\ndef run():\n    target()\n    try: ${launch}\n    except RuntimeError: pass`,
    );
    const result = spawnSync(
      pythonBin(),
      ['-E', '-S', '-B', pythonReportScript, dir, 'from sample import run; run()'],
      { encoding: 'utf8', timeout: 5000 },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Fixture-created threads are unsupported/);
  });
}

test('blank compiler exclusions leave fixed and inline fixtures runnable', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'python-blank-exclusion-'));
  dirs.push(dir);
  const file = path.join(dir, 'fixtures.json');
  const runnable = { entry: 'pass', sites: 0, edges: 0, compilerExclusion: ' \t ' };
  const excluded = { compilerExclusion: 'requires an external service', product: 'product case' };
  writeFileSync(file, JSON.stringify({ fixed: runnable, 'inline/sample': runnable, excluded }));
  const configs = manifest(file);
  assert.equal(fixtureEntries(configs).length, 3);
  assert.equal(configs.fixed.compilerExclusion, undefined);
  assert.equal(configs['inline/sample'].compilerExclusion, undefined);
  assert.equal(configs.excluded.compilerExclusion, excluded.compilerExclusion);
});

test('the manifest requires pinned counts, an entry or named product exclusion, and rejects name selectors', () => {
  assert.throws(() => fixtureEntries({}), /at least one fixture/);
  for (const config of [
    { entry: 'pass' },
    { compilerExclusion: 'unimportable' },
    { entry: 'pass', names: [] },
  ]) {
    assert.throws(() => fixtureEntries({ fixture: config }));
  }
  assert.equal(
    fixtureEntries({ fixture: { entry: 'import empty', sites: 0, edges: 0 } }).length,
    1,
  );
});

test('an empty entry or interpreter setting counts as absent everywhere', () => {
  const driver = 'descriptor-binding.py';
  const config = { driver, sites: 0, edges: 0 };
  for (const entry of ['', '  ']) {
    const both = { ...config, entry };
    assert.equal(fixtureEntries({ fixture: both }).length, 1);
    assert.match(entryOf(both), /^import binding/);
    assert.throws(
      () => fixtureEntries({ fixture: { entry, sites: 0, edges: 0 } }),
      /one entry or driver/,
    );
    assert.equal(
      fixtureEntries({
        fixture: { entry, compilerExclusion: 'x', product: 'p', sites: 0, edges: 0 },
      }).length,
      1,
    );
  }
  assert.equal(entryOf({ entry: 'import empty' }), 'import empty');
  const saved = process.env.PYTHON_BIN;
  try {
    for (const value of ['', '  ']) {
      process.env.PYTHON_BIN = value;
      assert.equal(pythonBin(), 'python3');
    }
    process.env.PYTHON_BIN = 'python3.13';
    assert.equal(pythonBin(), 'python3.13');
    delete process.env.PYTHON_BIN;
    assert.equal(pythonBin(), 'python3');
  } finally {
    if (saved === undefined) delete process.env.PYTHON_BIN;
    else process.env.PYTHON_BIN = saved;
  }
});

test('callable operands are recorded for positional and keyword arguments only', () => {
  const ref = runReport(
    `def target(): pass
def wrap(*args, **kwargs): pass
def run(args, kwargs, mod):
    wrap(target)
    wrap(dependency=target)
    wrap(use_cache=target)
    wrap(dependency=mod.attr)
    wrap(*args)
    wrap(**kwargs)
    wrap(dependency=wrap(target))
    wrap(dependency=wrap(dependency=target))
    wrap(dependency=1)`,
    'import sample',
  );
  assert.deepEqual(
    ref.operands.map(({ source, keyword }) => [source, keyword ?? null]),
    [
      ['target', null],
      ['target', 'dependency'],
      ['target', 'use_cache'],
      ['mod.attr', 'dependency'],
      ['target', null],
      ['target', 'dependency'],
    ],
  );
  const [positional, keyword] = ref.operands;
  assert.deepEqual([positional.start, positional.end], ['4:9', '4:15']);
  assert.deepEqual([keyword.start, keyword.end], ['5:20', '5:26']);
});

test('a framework dependency passed by keyword is a product call named by that keyword', () => {
  const ref = runReport(
    `def get_db(): pass
def wrap(dependency=None, use_cache=None): return dependency
def handler(db=wrap(dependency=get_db), other=wrap(use_cache=get_db)): pass`,
    'import sample',
  );
  const [named, other] = ref.operands;
  assert.deepEqual([named.keyword, other.keyword], ['dependency', 'use_cache']);
  const productCall = {
    file: fixtureFile,
    start: named.start,
    end: named.end,
    owner: 'sample.py#3:0',
    target: 'sample.py#1:0',
    source: 'get_db',
    reason: 'dependency registration',
    product: 'control',
  };
  const run = (call) => {
    const config = { productCalls: [call] };
    const product = pythonProductReport(ref, pipelineFor(ref, [...ref.sites, call], []), config);
    comparePythonReports(ref, product, config);
  };
  run(productCall);
  run({ ...productCall, keyword: 'dependency' });
  assert.throws(() => run({ ...productCall, keyword: 'use_cache' }), /passed callable/);
  assert.throws(
    () => run({ ...productCall, start: other.start, end: other.end, keyword: 'dependency' }),
    /passed callable/,
  );
});

test('the pipeline result keeps its deferred phase updates after the free-call bindings are attached', async () => {
  const dir = writeFixture('def target(): pass\ndef run(): target()');
  const { runPythonPipeline } = await import('./free-call-bindings.mjs');
  const pipeline = await runPythonPipeline(dir, () => {}, { skipDerivedGraphPhases: true });
  assert.equal(typeof pipeline.runDeferredDerivedPhases, 'function');
  assert.ok(Array.isArray(pipeline.freeCallBindings));
  assert.equal(pipeline.processResult, undefined);
  await pipeline.runDeferredDerivedPhases();
  assert.notEqual(pipeline.processResult, undefined);
});

test('a pinned raising site names its exception class and an external site names none', () => {
  const ref = runReport(
    'def run():\n    try: missing()\n    except NameError: pass\n    print(1)',
    'from sample import run; run()',
  );
  const raising = ref.observations.find((site) => site.status === 'raises');
  const external = ref.observations.find((site) => site.status === 'external');
  const pin = (site, extra = {}) => ({
    file: site.file,
    start: site.start,
    end: site.end,
    status: site.status,
    ...extra,
  });
  const check = (negativeSites) => {
    const config = { negativeSites };
    checkEdges(ref, [], [], config);
    verifyDriverCoverage(ref, config);
  };
  check([pin(raising, { exception: 'NameError' }), pin(external)]);
  assert.throws(() => check([pin(raising), pin(external)]), /needs an exception class/);
  assert.throws(
    () =>
      check([pin(raising, { exception: 'NameError' }), pin(external, { exception: 'NameError' })]),
    /external site names no exception/,
  );
  assert.throws(
    () => check([pin(raising, { exception: 'TypeError' }), pin(external)]),
    /did not observe/,
  );
});

test('an exception while evaluating arguments never enters the outer call and leaves it to an unexecuted pin', () => {
  const ref = runReport(`def f(*a, **k): pass
def g(): raise KeyError('g')
def bad(): raise ValueError('bad')
def h(x): return x
def run():
    try: f(g())
    except KeyError: pass
    try: f(1, *bad())
    except ValueError: pass
    try: f(**bad())
    except ValueError: pass
    try: f(x=g())
    except KeyError: pass
    try: f(h(g()))
    except KeyError: pass
    try: f(1 / 0)
    except ZeroDivisionError: pass
    try: f(undefined_name)
    except NameError: pass`);
  // CPython never enters f: the only entered callables are the raising argument calls.
  assert.deepEqual(
    [...new Set(ref.sites.map((site) => site.target))],
    ['sample.py#2:0', 'sample.py#3:0'],
  );
  assert.deepEqual(
    ref.observations
      .filter((site) => site.status === 'raises')
      .map((site) => [site.start, site.end, site.exception]),
    [
      ['6:11', '6:14', 'KeyError'],
      ['8:15', '8:20', 'ValueError'],
      ['10:13', '10:18', 'ValueError'],
      ['12:13', '12:16', 'KeyError'],
      ['14:13', '14:16', 'KeyError'],
    ],
  );
  const reached = new Set([...ref.sites, ...ref.observations].map((site) => site.start + site.end));
  const outer = ref.calls.filter((call) => !reached.has(call.start + call.end));
  assert.deepEqual(
    outer.map((call) => call.start),
    ['6:9', '8:9', '10:9', '12:9', '14:9', '14:11', '16:9', '18:9'],
  );
  const config = {
    negativeSites: ref.observations.filter(
      (site) => site.status === 'raises' || site.status === 'external',
    ),
  };
  assert.throws(() => verifyDriverCoverage(ref, config), /did not exercise sample\.py:6:9\.\.6:15/);
  verifyDriverCoverage(ref, { ...config, unexecuted: outer });
});

test('rejects duplicate fixture registrations before one driver can overwrite another', () => {
  const dir = writeFixture('def shared(): return 42\ndef run(): return shared()');
  const entry = 'from sample import run; assert run() == 42';
  const report = runCPythonReport(dir, entry);
  const config = JSON.stringify({ entry, sites: report.sites.length, edges: report.edges.length });
  const file = path.join(dir, 'fixtures.json');
  writeFileSync(file, `{"project":${config},"project":{"entry":"pass","sites":0,"edges":0}}`);
  assert.throws(() => manifest(file), /Duplicate Python fixture: project/);
});

test('publishing a ranged edge and a collapsed edge for the same site is a duplicate', () => {
  const site = reference.sites.find((s) => s.start === '13:14');
  const duplicate = { owner: site.owner, target: site.target };
  const outcome = {
    kind: 'resolved',
    targetId: site.target,
    name: 'alias',
    filePath: site.file,
    range: { startLine: 13, startCol: 14, endLine: 13, endCol: 21 },
  };
  assert.throws(
    () => checkEdges(reference, [...reference.sites, duplicate], [outcome]),
    /Duplicate CALLS publication at sample\.py:13:14\.\.13:21/,
  );
});

test('a documented decline affects only the exact target observed by the interpreter', () => {
  const declined = reference.sites.find((s) => s.start === '13:14');
  const rows = reference.sites.filter((s) => s !== declined);
  const config = {
    declines: [{ ...declined, reason: 'Unannotated alias', product: 'alias control' }],
  };
  checkEdges(reference, rows, [], config);
  assert.throws(() => checkEdges(reference, reference.sites, [], config), /13:14\.\.13:21/);
  assert.throws(
    () =>
      checkEdges(reference, rows, [], {
        declines: [
          {
            ...declined,
            target: 'sample.py#5:0',
            reason: 'Unannotated alias',
            product: 'alias control',
          },
        ],
      }),
    /not observed by CPython/,
  );
});

test('an unexecuted exception pins the source span, positive products and continued absence of execution', () => {
  const gap = reference.calls.find((s) => s.start === '15:13');
  const config = {
    unexecuted: [
      {
        ...gap,
        reason: 'Arm disabled by this driver',
        product: 'branch control',
        targets: ['sample.py#10:0'],
      },
    ],
  };
  const all = [...reference.sites, { ...gap, target: 'sample.py#10:0' }];
  checkEdges(reference, all, [], config);
  assert.throws(() => checkEdges(reference, reference.sites, [], config), /15:13\.\.15:21/);
  const ran = runReport(program, 'from sample import run; run(True)');
  assert.throws(() => checkEdges(ran, all, [], config), /Unexecuted exception is now covered/);
});

test('callable instances, functools.partial and wrapped callables are resolved from the object', () => {
  const ref = runReport(`from functools import partial, wraps
class Action:
    def __call__(self, value=1): return value
def target(): return 1
@wraps(target)
def wrapper(): return target()
def run():
    obj = Action(); obj(); partial(obj, 2)(); wrapper()`);
  assert.deepEqual(
    ref.sites.filter((s) => s.start.startsWith('8:')).map((s) => s.target),
    ['sample.py#2:0', 'sample.py#3:4', 'sample.py#3:4', 'sample.py#6:0'],
  );
});

test('implicit context cleanup is excluded; calls from the with body retain their own sites', () => {
  const ref = runReport(
    'from contextlib import nullcontext\ndef target(): pass\ndef run():\n    with nullcontext() as value:\n        target()',
  );
  assert.deepEqual(
    ref.sites.map((s) => [s.start, s.end, s.target]),
    [['5:8', '5:16', 'sample.py#2:0']],
  );
});

test('with cleanup cannot masquerade as another invocation of the manager constructor', () => {
  const ref = runReport(
    "class Manager:\n    def __enter__(self): pass\n    def __exit__(self, *exc): raise ValueError('cleanup')\ndef run():\n    try:\n        with Manager(): pass\n    except ValueError: pass",
  );
  assert.deepEqual(
    ref.sites.map((s) => [s.start, s.end, s.target]),
    [['6:13', '6:22', 'sample.py#1:0']],
  );
  assert.ok(!ref.observations.some((site) => site.start === '6:13'));
});

test('monitoring callbacks, local events and the thread guard are released after a report', () => {
  const dir = writeFixture('def target(): pass\ndef run(): target()');
  const exercise = `import runpy, sys, threading
from pathlib import Path
sys.path.insert(0, str(Path(sys.argv[1]).parent))
reporter = runpy.run_path(sys.argv[1])
report = reporter['run_report'](Path.cwd(), 'from sample import run, target; target(); run()')
assert report['edges'] == [{'from': 'sample.py#2:0', 'to': 'sample.py#1:0'}]
from sample import run
m = sys.monitoring
m.use_tool_id(m.PROFILER_ID, 'next-user')
assert m.get_local_events(m.PROFILER_ID, run.__code__) == 0
assert m.register_callback(m.PROFILER_ID, m.events.CALL, None) is None
m.free_tool_id(m.PROFILER_ID)
thread = threading.Thread(target=lambda: None)
thread.start(); thread.join(2)
assert not thread.is_alive()`;
  const result = spawnSync(pythonBin(), ['-E', '-S', '-B', '-c', exercise, pythonReportScript], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
