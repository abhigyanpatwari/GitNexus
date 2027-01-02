/**
 * JavaScript: self/this resolution, parent resolution, super resolution
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  afterAll,
  FIXTURES,
  CROSS_FILE_FIXTURES,
  getRelationships,
  getNodesByLabel,
  getNodesByLabelFull,
  edgeSet,
  runPipelineFromRepo,
  suppressionReasonsAt,
  useFixture,
  writeFixtureRepo,
  type OutcomeSite,
  type PipelineResult,
} from '../../../support/fixtures.js';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';

// ---------------------------------------------------------------------------
// Qualified (namespaced) base (#1951): `extends ns.Base` parses as a
// class_heritage holding a member_expression (object: `ns`, property: `Base`).
// An earlier synth (synthesizeJsInheritanceReferences) dropped member_expression
// bases, emitting only for a direct identifier base, so production silently
// omitted this EXTENDS edge. It is now resolved by the base's trailing
// property_identifier (`Base`), matching the documented per-shape reduction.
// `Plain extends Base` is the bare control (its simple-base handling is
// unchanged). Scope-resolution owns these edges since #942.
// ---------------------------------------------------------------------------

describe('JavaScript qualified-base heritage resolution (#1951)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'javascript-qualified-base'), () => {});
  }, 60000);

  it('emits EXTENDS for the qualified base (ns.Base) and the bare control (Base)', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    expect(edgeSet(extends_)).toEqual(['Plain → Base', 'Service → Base']);
  });
});

// ---------------------------------------------------------------------------
// skipGraphPhases: verify pipeline works correctly when graph phases are skipped
// ---------------------------------------------------------------------------

describe('Pipeline skipGraphPhases option', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-self-this-resolution'),
      () => {},
      { skipGraphPhases: true },
    );
  }, 60000);

  it('produces graph nodes without community/process phases', () => {
    expect(getNodesByLabel(result, 'Class').length).toBeGreaterThan(0);
  });

  it('still resolves CALLS edges correctly', () => {
    const calls = getRelationships(result, 'CALLS');
    expect(calls.length).toBeGreaterThan(0);
  });

  it('omits communityResult when skipGraphPhases is true', () => {
    expect(result.communityResult).toBeUndefined();
  });

  it('omits processResult when skipGraphPhases is true', () => {
    expect(result.processResult).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// this.save() resolves to enclosing class's own save method
// ---------------------------------------------------------------------------

describe('JavaScript this resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-self-this-resolution'),
      () => {},
    );
  }, 60000);

  it('detects User and Repo classes, each with a save method', () => {
    expect(getNodesByLabel(result, 'Class')).toEqual(['Repo', 'User']);
    const saveMethods = getNodesByLabel(result, 'Method').filter((m) => m === 'save');
    expect(saveMethods.length).toBe(2);
  });

  it('resolves this.save() inside User.process to User.save, not Repo.save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.source === 'process');
    expect(saveCall).toBeDefined();
    expect(saveCall!.targetFilePath).toBe('src/models/User.js');
  });
});

// ---------------------------------------------------------------------------
// Parent class resolution: EXTENDS edge
// ---------------------------------------------------------------------------

describe('JavaScript parent resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-parent-resolution'),
      () => {},
    );
  }, 60000);

  it('detects BaseModel and User classes', () => {
    expect(getNodesByLabel(result, 'Class')).toEqual(['BaseModel', 'User']);
  });

  it('emits EXTENDS edge: User → BaseModel', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    expect(extends_.length).toBe(1);
    expect(extends_[0].source).toBe('User');
    expect(extends_[0].target).toBe('BaseModel');
  });

  it('EXTENDS edge points to real graph node', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    const target = result.graph.getNode(extends_[0].rel.targetId);
    expect(target).toBeDefined();
    expect(target!.properties.name).toBe('BaseModel');
  });
});

// ---------------------------------------------------------------------------
// Nullable receiver: JSDoc @param {User | null} strips nullable via TypeEnv
// ---------------------------------------------------------------------------

describe('JavaScript nullable receiver resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'js-nullable-receiver'), () => {});
  }, 60000);

  it('detects User and Repo classes, both with save methods', () => {
    expect(getNodesByLabel(result, 'Class')).toEqual(['Repo', 'User']);
    const saveMethods = getNodesByLabel(result, 'Method').filter((m) => m === 'save');
    expect(saveMethods.length).toBe(2);
  });

  it('resolves user.save() to src/user.js via nullable-stripped JSDoc type', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processEntities' && c.targetFilePath === 'src/user.js',
    );
    expect(userSave).toBeDefined();
  });

  it('resolves repo.save() to src/repo.js via nullable-stripped JSDoc type', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processEntities' && c.targetFilePath === 'src/repo.js',
    );
    expect(repoSave).toBeDefined();
  });

  it('emits exactly 2 save() CALLS edges (one per receiver type)', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save');
    expect(saveCalls.length).toBe(2);
  });

  it('each save() call resolves to a distinct file (no duplicates)', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save' && c.source === 'processEntities');
    const files = saveCalls.map((c) => c.targetFilePath).sort();
    expect(files).toEqual(['src/repo.js', 'src/user.js']);
  });
});

// ---------------------------------------------------------------------------
// super.save() resolves to parent class's save method
// ---------------------------------------------------------------------------

describe('JavaScript super resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-super-resolution'),
      () => {},
    );
  }, 60000);

  it('detects BaseModel, User, and Repo classes, each with a save method', () => {
    expect(getNodesByLabel(result, 'Class')).toEqual(['BaseModel', 'Repo', 'User']);
    const saveMethods = getNodesByLabel(result, 'Method').filter((m) => m === 'save');
    expect(saveMethods.length).toBe(3);
  });

  it('emits EXTENDS edge: User → BaseModel', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    expect(extends_.length).toBe(1);
    expect(extends_[0].source).toBe('User');
    expect(extends_[0].target).toBe('BaseModel');
  });

  it('resolves super.save() inside User to BaseModel.save, not Repo.save', () => {
    const calls = getRelationships(result, 'CALLS');
    const superSave = calls.find(
      (c) =>
        c.source === 'save' && c.target === 'save' && c.targetFilePath === 'src/models/Base.js',
    );
    expect(superSave).toBeDefined();
    const repoSave = calls.find(
      (c) => c.target === 'save' && c.targetFilePath === 'src/models/Repo.js',
    );
    expect(repoSave).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Chained method calls: svc.getUser().save()
// Tests that JavaScript chain call resolution correctly infers the intermediate
// receiver type from getUser()'s JSDoc @returns {User} and resolves save().
// ---------------------------------------------------------------------------

describe('JavaScript chained method call resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'javascript-chain-call'), () => {});
  }, 60000);

  it('detects User and Repo classes, and UserService', () => {
    const classes = getNodesByLabel(result, 'Class');
    expect(classes).toContain('User');
    expect(classes).toContain('Repo');
    expect(classes).toContain('UserService');
  });

  it('detects getUser and save methods', () => {
    const methods = getNodesByLabel(result, 'Method');
    expect(methods).toContain('getUser');
    expect(methods).toContain('save');
  });

  it('resolves svc.getUser().save() to User#save via chain resolution', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processUser' && c.targetFilePath?.includes('user.js'),
    );
    expect(userSave).toBeDefined();
  });

  it('does NOT resolve svc.getUser().save() to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processUser' && c.targetFilePath?.includes('repo.js'),
    );
    expect(repoSave).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Phase 8: Field/property type resolution — class field_definition capture
// ---------------------------------------------------------------------------

describe('Field type resolution (JavaScript)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'js-field-types'), () => {});
  }, 60000);

  it('detects classes: Address, Config, User', () => {
    expect(getNodesByLabel(result, 'Class')).toEqual(['Address', 'Config', 'User']);
  });

  it('detects Property nodes for JS class fields', () => {
    const properties = getNodesByLabel(result, 'Property');
    expect(properties).toContain('address');
    expect(properties).toContain('name');
    expect(properties).toContain('city');
  });

  it('emits HAS_PROPERTY edges linking fields to classes', () => {
    const propEdges = getRelationships(result, 'HAS_PROPERTY');
    expect(propEdges.length).toBe(4);
    expect(edgeSet(propEdges)).toContain('User → address');
    expect(edgeSet(propEdges)).toContain('User → name');
    expect(edgeSet(propEdges)).toContain('Address → city');
    expect(edgeSet(propEdges)).toContain('Config → DEFAULT');
  });

  it('populates field metadata (visibility, isStatic, isReadonly) on Property nodes', () => {
    const properties = getNodesByLabelFull(result, 'Property');

    const city = properties.find((p) => p.name === 'city');
    expect(city).toBeDefined();
    expect(city!.properties.visibility).toBe('public');
    expect(city!.properties.isStatic).toBe(false);
    expect(city!.properties.isReadonly).toBe(false);

    const addr = properties.find((p) => p.name === 'address');
    expect(addr).toBeDefined();
    expect(addr!.properties.visibility).toBe('public');
    expect(addr!.properties.isStatic).toBe(false);
    expect(addr!.properties.isReadonly).toBe(false);
  });

  it('marks Config.DEFAULT as static', () => {
    const properties = getNodesByLabelFull(result, 'Property');
    const def = properties.find((p) => p.name === 'DEFAULT');
    expect(def).toBeDefined();
    expect(def!.properties.isStatic).toBe(true);
    expect(def!.properties.visibility).toBe('public');
  });

  // `static DEFAULT = new Config()` declares no type, and a static field's
  // initializer binding is kept out of the class scope on purpose (it would
  // retype an instance field of the same name). So `Config.DEFAULT` had no
  // type anywhere and the call was dropped. The Property node now records the
  // type its initializer constructs, and the class-level receiver route reads it.
  it('records the type a static field initializer constructs on its Property node', () => {
    const def = getNodesByLabelFull(result, 'Property').find((p) => p.name === 'DEFAULT');
    expect(def?.properties.initializerType).toBe('Config');
  });

  it('resolves Config.DEFAULT.validate() through the static field initializer type', () => {
    const targets = getRelationships(result, 'CALLS')
      .filter((c) => c.source === 'validateConfig')
      .map((c) => c.rel.targetId);
    expect(targets).toEqual(['Method:models.js:Config.validate#0']);
  });
});

// ACCESSES write edges from assignment expressions
// ---------------------------------------------------------------------------

describe('Write access tracking (JavaScript)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'js-write-access'), () => {});
  }, 60000);

  it('emits ACCESSES write edges for field assignments', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    expect(writes.length).toBe(2);
    const fieldNames = writes.map((e) => e.target);
    expect(fieldNames).toContain('name');
    expect(fieldNames).toContain('address');
    const sources = writes.map((e) => e.source);
    expect(sources).toContain('updateUser');
  });

  it('write ACCESSES edges have confidence 1.0', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    for (const edge of writes) {
      expect(edge.rel.confidence).toBe(1.0);
    }
  });
});

// ---------------------------------------------------------------------------
// Phase A: JS object destructuring — const { field } = receiver → fieldAccess PendingAssignment
// ---------------------------------------------------------------------------

describe('JavaScript object destructuring resolution (Phase A)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'js-object-destructuring'), () => {});
  }, 60000);

  it('detects User, Address classes', () => {
    const classes = getNodesByLabel(result, 'Class');
    expect(classes).toContain('User');
    expect(classes).toContain('Address');
  });

  it('resolves address.save() to Address#save via object destructuring', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.targetFilePath.includes('models'));
    expect(saveCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Phase A: Post-fixpoint for-loop replay — iterable resolved via callResult fixpoint
// ---------------------------------------------------------------------------

describe('JavaScript post-fixpoint for-loop replay (Phase A ex-9B)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'js-fixpoint-for-loop'), () => {});
  }, 60000);

  it('resolves u.save() to User#save via post-fixpoint for-loop replay', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) => c.target === 'save' && c.source === 'process' && c.targetFilePath.includes('models'),
    );
    expect(saveCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Phase 14: Cross-file binding propagation
// models.js exports getUser() returning User
// app.js imports getUser, calls const u = getUser(); u.save(); u.getName()
// → u is typed User via cross-file return type propagation
// ---------------------------------------------------------------------------

describe('JavaScript cross-file binding propagation', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(CROSS_FILE_FIXTURES, 'js-cross-file'), () => {});
  }, 60000);

  it('detects User class with save and getName methods', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Method')).toContain('save');
    expect(getNodesByLabel(result, 'Method')).toContain('getName');
  });

  it('detects getUser and run functions', () => {
    expect(getNodesByLabel(result, 'Function')).toContain('getUser');
    expect(getNodesByLabel(result, 'Function')).toContain('run');
  });

  it('emits IMPORTS edge from app.js to models.js', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const edge = imports.find(
      (e) => e.sourceFilePath.includes('app') && e.targetFilePath.includes('models'),
    );
    expect(edge).toBeDefined();
  });

  it('resolves u.save() in run() to User#save via cross-file return type propagation', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) => c.target === 'save' && c.source === 'run' && c.targetFilePath.includes('models'),
    );
    expect(saveCall).toBeDefined();
  });

  it('resolves u.getName() in run() to User#getName via cross-file return type propagation', () => {
    const calls = getRelationships(result, 'CALLS');
    const getNameCall = calls.find(
      (c) => c.target === 'getName' && c.source === 'run' && c.targetFilePath.includes('models'),
    );
    expect(getNameCall).toBeDefined();
  });

  it('emits HAS_METHOD edges linking save and getName to User', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const saveEdge = hasMethod.find((e) => e.source === 'User' && e.target === 'save');
    const getNameEdge = hasMethod.find((e) => e.source === 'User' && e.target === 'getName');
    expect(saveEdge).toBeDefined();
    expect(getNameEdge).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Method enrichment: static, parameterTypes (no abstract in JS)
// ---------------------------------------------------------------------------

describe('JavaScript method enrichment', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-method-enrichment'),
      () => {},
    );
  }, 60000);

  it('detects Animal and Dog classes', () => {
    const classes = getNodesByLabel(result, 'Class');
    expect(classes).toContain('Animal');
    expect(classes).toContain('Dog');
  });

  it('emits HAS_METHOD edges for Animal methods', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const animalMethods = hasMethod
      .filter((e) => e.source === 'Animal')
      .map((e) => e.target)
      .sort();
    expect(animalMethods).toContain('speak');
    expect(animalMethods).toContain('classify');
    expect(animalMethods).toContain('breathe');
  });

  it('emits HAS_METHOD edge for Dog.speak', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const dogSpeak = hasMethod.find((e) => e.source === 'Dog' && e.target === 'speak');
    expect(dogSpeak).toBeDefined();
  });

  it('emits EXTENDS edge Dog -> Animal', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    const dogExtends = extends_.find((e) => e.source === 'Dog' && e.target === 'Animal');
    expect(dogExtends).toBeDefined();
  });

  it('marks classify as isStatic (conditional)', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const classify = methods.find((n) => n.name === 'classify');
    if (classify?.properties.isStatic !== undefined) {
      expect(classify.properties.isStatic).toBe(true);
    }
  });

  it('marks breathe as NOT isStatic (conditional)', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const breathe = methods.find((n) => n.name === 'breathe');
    if (breathe?.properties.isStatic !== undefined) {
      expect(breathe.properties.isStatic).toBe(false);
    }
  });

  it('resolves dog.speak() CALLS edge', () => {
    const calls = getRelationships(result, 'CALLS');
    const speakCall = calls.find(
      (c) => c.target === 'speak' && c.sourceFilePath.includes('app.js'),
    );
    expect(speakCall).toBeDefined();
  });

  it('resolves Animal.classify("dog") static CALLS edge', () => {
    const calls = getRelationships(result, 'CALLS');
    const classifyCall = calls.find(
      (c) => c.target === 'classify' && c.sourceFilePath.includes('app.js'),
    );
    expect(classifyCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// SM-9: inherited method resolution — child.parentMethod() via first-wins walk
// ---------------------------------------------------------------------------

describe('JavaScript Child extends Parent — inherited method resolution (SM-9)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-child-extends-parent'),
      () => {},
    );
  }, 60000);

  it('detects Parent and Child classes', () => {
    const classes = getNodesByLabel(result, 'Class');
    expect(classes).toContain('Parent');
    expect(classes).toContain('Child');
  });

  it('emits EXTENDS edge: Child → Parent', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    expect(edgeSet(extends_)).toContain('Child → Parent');
  });

  it('resolves c.parentMethod() to Parent.parentMethod via first-wins MRO walk', () => {
    const calls = getRelationships(result, 'CALLS');
    const parentMethodCall = calls.find(
      (c) => c.target === 'parentMethod' && c.targetFilePath.includes('Parent.js'),
    );
    expect(parentMethodCall).toBeDefined();
    expect(parentMethodCall!.source).toBe('run');
  });
});

// ---------------------------------------------------------------------------
// Issue #1358: class-instance singleton (`export const x = new C()`)
// PR #1718 closed the object-literal-shorthand sub-case; this fixture covers
// the class-instance sub-case for JavaScript. Same resolution chain as TS but
// the receiver type comes from the `new ClassName()` initializer (no JSDoc
// annotation needed — the @type-binding.constructor capture handles it).
// ---------------------------------------------------------------------------

describe('JavaScript class-instance singleton resolution (issue #1358 sub-case)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-class-instance-singleton'),
      () => {},
      { skipGraphPhases: true },
    );
  }, 60000);

  it('detects FooService class, getUser method, caller function, fooService Const', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('FooService');
    expect(getNodesByLabel(result, 'Method')).toContain('getUser');
    expect(getNodesByLabel(result, 'Function')).toContain('caller');
    expect(getNodesByLabel(result, 'Const')).toContain('fooService');
  });

  it('emits HAS_METHOD edge from FooService to getUser', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const fromClass = hasMethod.filter((e) => e.source === 'FooService').map((e) => e.target);
    expect(fromClass).toEqual(['getUser']);
  });

  it('resolves caller.fooService.getUser() to FooService.getUser via constructor-inferred typeBinding', () => {
    const calls = getRelationships(result, 'CALLS');
    const projected = calls
      .filter((e) => e.source === 'caller' && e.target === 'getUser')
      .map((e) => ({
        targetFilePath: e.targetFilePath,
        reason: e.rel.reason,
        confidence: e.rel.confidence,
      }));

    expect(projected).toEqual([
      {
        targetFilePath: 'src/service.js',
        reason: 'import-resolved',
        confidence: 0.85,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Issue #1358: factory-pattern singleton (`export const x = makeC()`)
// Tests the @type-binding.alias chain-follow for JS — fooService aliases the
// return of makeFooService(), whose JSDoc @returns {FooService} ties the chain
// back to the class. Resolution propagates cross-file via
// propagateImportedReturnTypes followChainPostFinalize.
// ---------------------------------------------------------------------------

describe('JavaScript factory-pattern singleton resolution (issue #1358 sub-case)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-factory-singleton'),
      () => {},
      { skipGraphPhases: true },
    );
  }, 60000);

  it('detects FooService class, makeFooService function, fooService Const, caller function', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('FooService');
    expect(getNodesByLabel(result, 'Function')).toContain('makeFooService');
    expect(getNodesByLabel(result, 'Function')).toContain('caller');
    expect(getNodesByLabel(result, 'Const')).toContain('fooService');
  });

  it('resolves caller.fooService.getUser() through the factory chain to FooService.getUser', () => {
    const calls = getRelationships(result, 'CALLS');
    const projected = calls
      .filter((e) => e.source === 'caller' && e.target === 'getUser')
      .map((e) => ({
        targetFilePath: e.targetFilePath,
        reason: e.rel.reason,
        confidence: e.rel.confidence,
      }));

    expect(projected).toEqual([
      {
        targetFilePath: 'src/service.js',
        reason: 'import-resolved',
        confidence: 0.85,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Inline constructor receiver: new Legacy().doWork() (#2708)
// The javascript provider is wired `{ keyword: 'new' }` independently of
// typescript, so it needs its own fixture. Kept under a `javascript-` prefix
// deliberately: the capture-fingerprint bench globs fixture directories by
// language prefix, so `.js` sources parked under a `typescript-` directory
// would be covered by neither language's guard.
// ---------------------------------------------------------------------------

describe('JavaScript inline constructor receiver resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-inline-constructor-receiver'),
      () => {},
    );
  }, 60000);

  it('resolves new Legacy().doWork() to Legacy.doWork', () => {
    const call = getRelationships(result, 'CALLS').find(
      (c) => c.source === 'viaInlineNewJs' && c.target === 'doWork',
    );
    expect(call).toMatchObject({ target: 'doWork', targetFilePath: 'svc.js' });
    expect(call!.rel.targetId).toContain('Legacy');
  });
});

// ---------------------------------------------------------------------------
// CommonJS export assignments are declarations, not dropped member writes
// ---------------------------------------------------------------------------

describe('CommonJS export assignment receivers (JavaScript)', () => {
  let repoDir: string | undefined;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-js-cjs-export-receiver-'));
    writeFixtureRepo(repoDir, {
      'lib.js': `exports.memberRequest = function (url) {
  return url;
};
module.exports.arrowRequest = (url) => url;
function wrap(module) {
  module.exports.wrapped = 1;
}
module.exports.api.nested = 1;
`,
      'esm-export.js': 'export {};\nmodule.exports.esmExport = 1;\n',
      'esm-import.js': 'import "./side-effect.js";\nmodule.exports.esmImport = 1;\n',
      'side-effect.js': 'const initialized = true;\n',
      'explicit.mjs': 'module.exports.explicitEsm = 1;\n',
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 60000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  // `module.exports.arrowRequest = …` DECLARES this module's `arrowRequest`
  // export, exactly as `exports.memberRequest = …` on line 1 does. Its receiver
  // merely has a dot in it, so the receiver-bound pass tried to fold
  // `module.exports` as a value, failed, and filed the declaration as a dropped
  // member write. The bare `exports` spelling never reached that path at all.
  //
  // Inside `wrap`, `module` is a PARAMETER: that write goes through a local
  // value the resolver cannot type, so it is a real drop and must stay one. So
  // is the last line, which writes INTO a value hanging off the export object
  // rather than declaring an export.
  it.each<readonly [OutcomeSite, readonly string[]]>([
    [['lib.js', 1, 0, 'memberRequest', 'write'], []],
    [['lib.js', 4, 0, 'arrowRequest', 'write'], []],
    [['lib.js', 6, 2, 'wrapped', 'write'], ['receiver-unresolved']],
    [['lib.js', 8, 0, 'nested', 'write'], ['receiver-unresolved']],
  ])('records %j as %j', (site, reasons) => {
    expect(suppressionReasonsAt(result, site)).toEqual(reasons);
  });

  // Instrumentation only: the declaration keeps the write edge it already had,
  // and gains nothing.
  it('keeps the module-level write edge to each exported function', () => {
    const writes = getRelationships(result, 'ACCESSES')
      .filter((e) => e.sourceLabel === 'File' && e.rel.reason === 'scope-resolution: write')
      .map((e) => e.target)
      .sort();
    expect(writes).toEqual(['arrowRequest', 'memberRequest']);
  });

  it.each(['esm-export.js', 'esm-import.js', 'explicit.mjs'])(
    'keeps a receiver drop for an unbound module in %s',
    (filePath) => {
      expect(
        result.resolutionOutcomes?.some(
          (outcome) =>
            outcome.kind === 'suppressed' &&
            outcome.filePath === filePath &&
            outcome.reason === 'receiver-unresolved' &&
            outcome.siteKind === 'write',
        ),
      ).toBe(true);
    },
  );
});

describe('Literal writes and owned receiver bases preserve bindings', () => {
  let result: PipelineResult;
  let fixtureRoot: string | undefined;

  beforeAll(async () => {
    fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-literal-bindings-'));
    writeFixtureRepo(fixtureRoot, {
      'private.js': `const config = { privateFlag: true };
class PrivateProducer {
  #make(row) { return { privateFlag: row.value }; }
}
`,
      'input.js': `const config = { secretFlag: true };
export class SignalService {
  make(options) {
    options.secretFlag = false;
    return { secretFlag: options.secretFlag };
  }
}
new SignalService().make(config);
`,
      'foreign-reader.js': `const local = { foreignFlag: 1 };
export class Service { make(obj) { return obj.foreignFlag; } }
`,
      'foreign-producer.js': `export class Service { make() { return { foreignFlag: 0.5 }; } }
`,
      'repeated.js': `function build() { return { data: { data: 1 } }; }
function use() { const res = build(); return res.data.data; }
`,
      'static.js': `class StaticService { go() {} }
class StaticOther { go() {} }
class StaticBase { static svc = new StaticService(); }
class NullChild extends StaticBase { static svc = null; }
class UnknownChild extends StaticBase { static svc = unknownFactory(); }
class InheritedChild extends StaticBase {}
class TypedChild extends StaticBase { static svc = new StaticOther(); }
function nullProbe() { return NullChild.svc.go(); }
function unknownProbe() { return UnknownChild.svc.go(); }
function inheritedProbe() { return InheritedChild.svc.go(); }
function typedProbe() { return TypedChild.svc.go(); }
`,
      'constructor.js': `class JsRepo { save() {} }
class JsActual { save() {} }
function jsShadow(JsRepo) {
  class JsHolder { static item = new JsRepo(); }
  JsHolder.item.save();
}
jsShadow(JsActual);
`,
    });
    result = await runPipelineFromRepo(fixtureRoot, () => {}, { skipGraphPhases: true });
  }, 120000);

  afterAll(() => {
    if (fixtureRoot !== undefined) fs.rmSync(fixtureRoot, { recursive: true, force: true });
  });

  it.each(['read', 'write'])('keeps an input property %s on the declared input', (kind) => {
    const edges = getRelationships(result, 'ACCESSES').filter(
      (e) =>
        e.rel.sourceId === 'Method:input.js:SignalService.make#1' &&
        e.rel.reason?.endsWith(`: ${kind}`),
    );
    expect(edges.some((e) => e.rel.targetId === 'Property:input.js:config.secretFlag')).toBe(true);
    if (kind === 'read') {
      expect(edges.some((e) => e.rel.targetId.includes('SignalService.make.secretFlag@'))).toBe(
        false,
      );
    }
  });

  it('keeps the returned literal declaration write on its own key', () => {
    const writes = getRelationships(result, 'ACCESSES').filter(
      (e) =>
        e.rel.sourceId === 'Method:input.js:SignalService.make#1' &&
        e.rel.targetId === 'Property:input.js:SignalService.make.secretFlag@4:13' &&
        e.rel.reason?.endsWith(': write'),
    );
    expect(writes).toHaveLength(1);
  });

  it('binds a private method literal write to its own returned key', () => {
    const writes = getRelationships(result, 'ACCESSES').filter(
      (e) =>
        e.sourceFilePath === 'private.js' &&
        e.sourceLabel !== 'File' &&
        e.rel.reason?.endsWith(': write'),
    );
    expect(writes).toHaveLength(1);
    expect(writes[0]?.rel.targetId).toContain(
      'Property:private.js:PrivateProducer.#make.privateFlag@',
    );
  });

  it('keeps the unresolved outer read when a repeated-name inner read was answered', () => {
    const drops = result.resolutionOutcomes?.filter(
      (outcome) =>
        outcome.kind === 'suppressed' &&
        outcome.reason === 'receiver-unresolved' &&
        outcome.filePath === 'repeated.js' &&
        outcome.name === 'data',
    );
    expect(drops).toHaveLength(1);
    expect(drops?.[0]).toMatchObject({
      range: { startLine: 2, startCol: 45, endCol: 58 },
    });
    expect(
      getRelationships(result, 'ACCESSES').some(
        (edge) =>
          edge.sourceFilePath === 'repeated.js' &&
          edge.rel.reason === 'scope-resolution: return-shape member: read',
      ),
    ).toBe(true);
  });

  it('does not borrow a same-named method return shape from another file', () => {
    const reads = getRelationships(result, 'ACCESSES').filter(
      (e) => e.rel.sourceId === 'Method:foreign-reader.js:Service.make#1',
    );
    expect(reads.map((e) => e.rel.targetId)).toEqual([
      'Property:foreign-reader.js:local.foreignFlag',
    ]);
  });

  it.each(['nullProbe', 'unknownProbe'])('stops at an untyped static override in %s', (source) => {
    expect(getRelationships(result, 'CALLS').filter((e) => e.source === source)).toEqual([]);
  });

  it.each([
    ['inheritedProbe', 'Method:static.js:StaticService.go#0'],
    ['typedProbe', 'Method:static.js:StaticOther.go#0'],
  ])('resolves the available field type in %s', (source, target) => {
    expect(
      getRelationships(result, 'CALLS')
        .filter((e) => e.source === source)
        .map((e) => e.rel.targetId),
    ).toContain(target);
  });

  it.each(['jsShadow'])('respects the constructor value parameter in %s', (source) => {
    expect(getRelationships(result, 'CALLS').filter((e) => e.source === source)).toEqual([]);
  });
});

describe('JavaScript default imports (#3956)', () => {
  const result = useFixture('js-default-import', {
    'legacy.js': 'export default function legacy() { return 1; }\n',
    'lib.js': "export { default } from './legacy';\n",
    'Comp.jsx': 'export default function Comp() { return <div />; }\n',
    'main.js': "import run from './legacy';\nexport function main() { return run(); }\n",
    'alias.js':
      "import { default as go } from './legacy';\nexport function viaAlias() { return go(); }\n",
    'barrel.js': "import run2 from './lib';\nexport function viaBarrel() { return run2(); }\n",
    'App.jsx': "import Card from './Comp';\nexport function App() { return <Card />; }\n",
  });
  const targetsFrom = (source: string, targetFilePath: string) =>
    getRelationships(result(), 'CALLS')
      .filter((c) => c.source === source && c.targetFilePath === targetFilePath)
      .map((c) => c.target);

  it('links a default import and `{ default as X }` to the default-exported function', () => {
    expect(targetsFrom('main', 'legacy.js')).toContain('legacy');
    expect(targetsFrom('viaAlias', 'legacy.js')).toContain('legacy');
  });

  it('carries the default through an `export { default } from` barrel', () => {
    expect(targetsFrom('viaBarrel', 'legacy.js')).toContain('legacy');
  });

  it('links a JSX render of a default-imported component', () => {
    expect(targetsFrom('App', 'Comp.jsx')).toContain('Comp');
  });
});

// #323 follow-up: a parenthesized callable initializer declares the same
// Function as the bare one.
describe('JavaScript parenthesized callable initializers', () => {
  const result = useFixture('js-parenthesized-callable-initializers', {
    'lib.js': `export function helper() { return 1; }
export const paren = (() => helper());
export const hoc = (wrap(() => helper()));
export const mapped = (xs.map(() => helper()));
export const escapedHoc = (wr\\u0061p(() => helper()));
export const escapedTimer = (set\\u0054imeout(() => helper(), 0));
export const commentedHoc = (wrap(/* note */ () => helper()));
export const commentedValue = (wrap(/* note */ helper, () => helper()));
`,
    'use.js':
      "import { paren, hoc } from './lib';\nexport function useAll() { return paren() + hoc(); }\n",
  });
  const calls = () => getRelationships(result(), 'CALLS');

  it('links named imports and attributes inner calls to the Function', () => {
    expect(
      calls()
        .filter((c) => c.source === 'useAll' && c.targetFilePath === 'lib.js')
        .map((c) => c.target)
        .sort(),
    ).toEqual(['hoc', 'paren']);
    const sources = calls()
      .filter((c) => c.target === 'helper' && c.sourceFilePath === 'lib.js')
      .map((c) => c.source);
    expect(sources).toContain('paren');
    expect(sources).toContain('hoc');
    expect(sources).toContain('commentedHoc');
    expect(sources).not.toContain('mapped');
  });

  it('declares each parenthesized initializer as one Function node, with no Const twin', () => {
    const functions = getNodesByLabel(result(), 'Function');
    const consts = getNodesByLabel(result(), 'Const');
    for (const name of ['paren', 'hoc', 'escapedHoc', 'commentedHoc']) {
      expect(functions, name).toContain(name);
      expect(consts, name).not.toContain(name);
    }
    expect(functions).not.toContain('mapped');
    expect(functions).not.toContain('escapedTimer');
    expect(consts).toContain('escapedTimer');
    expect(functions).not.toContain('commentedValue');
    expect(consts).toContain('commentedValue');
  });
});

// #323: `export default memo(Card)` publishes `Card` as the default export.
describe('JavaScript default imports of wrapped components (#323)', () => {
  const result = useFixture('js-wrapped-default-import', {
    'Card.jsx':
      "import { memo } from 'react';\nfunction Card() { return <div />; }\nexport default memo(Card);\n",
    'App.jsx': "import Tile from './Card';\nexport function App() { return <Tile />; }\n",
  });

  it('links a JSX render of a default import to the wrapped component', () => {
    const targets = getRelationships(result(), 'CALLS')
      .filter((c) => c.source === 'App' && c.targetFilePath === 'Card.jsx')
      .map((c) => c.target);
    expect(targets).toEqual(['Card']);
  });
});

// ---------------------------------------------------------------------------
// Indexed element of a JSDoc-typed array: repos[0].save() (JAVASCRIPT-01)
// ---------------------------------------------------------------------------

describe('JavaScript indexed element of a JSDoc-typed array', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-typed-array-index'),
      () => {},
    );
  }, 60000);

  const saveTargets = (caller: string) =>
    getRelationships(result, 'CALLS')
      .filter((c) => c.source === caller && c.target === 'save')
      .map((c) => c.rel.targetId);

  it.each(['paramArray', 'paramGeneric', 'typedConst'])(
    'resolves %s repos[0].save() to User#save only',
    (caller) => {
      expect(saveTargets(caller)).toEqual(['Method:src/models.js:User.save#0']);
    },
  );

  it('resolves a Decoy[] element to Decoy#save only', () => {
    expect(saveTargets('decoyArray')).toEqual(['Method:src/models.js:Decoy.save#0']);
  });

  it('leaves a partial index of User[][] unresolved', () => {
    expect(saveTargets('partialIndex')).toEqual([]);
  });

  it('leaves an untyped receiver unresolved', () => {
    expect(saveTargets('untyped')).toEqual([]);
  });

  it('leaves a named bracket property unresolved, not User#save', () => {
    // `repos['extra']` reads a property the code set to a Decoy, not an element.
    expect(saveTargets('namedKey')).toEqual([]);
  });

  it('leaves a non-literal key unresolved: it is not proven to select an element', () => {
    expect(saveTargets('variableKey')).toEqual([]);
  });

  // A refused key still mints the chain, marked untypeable, so the call stays a
  // recorded unresolved receiver instead of vanishing.
  it.each<readonly [OutcomeSite, readonly string[]]>([
    [['src/app.js', 53, 2, 'save', 'call'], ['receiver-unresolved']],
    [['src/app.js', 61, 2, 'save', 'call'], ['receiver-unresolved']],
  ])('records the refused subscript %j as %j', (site, reasons) => {
    expect(suppressionReasonsAt(result, site)).toEqual(reasons);
  });

  it.each(['mapIndex', 'promiseIndex'])(
    'leaves %s unresolved: a non-array generic is not an indexed container',
    (caller) => {
      expect(saveTargets(caller)).toEqual([]);
    },
  );
});

describe('JavaScript indexed receivers with numeric properties and shadowed JSDoc types', () => {
  const result = useFixture('js-array-index-evidence', {
    'local-alias.cjs': `class T { save() { return 'T.save'; } nominalOnly() { return true; } }
class Actual { save() { return 'Actual.save'; } actualOnly() { return true; } }
function outer() {
  /** @typedef {Actual} T */
  /** @param {T[]} xs */
  function localAlias(xs) { return xs[0].save(); }
  /** @param {T[]} xs */
  function uniqueAlias(xs) { return xs[0].actualOnly(); }
  /** @param {T[]} xs */
  function rejectedLocal(xs) {
    // @ts-expect-error The local typedef resolves to Actual.
    return xs[0].nominalOnly();
  }
  try { rejectedLocal([new Actual()]); } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    console.log(error.name);
  }
  return [localAlias([new Actual()]), uniqueAlias([new Actual()])];
}
/** @param {T[]} xs */
function sibling(xs) { return xs[0].save(); }
/** @param {T[]} xs */
function rejectedSibling(xs) {
  // @ts-expect-error The sibling refers to the file-level class T.
  return xs[0].actualOnly();
}
try { rejectedSibling([new T()]); } catch (error) {
  if (!(error instanceof TypeError)) throw error;
  console.log(error.name);
}
console.log(...outer(), sibling([new T()]));
function unproved() {
  /** @typedef {unknown} T */
  /** @param {T[]} xs */
  function opaqueAlias(xs) {
    // @ts-expect-error The local typedef makes the element unknown.
    return xs[0].save();
  }
}
`,
    'keys.cjs': `class User { save() { return 'User'; } }
class Decoy { save() { return 'Decoy'; } }
/** @param {User[]} xs */
function index(xs) { return xs[1.0].save(); }
/** @param {User[]} xs */
function fraction(xs) { return xs[1.5].save(); }
/** @param {User[]} xs */
function upperLimit(xs) { return xs[4294967295].save(); }
const data = [new User(), new User()];
for (const key of [1.5, 4294967295]) Object.defineProperty(data, key, { value: new Decoy() });
console.log(index(data), fraction(data), upperLimit(data), data.length);
`,
    'names.cjs': `class T { save() { return 'T'; } nominalOnly() { return true; } }
class Actual { save() { return 'Actual'; } }
/** @template U */
class Array {
  /** @param {U} item */
  constructor(item) { this.item = item; }
  get 0() { return new Actual(); }
}
/** @param {Array<T>} xs */
function localArray(xs) { return xs[0].save(); }
/** @template {{save(): string}} T @param {T[]} xs */
function templateArray(xs) { return xs[0].save(); }
/** @param {T[]} xs */
function arraySugar(xs) { return xs[0].save(); }
/** @param {Array<T>} xs */
function rejectedContainer(xs) {
  // @ts-expect-error The numeric getter returns Actual.
  return xs[0].nominalOnly();
}
/** @template {{save(): string}} T @param {T[]} xs */
function rejectedTemplate(xs) {
  // @ts-expect-error The template constraint does not declare nominalOnly.
  return xs[0].nominalOnly();
}
class Holder {
  constructor() {
    /** @type {Array<T>} */
    this.entries = new Array(new T());
  }
  viaField() { return this.entries[0].save(); }
}
console.log(localArray(new Array(new T())), templateArray([new Actual()]), arraySugar([new T()]), new Holder().viaField());
`,
  });

  it.each([
    ['index', 'save', ['Method:keys.cjs:User.save#0']],
    ['fraction', 'save', []],
    ['upperLimit', 'save', []],
    ['localArray', 'save', []],
    ['viaField', 'save', []],
    ['templateArray', 'save', []],
    ['arraySugar', 'save', ['Method:names.cjs:T.save#0']],
    ['localAlias', 'save', ['Method:local-alias.cjs:Actual.save#0']],
    ['uniqueAlias', 'actualOnly', ['Method:local-alias.cjs:Actual.actualOnly#0']],
    ['opaqueAlias', 'save', []],
    ['rejectedLocal', 'nominalOnly', []],
    ['rejectedSibling', 'actualOnly', []],
    ['sibling', 'save', ['Method:local-alias.cjs:T.save#0']],
    ['rejectedContainer', 'nominalOnly', []],
    ['rejectedTemplate', 'nominalOnly', []],
  ] as const)('resolves %s to its evidenced method targets', (caller, method, expected) => {
    const targets = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.target === method)
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(expected);
  });

  it.each<readonly [OutcomeSite, string, readonly string[]]>([
    [
      ['local-alias.cjs', 6, 35, 'save', 'call'],
      'outer.localAlias@5:2',
      ['Actual.save#0:6:35:6:47'],
    ],
    [
      ['local-alias.cjs', 8, 36, 'actualOnly', 'call'],
      'outer.uniqueAlias@7:2',
      ['Actual.actualOnly#0:8:36:8:54'],
    ],
    [['local-alias.cjs', 12, 11, 'nominalOnly', 'call'], 'outer.rejectedLocal@9:2', []],
    [['local-alias.cjs', 21, 30, 'save', 'call'], 'sibling', ['T.save#0:21:30:21:42']],
    [['local-alias.cjs', 25, 9, 'actualOnly', 'call'], 'rejectedSibling', []],
  ])(
    'checks the declaration and call span for the visible JSDoc type at %j',
    (site, caller, expected) => {
      const source = 'Function:local-alias.cjs:' + caller;
      const calls = getRelationships(result(), 'CALLS')
        .filter(({ rel }) => rel.sourceId === source)
        .map(({ rel }) => rel.id);
      expect(calls).toEqual(
        expected.map((target) => 'rel:CALLS:' + source + '->Method:local-alias.cjs:' + target),
      );
      expect(suppressionReasonsAt(result(), site)).toEqual([]);
    },
  );

  it.each<readonly [OutcomeSite]>([
    [['keys.cjs', 6, 31, 'save', 'call']],
    [['keys.cjs', 8, 33, 'save', 'call']],
    [['names.cjs', 10, 33, 'save', 'call']],
    [['names.cjs', 12, 36, 'save', 'call']],
    [['names.cjs', 18, 9, 'nominalOnly', 'call']],
    [['names.cjs', 23, 9, 'nominalOnly', 'call']],
    [['names.cjs', 30, 22, 'save', 'call']],
    [['local-alias.cjs', 37, 11, 'save', 'call']],
  ])('retains the unresolved call at %j', (site) => {
    expect(suppressionReasonsAt(result(), site)).toEqual(['receiver-unresolved']);
  });
});

// ---------------------------------------------------------------------------
// JSDoc @extends / @augments / @implements inheritance (#1646)
// ---------------------------------------------------------------------------

describe('JavaScript JSDoc @extends and @implements inheritance (#1646)', () => {
  const result = useFixture('jsdoc-heritage', {
    'contracts.ts': `
export interface Printable {
  render(): string;
}
export interface Serializable {
  serialize(): string;
}
`,
    'base.js': `
export class BaseService {
  ping() {
    return 'pong';
  }
  dispose() {
    return true;
  }
}
export class AltBase {
  alt() {
    return 'alt';
  }
}
`,
    'no-clause.js': `
import { BaseService } from './base.js';
import * as baseNs from './base.js';

/** @extends {BaseService} */
export class OrphanChild {
  run() {
    return this.ping();
  }
  dispose() {
    return false;
  }
}

/** @augments BaseService */
export class OrphanAugments {}

/** @extends {baseNs.BaseService} */
export class OrphanNamespaced {}

/** @param {OrphanChild} child */
export function invokeOrphan(child) {
  return child.ping();
}
`,
    'valid-clauses.js': `
import { Printable, Serializable } from './contracts.js';
import { BaseService, AltBase } from './base.js';

/**
 * @extends {AltBase}
 * @implements {Printable}
 */
export class MismatchedChild extends BaseService {
  run() {
    return this.ping();
  }
  dispose() {
    return false;
  }
  render() {
    return 'child';
  }
}

/**
 * @implements {Printable}
 * @implements Serializable
 */
export class MultiImpl {
  render() {
    return 'ok';
  }
  serialize() {
    return '{}';
  }
}

/** @implements {Printable | Serializable} */
export class AmbiguousUnionImpl {}
`,
  });

  it('emits no EXTENDS, inherited CALLS, or METHOD_OVERRIDES when a class lacks an extends clause', () => {
    const extendsEdges = edgeSet(getRelationships(result(), 'EXTENDS'));
    expect(extendsEdges).toEqual(['MismatchedChild → BaseService']);
    expect(extendsEdges.some((e) => e.startsWith('Orphan'))).toBe(false);

    const calls = edgeSet(getRelationships(result(), 'CALLS'));
    expect(calls).toContain('run → ping');
    expect(calls).not.toContain('invokeOrphan → ping');
    const orphanRunCalls = getRelationships(result(), 'CALLS').filter(
      (e) => e.source === 'run' && e.sourceFilePath === 'no-clause.js',
    );
    expect(orphanRunCalls).toEqual([]);

    const overrides = edgeSet(getRelationships(result(), 'METHOD_OVERRIDES'));
    expect(overrides).toEqual(['MismatchedChild → dispose']);
  });

  it('emits IMPLEMENTS edges from JSDoc @implements against imported TS interfaces and suppresses unions', () => {
    const implementsEdges = edgeSet(getRelationships(result(), 'IMPLEMENTS'));
    expect(implementsEdges).toEqual([
      'MismatchedChild → Printable',
      'MultiImpl → Printable',
      'MultiImpl → Serializable',
    ]);
    expect(implementsEdges.some((e) => e.startsWith('AmbiguousUnionImpl'))).toBe(false);
  });

  it('feeds buildMro for METHOD_IMPLEMENTS from JSDoc @implements', () => {
    const methodImpls = edgeSet(getRelationships(result(), 'METHOD_IMPLEMENTS'));
    expect(methodImpls).toEqual(['render → render', 'render → render', 'serialize → serialize']);
  });
});

// #1646: multi-member JSDoc unions (`{User|Admin}`) on bound parameters and
// locals resolve when every non-nullish arm shares the same declaring member,
// and suppress cleanly when any arm diverges, lacks the member, or is unknown.
describe('jsdoc union receivers', () => {
  const result = useFixture('js-jsdoc-union-receivers', {
    'base.js': `export class Base {
  save(item) {
    return item;
  }
}

export class User extends Base {
  onlyUserProp = 1;
  onlyUser() {}
}

export class Admin extends Base {
  onlyAdmin() {}
}

export class SeparateA {
  ping() {}
}

export class SeparateB {
  ping() {}
}

export class ShadowUser extends Base {
  save = 1;
}

export class StaticOnlyAdmin extends Base {
  static save(item) {
    return item;
  }
}

export class DuplicateMethod {
  ping() {}
  ping() {}
}
`,
    'decoy.js': `export class User {
  save(item) {
    return item;
  }
}

export class Admin {
  save(item) {
    return item;
  }
}
`,
    'use.js': `import {
  Base,
  User,
  Admin,
  SeparateA,
  SeparateB,
  ShadowUser,
  StaticOnlyAdmin,
  DuplicateMethod,
} from './base.js';

/** @param {User|Admin} actor */
export function paramUnion(actor) {
  return actor.save('x');
}

/** @param {User | Admin | null} actor */
export function paramNullableUnion(actor) {
  return actor.save('x');
}

/** @param {import('./decoy.js').User | Admin} actor */
export function importTypeArm(actor) {
  return actor.save('x');
}

/** @param {import('./${'x'.repeat(260)}').User | Admin} actor */
export function longImportTypeArm(actor) {
  return actor.save('x');
}

/** @param {User | | Admin} actor */
export function missingUnionArm(actor) {
  return actor.save('x');
}

class Array {}

/** @param {Array<User | Admin>} actor */
export function shadowedContainer(actor) {
  return actor.save('x');
}

/** @param {Array<User | Admin>} actor */
export function shadowedElement(actor) {
  return actor[0].save('x');
}

/** @param {(User|Admin)} actor */
export function paramParenUnion(actor) {
  return actor.save('x');
}

/** @param {Base|Admin} actor */
export function paramBaseAndSub(actor) {
  return actor.save('x');
}

export function localTypedUnion(x) {
  /** @type {User|Admin} */
  const actor = x;
  return actor.save('x');
}

/** @param {User|StaticOnlyAdmin} actor */
export function paramStaticShadowInherits(actor) {
  return actor.save('x');
}

/** @param {User|Admin} actor */
export function missingArmMember(actor) {
  return actor.onlyUser();
}

/** @param {SeparateA|SeparateB} target */
export function separateDeclarations(target) {
  return target.ping();
}

/** @param {User|ShadowUser} actor */
export function fieldShadowedArm(actor) {
  return actor.save('x');
}

/** @param {SeparateA|DuplicateMethod} target */
export function duplicateMethodArm(target) {
  return target.ping();
}

/** @param {User|Admin} actor */
export function arityMismatch(actor) {
  return actor.save('a', 'b');
}

/** @param {User|UnknownClass} actor */
export function unknownArm(actor) {
  return actor.save('x');
}

/** @param {User|Admin} actor */
export function nonCallMemberRead(actor) {
  return actor.onlyUserProp;
}
`,
    'ns-use.js': `import * as models from './base.js';

/** @param {models.User|models.Admin} actor */
export function paramQualifiedUnion(actor) {
  return actor.save('x');
}

/** @param {unknownNs.User|models.Admin} actor */
export function unknownQualifiedUnion(actor) {
  return actor.save('x');
}
`,
  });

  const callTargetIds = (source: string) =>
    getRelationships(result(), 'CALLS')
      .filter((e) => e.source === source)
      .map((e) => e.rel.targetId);

  it.each([
    'paramUnion',
    'paramNullableUnion',
    'paramParenUnion',
    'paramBaseAndSub',
    'localTypedUnion',
    'paramQualifiedUnion',
    'paramStaticShadowInherits',
  ])('links %s to the shared Base.save declaration', (source) => {
    expect(callTargetIds(source)).toEqual(['Method:base.js:Base.save#1']);
  });

  it.each([
    'missingArmMember',
    'separateDeclarations',
    'fieldShadowedArm',
    'duplicateMethodArm',
    'arityMismatch',
    'unknownArm',
    'unknownQualifiedUnion',
    'importTypeArm',
    'longImportTypeArm',
    'missingUnionArm',
    'shadowedContainer',
    'shadowedElement',
  ])(
    'suppresses %s when arms diverge, lack the member, mismatch arity, or are unknown',
    (source) => {
      expect(callTargetIds(source)).toEqual([]);
    },
  );

  it('suppresses property reads on a multi-member union rather than guessing by unique name', () => {
    const accesses = getRelationships(result(), 'ACCESSES').filter(
      (e) => e.source === 'nonCallMemberRead',
    );
    expect(accesses).toEqual([]);
  });
});

describe('JSDoc unions with inherited methods', () => {
  const result = useFixture('js-union-inherited-duplicates', {
    'inherit.js': `class Single { ping() {} }
class First extends Single {}
class Second extends Single {}
class Duplicate { ping() {} ping() {} }
class Third extends Duplicate {}
class Fourth extends Duplicate {}
/** @param {First|Second} target */
export function single(target) {
  return target.ping();
}
/** @param {Third|Fourth} target */
export function duplicate(target) {
  return target.ping();
}
`,
  });

  it('requires a unique declaration even when both arms inherit from one base', () => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'ping');
    expect(calls.map((edge) => [edge.source, edge.rel.targetId])).toEqual([
      ['single', 'Method:inherit.js:Single.ping#0'],
    ]);
    expect(suppressionReasonsAt(result(), ['inherit.js', 13, 9, 'ping', 'call'])).toEqual([
      'receiver-unresolved',
    ]);
  });
});

describe('JavaScript well-known Symbol.* methods (Refs #1646)', () => {
  const result = useFixture('js-well-known-symbols', {
    'symbols.js': `
class Range {
  *[Symbol.iterator]() { yield 1; }
  get [Symbol.toStringTag]() { return 'Range'; }
  static [Symbol.hasInstance](x) { return false; }
  [Symbol.for('custom')]() { return 0; }
  [Symbol.notWellKnown]() { return 0; }
}

const iterableObj = {
  *[Symbol.asyncIterator]() { yield 2; }
};

function iterateRange() {
  const r = new Range();
  return r[Symbol.iterator]();
}
`,
    'shadowed.js': `
const Symbol = { iterator: 'custom' };
class Shadowed {
  [Symbol.iterator]() { return 0; }
}
`,
  });

  it('emits Method nodes and HAS_METHOD edges for well-known Symbol.* methods', () => {
    const methods = getNodesByLabel(result(), 'Method');
    expect(methods).toContain('[Symbol.iterator]');
    expect(methods).toContain('[Symbol.toStringTag]');
    expect(methods).toContain('[Symbol.hasInstance]');
    expect(methods).toContain('[Symbol.asyncIterator]');
    expect(methods).not.toContain("[Symbol.for('custom')]");
    expect(methods).not.toContain('[Symbol.notWellKnown]');

    const hasMethod = getRelationships(result(), 'HAS_METHOD');
    expect(hasMethod.some((e) => e.source === 'Range' && e.target === '[Symbol.iterator]')).toBe(
      true,
    );
    expect(hasMethod.some((e) => e.source === 'Shadowed' && e.target === '[Symbol.iterator]')).toBe(
      false,
    );
  });

  it('resolves obj[Symbol.iterator]() calls to Range.[Symbol.iterator]', () => {
    const calls = getRelationships(result(), 'CALLS').filter((e) => e.source === 'iterateRange');
    expect(calls.map((e) => ({ target: e.target, targetId: e.rel.targetId }))).toContainEqual({
      target: '[Symbol.iterator]',
      targetId: 'Method:symbols.js:Range.[Symbol.iterator]#0',
    });
  });
});
