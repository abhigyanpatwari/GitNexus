import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assertIncludes,
  edgeSet,
  getNodesByLabel,
  getRelationships,
  useDirectoryFixture,
} from '../support/fixtures.js';
import { compareCodeUnits } from '../../compare.mjs';

// ---------------------------------------------------------------------------
// Heritage: relative imports + class inheritance
// ---------------------------------------------------------------------------
describe('Python relative import & heritage resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-pkg');

  it('classifies top-level functions separately from class methods', () => {
    assert.deepEqual(getNodesByLabel(result(), 'Class'), ['AuthService', 'BaseModel', 'User']);
    assert.deepEqual(getNodesByLabel(result(), 'Function'), ['process_model']);
    assert.deepEqual(getNodesByLabel(result(), 'Method'), [
      'authenticate',
      'get_name',
      'save',
      'validate',
    ]);
  });

  it('emits exactly 1 EXTENDS edge: User → BaseModel', () => {
    const extends_ = getRelationships(result(), 'EXTENDS');
    assert.equal(extends_.length, 1);
    assert.equal(extends_[0].source, 'User');
    assert.equal(extends_[0].target, 'BaseModel');
  });

  it('resolves all 3 relative imports', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    assert.equal(imports.length, 3);
    assert.deepEqual(edgeSet(imports), [
      'auth.py → user.py',
      'helpers.py → base.py',
      'user.py → base.py',
    ]);
  });

  it('no OVERRIDES edges target Property nodes', () => {
    const overrides = getRelationships(result(), 'METHOD_OVERRIDES');
    for (const edge of overrides) {
      const target = result().graph.getNode(edge.rel.targetId);
      assert.ok(target);
      assert.notEqual(target.label, 'Property');
    }
  });
});

describe('Python global nested declarations bind at module scope (#3502)', () => {
  const result = useDirectoryFixture('lang-resolution/python-global-nested-def');

  it('resolves global class declarations from a sibling caller', () => {
    const method = result().graph.getNode('Method:main.py:Published.published_ping#0');
    assert.equal(method?.label, 'Method');
    assert.equal(method?.properties.filePath, 'main.py');
  });

  it('publishes class-owned global functions and classes without creating a method', () => {
    const definition = result().graph.getNode('Function:main.py:Installer.class_target#1');
    assert.equal(definition?.label, 'Function');
    assert.equal(definition?.properties.parameterCount, 1);
    assert.equal(result().graph.getNode('Class:main.py:Installer.ClassTarget')?.label, 'Class');
    assert.equal(
      result().graph.getNode('Method:main.py:Installer.ClassTarget.class_ping#0')?.label,
      'Method',
    );
    assert.ok(!getNodesByLabel(result(), 'Method').includes('class_target'));
  });
});

// ---------------------------------------------------------------------------
// Qualified / generic bases (#1951). An earlier synth DROPPED these shapes —
// only bare `identifier` bases emitted, so production silently omitted their
// inheritance edges. service.py exercises the three now-handled shapes plus a
// bare control, each base defined in a sibling module:
//   - Service: `base_mod.Model`   (attribute base, trailing id -> Model)
//   - Nested:  `a.b.Base`         (nested attribute base, recurse -> Base)
//   - Gen:     `Container[str]`   (subscript base, value: field -> Container)
//   - Plain:   `Container`        (bare control, byte-identical capture)
// Scope-resolution (the single path since #942) owns these edges; the synth's
// bare-name text is asserted to match the documented per-shape reduction.
// ---------------------------------------------------------------------------
describe('Python qualified-base heritage resolution (#1951)', () => {
  const result = useDirectoryFixture('lang-resolution/python-qualified-base');

  it('emits EXTENDS edges for attribute / nested-attribute / subscript / bare bases', () => {
    const extends_ = getRelationships(result(), 'EXTENDS');
    assert.deepEqual(edgeSet(extends_), [
      'Gen → Container',
      'Nested → Base',
      'Plain → Container',
      'Service → Model',
    ]);
  });

  it('emits no IMPLEMENTS edges (Python has no interfaces)', () => {
    const implements_ = getRelationships(result(), 'IMPLEMENTS');
    assert.equal(implements_.length, 0);
  });

  it('all heritage edges point to real graph nodes', () => {
    for (const edge of getRelationships(result(), 'EXTENDS')) {
      const target = result().graph.getNode(edge.rel.targetId);
      assert.ok(target);
      assert.equal(target.properties.name, edge.target);
    }
  });
});

// ---------------------------------------------------------------------------
// Ambiguous: Handler in two packages, relative import disambiguates
// ---------------------------------------------------------------------------
describe('Python ambiguous symbol resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-ambiguous');

  it('detects 2 Handler classes', () => {
    const classes = getNodesByLabel(result(), 'Class');
    assert.equal(classes.filter((n) => n === 'Handler').length, 2);
    assert.ok(classes.includes('UserHandler'));
  });

  it('resolves EXTENDS to models/handler.py (not other/handler.py)', () => {
    const extends_ = getRelationships(result(), 'EXTENDS');
    assert.equal(extends_.length, 1);
    assert.equal(extends_[0].source, 'UserHandler');
    assert.equal(extends_[0].target, 'Handler');
    assert.equal(extends_[0].targetFilePath, 'models/handler.py');
  });

  it('import edge points to models/ not other/', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    assert.equal(imports.length, 1);
    assert.equal(imports[0].targetFilePath, 'models/handler.py');
  });

  it('all heritage edges point to real graph nodes', () => {
    for (const edge of getRelationships(result(), 'EXTENDS')) {
      const target = result().graph.getNode(edge.rel.targetId);
      assert.ok(target);
    }
  });
});

describe('Python call resolution with arity filtering', () => {
  const result = useDirectoryFixture('lang-resolution/python-calls');

  it('resolves run → write_audit to one.py via arity narrowing', () => {
    const calls = getRelationships(result(), 'CALLS');
    assert.deepEqual(
      calls.map((edge) => edge.rel.reason),
      ['import-resolved'],
    );
  });
});

// ---------------------------------------------------------------------------
// Member-call resolution: obj.method() resolves through pipeline
// ---------------------------------------------------------------------------
describe('Python member-call resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-member-calls');

  it('classifies regular and dunder class-body functions as Method nodes', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assertIncludes(getNodesByLabel(result(), 'Method'), ['save', '__getitem__']);
    assert.ok(!getNodesByLabel(result(), 'Function').includes('save'));
    assert.ok(!getNodesByLabel(result(), 'Function').includes('__getitem__'));
  });
});

// ---------------------------------------------------------------------------
// Receiver-constrained resolution: typed variables disambiguate same-named methods
// ---------------------------------------------------------------------------
describe('Python receiver-constrained resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-receiver-resolution');

  it('detects User and Repo classes, both with save methods', () => {
    assert.ok(getNodesByLabel(result(), 'Class').includes('User'));
    assert.ok(getNodesByLabel(result(), 'Class').includes('Repo'));
    const saveFns = getNodesByLabel(result(), 'Method').filter((m) => m === 'save');
    assert.equal(saveFns.length, 2);
  });
});

// ---------------------------------------------------------------------------
// Named import disambiguation: two modules export same name, from-import resolves
// ---------------------------------------------------------------------------
describe('Python named import disambiguation', () => {
  const result = useDirectoryFixture('lang-resolution/python-named-imports');

  it('emits IMPORTS edge to format_upper.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const appImport = imports.find((e) => e.source === 'app.py');
    assert.ok(appImport);
    assert.equal(appImport.targetFilePath, 'format_upper.py');
  });
});

// ---------------------------------------------------------------------------
// Alias import resolution: from x import User as U resolves U → User
// ---------------------------------------------------------------------------
describe('Python alias import resolution', () => {
  const result = useDirectoryFixture('lang-resolution/python-alias-imports');

  it('detects User and Repo classes', () => {
    assert.deepEqual(getNodesByLabel(result(), 'Class'), ['Repo', 'User']);
  });

  it('emits exactly 1 IMPORTS edge: app.py → models.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    assert.equal(imports.length, 1);
    assert.equal(imports[0].sourceFilePath, 'app.py');
    assert.equal(imports[0].targetFilePath, 'models.py');
  });
});

// ---------------------------------------------------------------------------
// Plain import alias: import models as m → m.User() resolves to models.py
// ---------------------------------------------------------------------------
describe('Python plain import alias resolution (import X as Y)', () => {
  const result = useDirectoryFixture('lang-resolution/python-plain-import-alias');

  it('detects User classes in both models.py and auth.py', () => {
    const classes = getNodesByLabel(result(), 'Class');
    assert.ok(classes.includes('User'));
    assert.ok(classes.includes('Repo'));
  });

  it('emits IMPORTS edges: app.py → models.py and app.py → auth.py', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const importFiles = imports
      .filter((i) => i.sourceFilePath === 'app.py')
      .map((i) => i.targetFilePath)
      .sort(compareCodeUnits);
    assert.deepEqual(importFiles, ['auth.py', 'models.py']);
  });
});

// ---------------------------------------------------------------------------
// Same-name collision: import X as alias; alias.func() where caller is also named func
// Issue #417 — module-alias disambiguation must override same-file tier
// ---------------------------------------------------------------------------
describe('Python same-name collision via module alias (Issue #417)', () => {
  const result = useDirectoryFixture('lang-resolution/python-same-name-collision');

  it('emits IMPORTS edge: router.py → metrics.py (module alias registered)', () => {
    const imports = getRelationships(result(), 'IMPORTS');
    const metricsImport = imports.find(
      (i) => i.sourceFilePath === 'router.py' && i.targetFilePath === 'metrics.py',
    );
    assert.notEqual(metricsImport, undefined);
  });
});
