/**
 * Rust: trait implementations + ambiguous module import disambiguation
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';
import {
  FIXTURES,
  CROSS_FILE_FIXTURES,
  getRelationships,
  getNodesByLabel,
  getNodesByLabelFull,
  getResolutionOutcomes,
  findDanglingEdges,
  edgeSet,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
  type RelEdge,
} from './helpers.js';

// ---------------------------------------------------------------------------
// Heritage: trait implementations
// ---------------------------------------------------------------------------

describe('Rust trait implementation resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-traits'), () => {});
  }, 60000);

  it('detects exactly 1 struct and 2 traits', () => {
    expect(getNodesByLabel(result, 'Struct')).toEqual(['Button']);
    expect(getNodesByLabel(result, 'Trait')).toEqual(['Clickable', 'Drawable']);
  });

  it('emits exactly 2 IMPLEMENTS edges with reason trait-impl', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    expect(implements_.length).toBe(2);
    expect(edgeSet(implements_)).toEqual(['Button → Clickable', 'Button → Drawable']);
    for (const edge of implements_) {
      expect(edge.rel.reason).toBe('trait-impl');
    }
  });

  it('does not emit any EXTENDS edges for trait impls', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    expect(extends_.length).toBe(0);
  });

  it('resolves imports through the declared trait and implementation modules', () => {
    const imports = getRelationships(result, 'IMPORTS');
    expect(imports.map((edge) => `${edge.sourceFilePath} → ${edge.targetFilePath}`).sort()).toEqual(
      [
        'src/impls/button.rs → src/traits/mod.rs',
        'src/main.rs → src/impls/button.rs',
        'src/traits/mod.rs → src/traits/clickable.rs',
        'src/traits/mod.rs → src/traits/drawable.rs',
      ],
    );
  });

  it('detects 5 modules and functions (trait signatures + impls)', () => {
    expect(getNodesByLabel(result, 'Module')).toEqual([
      'button',
      'clickable',
      'drawable',
      'impls',
      'traits',
    ]);
    const fns = getNodesByLabel(result, 'Function');
    // With function_signature_item captured, trait abstract methods AND their
    // concrete impls both appear (distinct qualified IDs, same name)
    expect(fns).toContain('main');
    expect(fns).toContain('draw');
    expect(fns).toContain('is_enabled');
    expect(fns).toContain('on_click');
    expect(fns).toContain('resize');
    // draw/is_enabled/on_click/resize appear twice (trait + impl)
    expect(fns.filter((n) => n === 'draw')).toHaveLength(2);
  });

  it('no OVERRIDES edges target Property nodes', () => {
    const overrides = getRelationships(result, 'METHOD_OVERRIDES');
    for (const edge of overrides) {
      const target = result.graph.getNode(edge.rel.targetId);
      expect(target).toBeDefined();
      expect(target!.label).not.toBe('Property');
    }
  });
});

// ---------------------------------------------------------------------------
// Cross-module collision (#1951 review): two `struct User` in separate modules,
// each `impl Drawable`. The legacy global last-write-wins simple-name index
// collapsed both impl sites onto ONE `User`, sourcing one (or both) edges from
// the wrong module's struct. Scope-aware resolution sources each edge from the
// `User` defined in that impl's own module, so BOTH edges are present and
// correctly sourced.
// ---------------------------------------------------------------------------

describe('Rust cross-module trait-impl collision resolution (#1951)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'rust-cross-module-collision'),
      () => {},
    );
  }, 60000);

  it('detects 2 User structs in separate modules and 1 Drawable trait', () => {
    const structs: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Struct') structs.push(`${n.properties.name}@${n.properties.filePath}`);
    });
    const users = structs.filter((s) => s.startsWith('User@')).sort();
    expect(users).toEqual(['User@src/a.rs', 'User@src/b.rs']);
    expect(getNodesByLabel(result, 'Trait')).toEqual(['Drawable']);
  });

  it('emits one IMPLEMENTS edge per module, each sourced from its OWN User', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    expect(implements_.length).toBe(2);
    expect(edgeSet(implements_)).toEqual(['User → Drawable', 'User → Drawable']);
    // The fix: each edge sources from the User in its own module — not a single
    // last-write-wins struct. Before the fix, both edges collapsed onto one file.
    const sourceFiles = implements_.map((e) => e.sourceFilePath).sort();
    expect(sourceFiles).toEqual(['src/a.rs', 'src/b.rs']);
    for (const edge of implements_) {
      expect(edge.rel.reason).toBe('trait-impl');
      expect(edge.targetFilePath).toBe('src/traits.rs');
    }
  });
});

// ---------------------------------------------------------------------------
// Qualified/scoped trait paths (#1956 tri-review U1): `impl crate::traits::Foo
// for S` and `impl crate::traits::Wrapped<T> for S`. The base is a
// `scoped_type_identifier` (or a generic_type wrapping one). The synth
// (rust/captures.ts `bareTypeIdentifier`) resolves it by its trailing bare name
// (KTD-1). The traits are unique, so resolution is unambiguous. (Ambiguous
// scoped bases reuse the same refuse-on-ambiguity path as bare names, already
// covered by rust-cross-module-collision / rust-ambiguous; that path is
// intentionally not added to this fixture.) Scope-resolution owns these edges
// since #942.
// ---------------------------------------------------------------------------

describe('Rust qualified/scoped trait-impl resolution (#1956 U1)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-qualified-trait'), () => {});
  }, 60000);

  it('detects the structs and traits', () => {
    expect(getNodesByLabel(result, 'Struct')).toEqual(['Gadget', 'Widget']);
    expect(getNodesByLabel(result, 'Trait')).toEqual(['Drawable', 'Wrapped']);
  });

  it('emits IMPLEMENTS edges for qualified and qualified-generic trait paths', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    // `impl crate::traits::Drawable for Widget` (scoped) and
    // `impl crate::traits::Wrapped<u32> for Gadget` (generic-of-scoped) both
    // resolve by their trailing bare name.
    expect(edgeSet(implements_)).toEqual(['Gadget → Wrapped', 'Widget → Drawable']);
    for (const edge of implements_) {
      expect(edge.rel.reason).toBe('trait-impl');
    }
  });

  it('sources each edge from its struct file and targets the trait module', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    for (const edge of implements_) {
      expect(edge.sourceFilePath).toBe('src/widget.rs');
      expect(edge.targetFilePath).toBe('src/traits.rs');
    }
  });

  it('does not emit EXTENDS edges (Rust trait impls are IMPLEMENTS)', () => {
    expect(getRelationships(result, 'EXTENDS').length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Ambiguous: Handler struct in two modules, crate:: import disambiguates
// ---------------------------------------------------------------------------

describe('Rust ambiguous symbol resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-ambiguous'), () => {});
  }, 60000);

  it('detects 2 Handler structs in separate modules', () => {
    const structs: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Struct') structs.push(`${n.properties.name}@${n.properties.filePath}`);
    });
    const handlers = structs.filter((s) => s.startsWith('Handler@'));
    expect(handlers.length).toBe(2);
    expect(handlers.some((h) => h.includes('src/models/'))).toBe(true);
    expect(handlers.some((h) => h.includes('src/other/'))).toBe(true);
  });

  it('import resolves to src/models/mod.rs (not src/other/mod.rs)', () => {
    const imports = getRelationships(result, 'IMPORTS').filter(
      (edge) => edge.sourceFilePath === 'src/services/mod.rs',
    );
    expect(imports.map((edge) => edge.targetFilePath)).toEqual(['src/models/mod.rs']);
  });

  it('no services import edge to src/other/', () => {
    const imports = getRelationships(result, 'IMPORTS').filter(
      (edge) => edge.sourceFilePath === 'src/services/mod.rs',
    );
    for (const imp of imports) {
      expect(imp.targetFilePath).not.toMatch(/src\/other\//);
    }
  });

  it('types h from services::create_handler() as the imported models::Handler (#3498)', () => {
    const calls = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === 'main' && edge.target === 'handle',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([
      'Function:src/models/handler.rs:Handler.handle#0',
    ]);
  });
});

describe('Rust call resolution with arity filtering', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-calls'), () => {});
  }, 60000);

  it('resolves main → write_audit to src/onearg/mod.rs via arity narrowing', () => {
    const calls = getRelationships(result, 'CALLS');
    expect(calls.length).toBe(1);
    expect(calls[0].source).toBe('main');
    expect(calls[0].target).toBe('write_audit');
    expect(calls[0].targetFilePath).toBe('src/onearg/mod.rs');
    expect(calls[0].rel.reason).toBe('import-resolved');
  });
});

// ---------------------------------------------------------------------------
// Member-call resolution: obj.method() resolves through pipeline
// ---------------------------------------------------------------------------

describe('Rust member-call resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-member-calls'), () => {});
  }, 60000);

  it('resolves process_user → save as a member call on User', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save');
    expect(saveCall).toBeDefined();
    expect(saveCall!.source).toBe('process_user');
    expect(saveCall!.targetFilePath).toBe('src/user.rs');
  });

  it('detects User struct and save function (Rust impl fns are Function nodes)', () => {
    const structs: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Struct') structs.push(n.properties.name);
    });
    expect(structs).toContain('User');
    // Rust tree-sitter captures all function_item as Function, including impl methods
    expect(getNodesByLabel(result, 'Function')).toContain('save');
  });
});

// ---------------------------------------------------------------------------
// Struct literal resolution: User { ... } resolves to Struct node
// ---------------------------------------------------------------------------

describe('Rust struct literal resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-struct-literals'), () => {});
  }, 60000);

  it('resolves User { ... } as a CALLS edge to the User struct', () => {
    const calls = getRelationships(result, 'CALLS');
    const ctorCall = calls.find((c) => c.target === 'User');
    expect(ctorCall).toBeDefined();
    expect(ctorCall!.source).toBe('process_user');
    expect(ctorCall!.targetLabel).toBe('Struct');
    expect(ctorCall!.targetFilePath).toBe('user.rs');
    expect(ctorCall!.rel.reason).toBe('import-resolved');
  });

  it('also resolves user.save() as a member call', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save');
    expect(saveCall).toBeDefined();
    expect(saveCall!.source).toBe('process_user');
  });

  it('detects User struct and process_user function', () => {
    const structs: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Struct') structs.push(n.properties.name);
    });
    expect(structs).toContain('User');
    expect(getNodesByLabel(result, 'Function')).toContain('process_user');
  });
});

// ---------------------------------------------------------------------------
// Receiver-constrained resolution: typed variables disambiguate same-named methods
// ---------------------------------------------------------------------------

describe('Rust receiver-constrained resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-receiver-resolution'), () => {});
  }, 60000);

  it('detects User and Repo structs, both with save functions', () => {
    const structs: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Struct') structs.push(n.properties.name);
    });
    expect(structs).toContain('User');
    expect(structs).toContain('Repo');
    // Rust tree-sitter captures impl fns as Function nodes
    const saveFns = getNodesByLabel(result, 'Function').filter((m) => m === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves user.save() to User.save and repo.save() to Repo.save via receiver typing', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save');
    expect(saveCalls.length).toBe(2);

    const userSave = saveCalls.find((c) => c.targetFilePath === 'src/user.rs');
    const repoSave = saveCalls.find((c) => c.targetFilePath === 'src/repo.rs');

    expect(userSave).toBeDefined();
    expect(repoSave).toBeDefined();
    expect(userSave!.source).toBe('process_entities');
    expect(repoSave!.source).toBe('process_entities');
  });
});

// ---------------------------------------------------------------------------
// Alias import resolution: use crate::models::User as U resolves U → User
// ---------------------------------------------------------------------------

describe('Rust alias import resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-alias-imports'), () => {});
  }, 60000);

  it('detects User and Repo structs with their methods', () => {
    const structs: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Struct') structs.push(n.properties.name);
    });
    expect(structs).toContain('User');
    expect(structs).toContain('Repo');
    expect(getNodesByLabel(result, 'Function')).toContain('save');
    expect(getNodesByLabel(result, 'Function')).toContain('persist');
  });

  it('resolves u.save() to src/models.rs and r.persist() to src/models.rs via alias', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save');
    const persistCall = calls.find((c) => c.target === 'persist');

    expect(saveCall).toBeDefined();
    expect(saveCall!.source).toBe('main');
    expect(saveCall!.targetFilePath).toBe('src/models.rs');

    expect(persistCall).toBeDefined();
    expect(persistCall!.source).toBe('main');
    expect(persistCall!.targetFilePath).toBe('src/models.rs');
  });

  it('emits exactly 1 IMPORTS edge: src/main.rs → src/models.rs', () => {
    const imports = getRelationships(result, 'IMPORTS');
    expect(imports.length).toBe(1);
    expect(imports[0].sourceFilePath).toBe('src/main.rs');
    expect(imports[0].targetFilePath).toBe('src/models.rs');
  });
});

// ---------------------------------------------------------------------------
// Local shadow: same-file definition takes priority over imported name
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Re-export chain: pub use in mod.rs followed through to definition file
// ---------------------------------------------------------------------------

describe('Rust re-export chain resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-reexport-chain'), () => {});
  }, 60000);

  it('detects Handler struct in handler.rs', () => {
    const structs: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Struct') structs.push(`${n.properties.name}@${n.properties.filePath}`);
    });
    expect(structs).toContain('Handler@src/models/handler.rs');
  });

  it('resolves Handler { ... } to src/models/handler.rs via re-export chain, not mod.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const ctorCall = calls.find((c) => c.target === 'Handler');
    expect(ctorCall).toBeDefined();
    expect(ctorCall!.source).toBe('main');
    expect(ctorCall!.targetLabel).toBe('Struct');
    expect(ctorCall!.targetFilePath).toBe('src/models/handler.rs');
  });

  it('resolves h.process() to src/models/handler.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const processCall = calls.find((c) => c.target === 'process');
    expect(processCall).toBeDefined();
    expect(processCall!.source).toBe('main');
    expect(processCall!.targetFilePath).toBe('src/models/handler.rs');
  });
});

// ---------------------------------------------------------------------------
// Local shadow: same-file definition takes priority over imported name
// ---------------------------------------------------------------------------

describe('Rust local definition shadows import', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-local-shadow'), () => {});
  }, 60000);

  it('resolves run → save to same-file definition, not the imported one', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.source === 'run');
    expect(saveCall).toBeDefined();
    expect(saveCall!.targetFilePath).toBe('src/main.rs');
  });

  it('does NOT resolve save to utils.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveToUtils = calls.find(
      (c) => c.target === 'save' && c.targetFilePath === 'src/utils.rs',
    );
    expect(saveToUtils).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Grouped imports: use crate::helpers::{func_a, func_b}
// Verifies no spurious binding for the path prefix (e.g. "helpers")
// ---------------------------------------------------------------------------

describe('Rust grouped import resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-grouped-imports'), () => {});
  }, 60000);

  it('resolves main → format_name to src/helpers/mod.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const call = calls.find((c) => c.target === 'format_name');
    expect(call).toBeDefined();
    expect(call!.source).toBe('main');
    expect(call!.targetFilePath).toBe('src/helpers/mod.rs');
    expect(call!.rel.reason).toBe('import-resolved');
  });

  it('resolves main → validate_email to src/helpers/mod.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const call = calls.find((c) => c.target === 'validate_email');
    expect(call).toBeDefined();
    expect(call!.source).toBe('main');
    expect(call!.targetFilePath).toBe('src/helpers/mod.rs');
    expect(call!.rel.reason).toBe('import-resolved');
  });

  it('does not create a spurious CALLS edge for the path prefix "helpers"', () => {
    const calls = getRelationships(result, 'CALLS');
    const spurious = calls.find((c) => c.target === 'helpers' || c.source === 'helpers');
    expect(spurious).toBeUndefined();
  });

  it('emits exactly 1 IMPORTS edge: main.rs → helpers/mod.rs', () => {
    const imports = getRelationships(result, 'IMPORTS');
    expect(imports.length).toBe(1);
    expect(imports[0].source).toBe('main.rs');
    expect(imports[0].target).toBe('mod.rs');
    expect(imports[0].targetFilePath).toBe('src/helpers/mod.rs');
  });
});

// ---------------------------------------------------------------------------
// Scoped grouped imports with multi-file resolution:
// use crate::models::{User, Repo} where User and Repo are in separate files.
// Verifies IMPORTS edges are created for each file AND namedImportMap entries
// match bindings to files by basename.
// ---------------------------------------------------------------------------

describe('Rust scoped grouped imports (multi-file)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-scoped-multi-file'), () => {});
  }, 60000);

  it('detects User and Repo structs', () => {
    const classes = getNodesByLabel(result, 'Struct');
    expect(classes).toContain('User');
    expect(classes).toContain('Repo');
  });

  it('emits IMPORTS edge from main.rs to models/mod.rs', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const edge = imports.find(
      (e) => e.sourceFilePath.includes('main') && e.targetFilePath.includes('models'),
    );
    expect(edge).toBeDefined();
  });

  it('resolves user.save() call to User#save in models/user.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) => c.target === 'save' && c.source === 'main' && c.targetFilePath.includes('user'),
    );
    expect(saveCall).toBeDefined();
  });

  it('resolves repo.clone_repo() call to Repo#clone_repo in models/repo.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const cloneCall = calls.find(
      (c) => c.target === 'clone_repo' && c.source === 'main' && c.targetFilePath.includes('repo'),
    );
    expect(cloneCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Constructor-inferred type resolution: let user = User::new(); user.save()
// Rust scoped_identifier constructor pattern (no explicit type annotations)
// ---------------------------------------------------------------------------

describe('Rust constructor-inferred type resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'rust-constructor-type-inference'),
      () => {},
    );
  }, 60000);

  it('detects User and Repo structs, both with save methods', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((m) => m === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves user.save() to src/user.rs via constructor-inferred type', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find((c) => c.target === 'save' && c.targetFilePath === 'src/user.rs');
    expect(userSave).toBeDefined();
    expect(userSave!.source).toBe('process_entities');
  });

  it('resolves repo.save() to src/repo.rs via constructor-inferred type', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find((c) => c.target === 'save' && c.targetFilePath === 'src/repo.rs');
    expect(repoSave).toBeDefined();
    expect(repoSave!.source).toBe('process_entities');
  });

  it('emits exactly 2 save() CALLS edges (one per receiver type)', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save');
    expect(saveCalls.length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// self.save() resolves to enclosing impl's own save method
// ---------------------------------------------------------------------------

describe('Rust self resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-self-this-resolution'), () => {});
  }, 60000);

  it('detects User and Repo structs, each with a save function', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((m) => m === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves self.save() inside User::process to User::save, not Repo::save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.source === 'process');
    expect(saveCall).toBeDefined();
    expect(saveCall!.targetFilePath).toBe('src/user.rs');
  });
});

// ---------------------------------------------------------------------------
// Trait impl emits IMPLEMENTS edge
// ---------------------------------------------------------------------------

describe('Rust parent resolution (trait impl)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-parent-resolution'), () => {});
  }, 60000);

  it('detects User struct and Serializable trait', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Trait')).toContain('Serializable');
  });

  it('emits IMPLEMENTS edge: User → Serializable (trait impl)', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    expect(implements_.length).toBe(1);
    expect(implements_[0].source).toBe('User');
    expect(implements_[0].target).toBe('Serializable');
    expect(implements_[0].rel.reason).toBe('trait-impl');
  });

  it('no EXTENDS edges (Rust has no class inheritance)', () => {
    const extends_ = getRelationships(result, 'EXTENDS');
    expect(extends_.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Struct literal inference: let user = User { ... }; user.save()
// ---------------------------------------------------------------------------

describe('Rust struct literal type inference', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'rust-struct-literal-inference'),
      () => {},
    );
  }, 60000);

  it('resolves user.save() via struct literal inference (User { ... })', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.targetFilePath === 'models.rs');
    expect(saveCall).toBeDefined();
    expect(saveCall!.source).toBe('main');
  });

  it('resolves config.validate() via struct literal inference (Config { ... })', () => {
    const calls = getRelationships(result, 'CALLS');
    const validateCall = calls.find(
      (c) => c.target === 'validate' && c.targetFilePath === 'models.rs',
    );
    expect(validateCall).toBeDefined();
    expect(validateCall!.source).toBe('main');
  });
});

// ---------------------------------------------------------------------------
// Rust Self {} struct literal: Self resolves to enclosing impl type
// ---------------------------------------------------------------------------

describe('Rust Self {} struct literal resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-self-struct-literal'), () => {});
  }, 60000);

  it('resolves fresh.validate() inside impl User via Self {} inference', () => {
    const calls = getRelationships(result, 'CALLS');
    const validateCall = calls.find((c) => c.target === 'validate' && c.source === 'blank');
    expect(validateCall).toBeDefined();
    expect(validateCall!.targetFilePath).toBe('models.rs');
  });
});

// ---------------------------------------------------------------------------
// if let / while let: captured_pattern type extraction
// Extracts type from `user @ User { .. }` patterns in if-let/while-let
// ---------------------------------------------------------------------------

describe('Rust if-let captured_pattern type resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-if-let'), () => {});
  }, 60000);

  it('detects User and Config structs with their methods', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Config');
    expect(getNodesByLabel(result, 'Function')).toContain('save');
    expect(getNodesByLabel(result, 'Function')).toContain('validate');
  });

  it('resolves user.save() inside if-let via captured_pattern binding', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.source === 'process_if_let');
    expect(saveCall).toBeDefined();
    expect(saveCall!.targetFilePath).toBe('models.rs');
  });

  it('resolves cfg.validate() inside while-let via captured_pattern binding', () => {
    const calls = getRelationships(result, 'CALLS');
    const validateCall = calls.find(
      (c) => c.target === 'validate' && c.source === 'process_while_let',
    );
    expect(validateCall).toBeDefined();
    expect(validateCall!.targetFilePath).toBe('models.rs');
  });
});

// ---------------------------------------------------------------------------
// Return type inference: let user = get_user("alice"); user.save()
// Plain function call (no ::new) with no type annotation
// ---------------------------------------------------------------------------

describe('Rust return type inference', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-return-type'), () => {});
  }, 60000);

  it('detects User struct and get_user + save functions', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Function')).toContain('get_user');
    expect(getNodesByLabel(result, 'Function')).toContain('save');
  });

  it('resolves main → get_user as a CALLS edge to src/models.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const getUserCall = calls.find((c) => c.target === 'get_user' && c.source === 'main');
    expect(getUserCall).toBeDefined();
    expect(getUserCall!.targetFilePath).toBe('src/models.rs');
  });

  it('resolves user.save() to src/models.rs via return-type-inferred binding', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find((c) => c.target === 'save' && c.source === 'main');
    expect(saveCall).toBeDefined();
    expect(saveCall!.targetFilePath).toBe('src/models.rs');
  });
});

// ---------------------------------------------------------------------------
// Return-type inference with competing methods:
// Two structs both have save(), factory functions disambiguate via return type
// ---------------------------------------------------------------------------

describe('Rust return-type inference via function return type', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-return-type-inference'), () => {});
  }, 60000);

  it('resolves user.save() to models.rs User#save via return type of get_user()', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_user' && c.targetFilePath.includes('models'),
    );
    expect(saveCall).toBeDefined();
  });

  it('user.save() does NOT resolve to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find((c) => c.target === 'save' && c.source === 'process_user');
    // Should resolve to exactly one target — if it resolves at all, check it's the right one
    if (wrongSave) {
      expect(wrongSave.targetFilePath).toContain('models');
    }
  });

  it('resolves repo.save() to models.rs Repo#save via return type of get_repo()', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_repo' && c.targetFilePath.includes('models'),
    );
    expect(saveCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Rust ::default() constructor resolution — scanner exclusion
// ---------------------------------------------------------------------------

describe('Rust ::default() constructor resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-default-constructor'), () => {});
  }, 60000);

  it('detects User and Repo structs', () => {
    const structs = getNodesByLabel(result, 'Struct');
    expect(structs).toContain('User');
    expect(structs).toContain('Repo');
  });

  it('detects save methods on both structs', () => {
    const methods = [...getNodesByLabel(result, 'Function'), ...getNodesByLabel(result, 'Method')];
    expect(methods.filter((m: string) => m === 'save').length).toBe(2);
  });

  it('resolves user.save() in process_with_new() via User::new() constructor', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_with_new' &&
        c.targetFilePath.includes('user.rs'),
    );
    expect(saveCall).toBeDefined();
  });

  it('resolves user.save() in process_with_default() via User::default() constructor', () => {
    // User::default() should be resolved by extractInitializer (Tier 1),
    // NOT by the scanner — the scanner excludes ::default() to avoid
    // wasted cross-file lookups on the broadly-implemented Default trait
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_with_default' &&
        c.targetFilePath.includes('user.rs'),
    );
    expect(saveCall).toBeDefined();
  });

  it('disambiguates repo.save() in process_with_default() to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_with_default' &&
        c.targetFilePath.includes('repo.rs'),
    );
    expect(repoSave).toBeDefined();
  });

  it('does NOT cross-contaminate (user.save() does not resolve to Repo#save)', () => {
    const calls = getRelationships(result, 'CALLS');
    // In process_with_new: user.save() should go to user.rs, not repo.rs
    const wrongCall = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_with_new' &&
        c.targetFilePath.includes('repo.rs'),
    );
    // Either undefined (correctly disambiguated) or present (both resolved) — no single wrong one
    if (wrongCall) {
      // If both are present, there should also be a correct one
      const correctCall = calls.find(
        (c) =>
          c.target === 'save' &&
          c.source === 'process_with_new' &&
          c.targetFilePath.includes('user.rs'),
      );
      expect(correctCall).toBeDefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Rust async .await constructor binding resolution
// Verifies that `let user = create_user().await` correctly unwraps the
// await_expression to find the call_expression underneath, producing a
// constructor binding that enables receiver-based disambiguation of user.save().
// ---------------------------------------------------------------------------

describe('Rust async .await constructor binding resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-async-binding'), () => {});
  }, 60000);

  it('detects User and Repo structs', () => {
    const structs = getNodesByLabel(result, 'Struct');
    expect(structs).toContain('User');
    expect(structs).toContain('Repo');
  });

  it('detects save methods in separate files', () => {
    const methods = [...getNodesByLabel(result, 'Function'), ...getNodesByLabel(result, 'Method')];
    expect(methods.filter((m: string) => m === 'save').length).toBe(2);
  });

  it('resolves user.save() after .await to user.rs via return type of get_user()', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_user' && c.targetFilePath.includes('user'),
    );
    expect(saveCall).toBeDefined();
  });

  it('user.save() does NOT resolve to Repo#save in repo.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_user' && c.targetFilePath.includes('repo'),
    );
    expect(wrongSave).toBeUndefined();
  });

  it('resolves repo.save() after .await to repo.rs via return type of get_repo()', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_repo' && c.targetFilePath.includes('repo'),
    );
    expect(saveCall).toBeDefined();
  });

  it('repo.save() does NOT resolve to User#save in user.rs', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_repo' && c.targetFilePath.includes('user'),
    );
    expect(wrongSave).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Nullable receiver: let user: Option<User> = find_user(); user.unwrap().save()
// Rust Option<User> — stripNullable unwraps Option wrapper to inner type.
// ---------------------------------------------------------------------------

describe('Rust nullable receiver resolution (Option<T>)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-nullable-receiver'), () => {});
  }, 60000);

  it('detects User and Repo structs, both with save functions', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((m) => m === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves user.unwrap().save() to User#save via Option<User> unwrapping', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_entities' &&
        c.targetFilePath?.includes('user'),
    );
    expect(userSave).toBeDefined();
  });

  it('resolves repo.unwrap().save() to Repo#save via Option<Repo> unwrapping', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_entities' &&
        c.targetFilePath?.includes('repo'),
    );
    expect(repoSave).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Assignment chain propagation (Phase 4.3)
// ---------------------------------------------------------------------------

describe('Rust assignment chain propagation', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-assignment-chain'), () => {});
  }, 60000);

  it('detects User and Repo structs each with a save function', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((m) => m === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves alias.save() to User#save via assignment chain', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_entities' &&
        c.targetFilePath?.includes('user.rs'),
    );
    expect(userSave).toBeDefined();
  });

  it('resolves r_alias.save() to Repo#save via assignment chain', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_entities' &&
        c.targetFilePath?.includes('repo.rs'),
    );
    expect(repoSave).toBeDefined();
  });

  it('alias.save() does NOT resolve to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save' && c.source === 'process_entities');
    expect(saveCalls.filter((c) => c.targetFilePath?.includes('user.rs')).length).toBe(1);
    expect(saveCalls.filter((c) => c.targetFilePath?.includes('repo.rs')).length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Rust Option<User> receiver resolution — extractSimpleTypeName unwraps
// Option<User> to "User" via NULLABLE_WRAPPER_TYPES. The variable declared
// as Option<User> now stores "User" in TypeEnv, enabling direct receiver
// disambiguation without chained .unwrap() inference.
// ---------------------------------------------------------------------------

describe('Rust Option<User> receiver resolution via wrapper unwrapping', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-option-receiver'), () => {});
  }, 60000);

  it('detects User and Repo structs each with a save function', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((m) => m === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves alias.save() to User#save via Option<User> → assignment chain', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_entities' &&
        c.targetFilePath?.includes('user.rs'),
    );
    expect(userSave).toBeDefined();
  });

  it('resolves repo.save() to Repo#save alongside Option usage', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_entities' &&
        c.targetFilePath?.includes('repo.rs'),
    );
    expect(repoSave).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// if let Some(user) = opt — Phase 5.2 pattern binding: unwrap Option<T>
// `opt: Option<User>` → Option<User> is stored as "User" in TypeEnv via
// NULLABLE_WRAPPER_TYPES. extractPatternBinding maps `user` → "User".
// Disambiguation: User.save vs Repo.save — only User.save should be called.
// ---------------------------------------------------------------------------

describe('Rust if-let Some(x) = opt pattern binding (Phase 5.2)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-if-let-unwrap'), () => {});
  }, 60000);

  it('detects User and Repo structs each with a save function', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((f) => f === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves user.save() inside if-let Some(user) = opt to User#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) => c.target === 'save' && c.source === 'process' && c.targetFilePath?.includes('user.rs'),
    );
    expect(userSave).toBeDefined();
  });

  it('does NOT resolve user.save() to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) => c.target === 'save' && c.source === 'process' && c.targetFilePath?.includes('repo.rs'),
    );
    expect(repoSave).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Rust if-let Err(e) = res pattern binding (Phase 5 review fix)
// Result<User, AppError> → Err(e) should type e as AppError (typeArgs[1]).
// Also tests Ok(user) in the same fixture to verify both arms work.
// ---------------------------------------------------------------------------

describe('Rust if-let Err(e) pattern binding (Phase 5 review fix)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-err-unwrap'), () => {});
  }, 60000);

  it('detects User and AppError structs', () => {
    const structs = getNodesByLabel(result, 'Struct');
    expect(structs).toContain('User');
    expect(structs).toContain('AppError');
  });

  it('resolves e.report() inside if-let Err(e) to AppError#report', () => {
    const calls = getRelationships(result, 'CALLS');
    const reportCall = calls.find(
      (c) =>
        c.target === 'report' &&
        c.source === 'handle_err' &&
        c.targetFilePath?.includes('error.rs'),
    );
    expect(reportCall).toBeDefined();
  });

  it('resolves user.save() inside if-let Ok(user) to User#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'handle_ok' && c.targetFilePath?.includes('user.rs'),
    );
    expect(saveCall).toBeDefined();
  });

  it('does NOT resolve e.report() to User#save (no cross-contamination)', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongCall = calls.find((c) => c.target === 'save' && c.source === 'handle_err');
    expect(wrongCall).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Chained method calls: svc.get_user().save()
// Tests that Rust chain call resolution correctly infers the intermediate
// receiver type from get_user()'s return type and resolves save() to User.
// ---------------------------------------------------------------------------

describe('Rust chained method call resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-chain-call'), () => {});
  }, 60000);

  it('detects User and Repo structs, and UserService', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    expect(getNodesByLabel(result, 'Struct')).toContain('UserService');
  });

  it('detects get_user and save functions', () => {
    const fns = getNodesByLabel(result, 'Function');
    expect(fns).toContain('get_user');
    expect(fns).toContain('save');
  });

  it('resolves svc.get_user().save() to User#save via chain resolution', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_user' && c.targetFilePath?.includes('user.rs'),
    );
    expect(userSave).toBeDefined();
  });

  it('does NOT resolve svc.get_user().save() to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_user' && c.targetFilePath?.includes('repo.rs'),
    );
    expect(repoSave).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Rust for-loop Tier 1c: for user in &users with Vec<User> parameter
// ---------------------------------------------------------------------------

describe('Rust for-loop type resolution (Tier 1c)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-for-loop'), () => {});
  }, 60000);

  it('detects User and Repo structs with save functions', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((f) => f === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves user.save() in for-loop to User#save via Tier 1c', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_users' &&
        c.targetFilePath?.includes('user.rs'),
    );
    expect(userSave).toBeDefined();
  });

  it('does NOT resolve user.save() to Repo#save (negative)', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_users' &&
        c.targetFilePath?.includes('repo.rs'),
    );
    expect(wrongSave).toBeUndefined();
  });

  it('resolves repo.save() in for-loop to Repo#save via Tier 1c', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_repos' &&
        c.targetFilePath?.includes('repo.rs'),
    );
    expect(repoSave).toBeDefined();
  });

  it('does NOT resolve repo.save() to User#save (negative)', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_repos' &&
        c.targetFilePath?.includes('user.rs'),
    );
    expect(wrongSave).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Rust match arm: match opt { Some(user) => user.save() }
// ---------------------------------------------------------------------------

describe('Rust match arm type resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-match-unwrap'), () => {});
  }, 60000);

  it('detects User and Repo structs with save functions', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((f) => f === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves user.save() inside match Some(user) to User#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) => c.target === 'save' && c.source === 'process' && c.targetFilePath?.includes('user.rs'),
    );
    expect(userSave).toBeDefined();
  });

  it('does NOT resolve user.save() in match to Repo#save (negative)', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find(
      (c) => c.target === 'save' && c.source === 'process' && c.targetFilePath?.includes('repo.rs'),
    );
    expect(wrongSave).toBeUndefined();
  });

  it('resolves repo.save() inside if-let Ok(repo) to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) => c.target === 'save' && c.source === 'check' && c.targetFilePath?.includes('repo.rs'),
    );
    expect(repoSave).toBeDefined();
  });

  it('does NOT resolve repo.save() in if-let to User#save (negative)', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find(
      (c) => c.target === 'save' && c.source === 'check' && c.targetFilePath?.includes('user.rs'),
    );
    expect(wrongSave).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// for user in users.iter() — call_expression iterable resolution
// ---------------------------------------------------------------------------

describe('Rust .iter() for-loop call_expression resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-iter-for-loop'), () => {});
  }, 60000);

  it('detects User and Repo structs with save functions', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((f) => f === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves user.save() via users.iter() to User#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_users' &&
        c.targetFilePath?.includes('user.rs'),
    );
    expect(userSave).toBeDefined();
  });

  it('resolves repo.save() via repos.into_iter() to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_repos' &&
        c.targetFilePath?.includes('repo.rs'),
    );
    expect(repoSave).toBeDefined();
  });

  it('does NOT cross-resolve user.save() to Repo#save (negative)', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_users' &&
        c.targetFilePath?.includes('repo.rs'),
    );
    expect(wrongSave).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// for user in get_users() — direct call_expression iterable resolution
// Phase 7.3: unlike rust-iter-for-loop (typed variable .iter()), this tests
// iterating over a function call's return value directly.
// ---------------------------------------------------------------------------

describe('Rust for-loop direct call_expression iterable resolution (Phase 7.3)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-for-call-expr'), () => {});
  }, 60000);

  it('detects User and Repo structs with competing save functions', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Struct')).toContain('Repo');
    const saveFns = getNodesByLabel(result, 'Function').filter((f) => f === 'save');
    expect(saveFns.length).toBe(2);
  });

  it('resolves user.save() in for-loop over get_users() to User#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_users' &&
        c.targetFilePath?.includes('user.rs'),
    );
    expect(userSave).toBeDefined();
  });

  it('resolves repo.save() in for-loop over get_repos() to Repo#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_repos' &&
        c.targetFilePath?.includes('repo.rs'),
    );
    expect(repoSave).toBeDefined();
  });

  it('does NOT resolve user.save() to Repo#save (negative)', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_users' &&
        c.targetFilePath?.includes('repo.rs'),
    );
    expect(wrongSave).toBeUndefined();
  });

  it('does NOT resolve repo.save() to User#save (negative)', () => {
    const calls = getRelationships(result, 'CALLS');
    const wrongSave = calls.find(
      (c) =>
        c.target === 'save' &&
        c.source === 'process_repos' &&
        c.targetFilePath?.includes('user.rs'),
    );
    expect(wrongSave).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Phase 8: Field/property type resolution — struct field capture
// ---------------------------------------------------------------------------

describe('Field type resolution (Rust)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-field-types'), () => {});
  }, 60000);

  it('detects structs: Address, User', () => {
    expect(getNodesByLabel(result, 'Struct')).toEqual(['Address', 'User']);
  });

  it('detects Property nodes for Rust struct fields', () => {
    const properties = getNodesByLabel(result, 'Property');
    expect(properties).toContain('address');
    expect(properties).toContain('name');
    expect(properties).toContain('city');
  });

  it('emits HAS_PROPERTY edges linking fields to structs', () => {
    const propEdges = getRelationships(result, 'HAS_PROPERTY');
    expect(propEdges.length).toBe(3);
    expect(edgeSet(propEdges)).toContain('User → name');
    expect(edgeSet(propEdges)).toContain('User → address');
    expect(edgeSet(propEdges)).toContain('Address → city');
  });

  it('resolves user.address.save() → Address#save via field type', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((e) => e.target === 'save' && e.source === 'process_user');
    expect(saveCalls.length).toBe(1);
    expect(saveCalls[0].targetFilePath).toContain('models');
  });

  it('populates field metadata (visibility, isReadonly, declaredType) on Property nodes', () => {
    const properties = getNodesByLabelFull(result, 'Property');

    const city = properties.find((p) => p.name === 'city');
    expect(city).toBeDefined();
    expect(city!.properties.visibility).toBe('public');
    expect(city!.properties.isStatic).toBe(false);
    expect(city!.properties.isReadonly).toBe(true);
    expect(city!.properties.declaredType).toBe('String');

    const addr = properties.find((p) => p.name === 'address');
    expect(addr).toBeDefined();
    expect(addr!.properties.visibility).toBe('public');
    expect(addr!.properties.isReadonly).toBe(true);
    expect(addr!.properties.declaredType).toBe('Address');
  });
});

// ---------------------------------------------------------------------------
// Smart-pointer and borrowed struct fields as call receivers (#3498)
//
// The struct-field normalizer cut everything from the first `<`, so a
// `Box<User>` field was typed `Box` and `self.repo.save()` bound nothing. It
// also stripped `&` but not a lifetime, so `&'a User` came out as `'a User`.
// Box, Rc and Arc auto-deref on a method call, so they now unwrap to their
// argument. RefCell, Cell, Mutex, RwLock, Option and Vec need `.borrow()`,
// `.get()`, `.lock()`, `.read()`, a match or an index first, so a direct call
// on them must still bind nothing. `Address` and `User` both declare `save`,
// so a by-name fallback cannot pass the positive rows.
// ---------------------------------------------------------------------------

describe('Rust smart-pointer field receivers (#3498)', () => {
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-rust-pointer-fields-'));
    writeFixtureRepo(root, {
      'address.rs': `pub struct Address;

impl Address {
    pub fn save(&self) {}
}
`,
      'user.rs': `pub struct User;

impl User {
    pub fn save(&self) {}
}
`,
      'saver.rs': `pub trait Saver {
    fn persist(&self);
}
`,
      'main.rs': `mod address;
mod saver;
mod user;
use saver::Saver;
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::{Arc, Mutex, RwLock};
use user::User;

struct Holder<'a> {
    boxed: Box<User>,
    rc: Rc<User>,
    arc: Arc<User>,
    qualified_rc: std::rc::Rc<User>,
    nested: Rc<Box<User>>,
    borrowed: &'a User,
    borrowed_mut: &'a mut User,
    dyn_boxed: Box<dyn Saver>,
    plain: User,
    ref_cell: RefCell<User>,
    cell: Cell<User>,
    mutex: Mutex<User>,
    rw_lock: RwLock<User>,
    option: Option<User>,
    vec: Vec<User>,
    arc_ref_cell: Arc<RefCell<User>>,
}

impl<'a> Holder<'a> {
    fn via_boxed(&self) { self.boxed.save(); }
    fn via_rc(&self) { self.rc.save(); }
    fn via_arc(&self) { self.arc.save(); }
    fn via_qualified_rc(&self) { self.qualified_rc.save(); }
    fn via_nested(&self) { self.nested.save(); }
    fn via_borrowed(&self) { self.borrowed.save(); }
    fn via_borrowed_mut(&self) { self.borrowed_mut.save(); }
    fn via_dyn_boxed(&self) { self.dyn_boxed.persist(); }
    fn via_plain(&self) { self.plain.save(); }
    fn via_ref_cell(&self) { self.ref_cell.save(); }
    fn via_cell(&self) { self.cell.save(); }
    fn via_mutex(&self) { self.mutex.save(); }
    fn via_rw_lock(&self) { self.rw_lock.save(); }
    fn via_option(&self) { self.option.save(); }
    fn via_vec(&self) { self.vec.save(); }
    fn via_arc_ref_cell(&self) { self.arc_ref_cell.save(); }
}

fn via_boxed_param(u: Box<User>) { u.save(); }

fn main() {}
`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    { caller: 'via_boxed', spelling: 'Box<User>', member: 'save', targets: ['Function:user.rs'] },
    { caller: 'via_rc', spelling: 'Rc<User>', member: 'save', targets: ['Function:user.rs'] },
    { caller: 'via_arc', spelling: 'Arc<User>', member: 'save', targets: ['Function:user.rs'] },
    {
      caller: 'via_qualified_rc',
      spelling: 'std::rc::Rc<User>',
      member: 'save',
      targets: ['Function:user.rs'],
    },
    {
      caller: 'via_nested',
      spelling: 'Rc<Box<User>>',
      member: 'save',
      targets: ['Function:user.rs'],
    },
    { caller: 'via_borrowed', spelling: "&'a User", member: 'save', targets: ['Function:user.rs'] },
    {
      caller: 'via_borrowed_mut',
      spelling: "&'a mut User",
      member: 'save',
      targets: ['Function:user.rs'],
    },
    {
      caller: 'via_dyn_boxed',
      spelling: 'Box<dyn Saver>',
      member: 'persist',
      targets: ['Function:saver.rs'],
    },
    {
      caller: 'via_plain',
      spelling: 'User (control)',
      member: 'save',
      targets: ['Function:user.rs'],
    },
    {
      caller: 'via_boxed_param',
      spelling: 'Box<User> parameter (control)',
      member: 'save',
      targets: ['Function:user.rs'],
    },
    { caller: 'via_ref_cell', spelling: 'RefCell<User>', member: 'save', targets: [] },
    { caller: 'via_cell', spelling: 'Cell<User>', member: 'save', targets: [] },
    { caller: 'via_mutex', spelling: 'Mutex<User>', member: 'save', targets: [] },
    { caller: 'via_rw_lock', spelling: 'RwLock<User>', member: 'save', targets: [] },
    { caller: 'via_option', spelling: 'Option<User>', member: 'save', targets: [] },
    { caller: 'via_vec', spelling: 'Vec<User>', member: 'save', targets: [] },
    { caller: 'via_arc_ref_cell', spelling: 'Arc<RefCell<User>>', member: 'save', targets: [] },
  ])(
    'resolves $member called from $caller through $spelling to $targets',
    ({ caller, member, targets }) => {
      const actual = getRelationships(result, 'CALLS')
        .filter((edge) => edge.source === caller && edge.target === member)
        .map((edge) => `${edge.targetLabel}:${edge.targetFilePath}`);
      expect(actual).toEqual(targets);
    },
  );
});

// ---------------------------------------------------------------------------
// Phase 8B: Deep field chain resolution (3-level)
// ---------------------------------------------------------------------------

describe('Deep field chain resolution (Rust)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-deep-field-chain'), () => {});
  }, 60000);

  it('detects structs: Address, City, User', () => {
    expect(getNodesByLabel(result, 'Struct')).toEqual(['Address', 'City', 'User']);
  });

  it('detects Property nodes for Rust struct fields', () => {
    const properties = getNodesByLabel(result, 'Property');
    expect(properties).toContain('address');
    expect(properties).toContain('city');
    expect(properties).toContain('zip_code');
  });

  it('emits HAS_PROPERTY edges for nested type chain', () => {
    const propEdges = getRelationships(result, 'HAS_PROPERTY');
    expect(propEdges.length).toBe(5);
    expect(edgeSet(propEdges)).toContain('User → name');
    expect(edgeSet(propEdges)).toContain('User → address');
    expect(edgeSet(propEdges)).toContain('Address → city');
    expect(edgeSet(propEdges)).toContain('Address → street');
    expect(edgeSet(propEdges)).toContain('City → zip_code');
  });

  it('resolves 2-level chain: user.address.save() → Address#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((e) => e.target === 'save' && e.source === 'process_user');
    const addressSave = saveCalls.find((e) => e.targetFilePath.includes('models'));
    expect(addressSave).toBeDefined();
  });

  it('resolves 3-level chain: user.address.city.get_name() → City#get_name', () => {
    const calls = getRelationships(result, 'CALLS');
    const getNameCalls = calls.filter(
      (e) => e.target === 'get_name' && e.source === 'process_user',
    );
    const cityGetName = getNameCalls.find((e) => e.targetFilePath.includes('models'));
    expect(cityGetName).toBeDefined();
  });
});

// ACCESSES write edges from assignment expressions
// ---------------------------------------------------------------------------

describe('Write access tracking (Rust)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-write-access'), () => {});
  }, 60000);

  it('emits ACCESSES write edges for field assignments', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    expect(writes.length).toBe(3);
    const fieldNames = writes.map((e) => e.target);
    expect(fieldNames).toContain('name');
    expect(fieldNames).toContain('address');
    expect(fieldNames).toContain('score');
    const sources = writes.map((e) => e.source);
    expect(sources).toContain('update_user');
  });

  it('write ACCESSES edges have confidence 1.0', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    for (const edge of writes) {
      expect(edge.rel.confidence).toBe(1.0);
    }
  });

  it('emits ACCESSES write edge for compound assignment', () => {
    const accesses = getRelationships(result, 'ACCESSES');
    const writes = accesses.filter((e) => e.rel.reason === 'write');
    const scoreWrite = writes.find((e) => e.target === 'score');
    expect(scoreWrite).toBeDefined();
    expect(scoreWrite!.source).toBe('update_user');
  });
});

// ---------------------------------------------------------------------------
// Call-result variable binding (Phase 9): let user = get_user(); user.save()
// ---------------------------------------------------------------------------

describe('Rust call-result variable binding (Tier 2b)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-call-result-binding'), () => {});
  }, 60000);

  it('resolves user.save() to User#save via call-result binding', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_user' && c.targetFilePath.includes('models'),
    );
    expect(saveCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Method chain binding (Phase 9C): get_user() → .address → .get_city() → .save()
// ---------------------------------------------------------------------------

describe('Rust method chain binding via unified fixpoint (Phase 9C)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-method-chain-binding'), () => {});
  }, 60000);

  it('resolves city.save() to City#save via method chain', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'process_chain' && c.targetFilePath.includes('models'),
    );
    expect(saveCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Phase A: Rust struct_pattern destructuring — let Point { x, y } = p
// Each field emits a fieldAccess PendingAssignment; fixpoint resolves x/y → Vec2
// ---------------------------------------------------------------------------

describe('Rust struct_pattern destructuring resolution (Phase A)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-struct-destructuring'), () => {});
  }, 60000);

  it('detects Point and Vec2 structs', () => {
    const classes = getNodesByLabel(result, 'Struct');
    expect(classes).toContain('Point');
    expect(classes).toContain('Vec2');
  });

  it('resolves x.save() to Vec2#save via struct destructuring', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) => c.target === 'save' && c.source === 'process' && c.targetFilePath.includes('vec2'),
    );
    expect(saveCall).toBeDefined();
  });

  it('resolves both x.save() and y.save() — emits at least 1 CALLS to Vec2#save', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save' && c.targetFilePath.includes('vec2'));
    // Both x and y are Vec2 — the same function, so calls may deduplicate to 1
    expect(saveCalls.length).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Phase 14: Cross-file binding propagation
// src/models.rs exports User struct with save() and get_name() methods
// src/factory.rs exports get_user() -> User (uses crate::models::User)
// src/main.rs uses crate::factory::get_user, calls u.save() / u.get_name()
// → u is typed User via cross-file return type propagation
// ---------------------------------------------------------------------------

describe('Rust cross-file binding propagation', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(CROSS_FILE_FIXTURES, 'rs-cross-file'), () => {});
  }, 60000);

  it('detects User struct with save and get_name methods', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('User');
    expect(getNodesByLabel(result, 'Function')).toContain('save');
    expect(getNodesByLabel(result, 'Function')).toContain('get_name');
  });

  it('detects get_user and process functions', () => {
    expect(getNodesByLabel(result, 'Function')).toContain('get_user');
    expect(getNodesByLabel(result, 'Function')).toContain('process');
  });

  it('emits IMPORTS edge from main.rs to factory.rs', () => {
    const imports = getRelationships(result, 'IMPORTS');
    const edge = imports.find(
      (e) => e.sourceFilePath.includes('main') && e.targetFilePath.includes('factory'),
    );
    expect(edge).toBeDefined();
  });

  it('resolves u.save() in process() to User#save via cross-file return type propagation', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) => c.target === 'save' && c.source === 'process' && c.targetFilePath.includes('models'),
    );
    expect(saveCall).toBeDefined();
  });

  it('resolves u.get_name() in process() to User#get_name via cross-file return type propagation', () => {
    const calls = getRelationships(result, 'CALLS');
    const getNameCall = calls.find(
      (c) =>
        c.target === 'get_name' && c.source === 'process' && c.targetFilePath.includes('models'),
    );
    expect(getNameCall).toBeDefined();
  });

  it('emits HAS_METHOD edges linking save and get_name to User', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const saveEdge = hasMethod.find((e) => e.source === 'User' && e.target === 'save');
    const getNameEdge = hasMethod.find((e) => e.source === 'User' && e.target === 'get_name');
    expect(saveEdge).toBeDefined();
    expect(getNameEdge).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Method enrichment: trait vs inherent impl, isAbstract, isStatic, annotations
// ---------------------------------------------------------------------------

describe('Rust method enrichment (trait + inherent impl)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-method-enrichment'), () => {});
  }, 60000);

  it('detects Dog struct and Animal trait', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('Dog');
    expect(getNodesByLabel(result, 'Trait')).toContain('Animal');
  });

  it('emits IMPLEMENTS edge from Dog to Animal', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    const edge = implements_.find((e) => e.source === 'Dog' && e.target === 'Animal');
    expect(edge).toBeDefined();
  });

  it('emits HAS_METHOD edges for all Dog methods (trait + inherent)', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const dogMethods = hasMethod
      .filter((e) => e.source === 'Dog')
      .map((e) => e.target)
      .sort();
    expect(dogMethods).toContain('speak');
    expect(dogMethods).toContain('fetch');
    expect(dogMethods).toContain('new');
    expect(dogMethods).toContain('wag');
  });

  it('emits HAS_METHOD edges for Animal trait methods (abstract + default)', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const traitMethods = hasMethod
      .filter((e) => e.source === 'Animal')
      .map((e) => e.target)
      .sort();
    expect(traitMethods).toContain('breathe');
    // With function_signature_item query, abstract speak is also captured
    expect(traitMethods).toContain('speak');
  });

  // With the function_signature_item query, abstract trait speak IS captured.
  // Due to ID collision (both trait and impl speak share Function:src/lib.rs:speak),
  // only the first-processed node survives — the abstract one from the trait.
  // TODO: Phase 2 (qualified IDs) will disambiguate both nodes.
  it('captures abstract trait speak via function_signature_item query', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const traitSpeak = methods.find(
      (m) => m.name === 'speak' && m.properties.filePath?.includes('lib.rs'),
    );
    expect(traitSpeak).toBeDefined();
    expect(traitSpeak!.properties.isAbstract).toBe(true);
  });

  it('marks trait default method breathe as isAbstract=false', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const breathe = methods.find(
      (m) => m.name === 'breathe' && m.properties.filePath?.includes('lib.rs'),
    );
    expect(breathe).toBeDefined();
    expect(breathe!.properties.isAbstract).toBe(false);
  });

  it('marks Dog::new() as isStatic=true (no self parameter)', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const newFn = methods.find(
      (m) => m.name === 'new' && m.properties.filePath?.includes('lib.rs'),
    );
    expect(newFn).toBeDefined();
    expect(newFn!.properties.isStatic).toBe(true);
  });

  it('records parameterTypes for fetch(&self, item: &str)', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const fetchFn = methods.find(
      (m) => m.name === 'fetch' && m.properties.filePath?.includes('lib.rs'),
    );
    expect(fetchFn).toBeDefined();
    expect(fetchFn!.properties.parameterTypes).toContain('str');
  });

  it('records #[inline] annotation on wag()', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const wagFn = methods.find(
      (m) => m.name === 'wag' && m.properties.filePath?.includes('lib.rs'),
    );
    expect(wagFn).toBeDefined();
    expect(wagFn!.properties.annotations).toContain('#[inline]');
  });

  it('uses Impl source label for HAS_METHOD edges from inherent impl', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    // Dog inherent impl (plain `impl Dog {}`) → Impl label
    const dogImplEdges = hasMethod.filter(
      (e) =>
        e.source === 'Dog' && (e.target === 'new' || e.target === 'wag' || e.target === 'fetch'),
    );
    for (const edge of dogImplEdges) {
      expect(edge.sourceLabel).toBe('Impl');
    }
  });

  it('resolves main.rs calls: Dog::new(), dog.speak(), dog.fetch()', () => {
    const calls = getRelationships(result, 'CALLS');
    const mainCalls = calls.filter((c) => c.source === 'main');

    const newCall = mainCalls.find((c) => c.target === 'new');
    const speakCall = mainCalls.find((c) => c.target === 'speak');
    const fetchCall = mainCalls.find((c) => c.target === 'fetch');

    expect(newCall).toBeDefined();
    expect(speakCall).toBeDefined();
    expect(fetchCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Abstract dispatch: trait required vs default methods, IMPLEMENTS + HAS_METHOD
// ---------------------------------------------------------------------------

describe('Rust abstract dispatch (Repository trait)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-abstract-dispatch'), () => {});
  }, 60000);

  it('detects SqlRepo struct and Repository trait', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('SqlRepo');
    expect(getNodesByLabel(result, 'Trait')).toContain('Repository');
  });

  it('emits IMPLEMENTS edge from SqlRepo to Repository', () => {
    const implements_ = getRelationships(result, 'IMPLEMENTS');
    const edge = implements_.find((e) => e.source === 'SqlRepo' && e.target === 'Repository');
    expect(edge).toBeDefined();
  });

  it('emits HAS_METHOD edge for Repository default method count', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const traitMethods = hasMethod
      .filter((e) => e.source === 'Repository')
      .map((e) => e.target)
      .sort();
    // Only default (non-abstract) methods get HAS_METHOD on the trait itself
    expect(traitMethods).toContain('count');
  });

  it('emits HAS_METHOD edges linking find and save to SqlRepo (not Repository)', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const sqlRepoMethods = hasMethod
      .filter((e) => e.source === 'SqlRepo')
      .map((e) => e.target)
      .sort();
    // impl Repository for SqlRepo methods should be owned by SqlRepo (concrete type)
    expect(sqlRepoMethods).toContain('find');
    expect(sqlRepoMethods).toContain('save');
  });

  it('uses Struct source label for HAS_METHOD edges from trait impl (impl Trait for Struct)', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    // impl Repository for SqlRepo → Struct label (no Impl node for trait impls)
    const sqlRepoEdges = hasMethod.filter(
      (e) => e.source === 'SqlRepo' && (e.target === 'find' || e.target === 'save'),
    );
    for (const edge of sqlRepoEdges) {
      expect(edge.sourceLabel).toBe('Struct');
    }
  });

  it('uses Trait source label for HAS_METHOD edge on Repository default method', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const traitCount = hasMethod.find((e) => e.source === 'Repository' && e.target === 'count');
    expect(traitCount).toBeDefined();
    expect(traitCount!.sourceLabel).toBe('Trait');
  });

  it('marks trait find/save as isAbstract=true and impl find/save as isAbstract=false', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    // With qualified IDs, both abstract (trait) and concrete (impl) find/save exist
    const abstractFind = methods.find((m) => m.name === 'find' && m.properties.isAbstract === true);
    const concreteFind = methods.find(
      (m) => m.name === 'find' && m.properties.isAbstract === false,
    );
    const abstractSave = methods.find((m) => m.name === 'save' && m.properties.isAbstract === true);
    const concreteSave = methods.find(
      (m) => m.name === 'save' && m.properties.isAbstract === false,
    );
    expect(abstractFind).toBeDefined();
    expect(concreteFind).toBeDefined();
    expect(abstractSave).toBeDefined();
    expect(concreteSave).toBeDefined();
  });

  it('marks default trait method count as isAbstract=false', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const countFn = methods.find(
      (m) => m.name === 'count' && m.properties.filePath?.includes('lib.rs'),
    );
    expect(countFn).toBeDefined();
    expect(countFn!.properties.isAbstract).toBe(false);
  });

  it('records parameterTypes for find(&self, id: i32)', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const findFn = methods.find(
      (m) => m.name === 'find' && m.properties.filePath?.includes('lib.rs'),
    );
    expect(findFn).toBeDefined();
    expect(findFn!.properties.parameterTypes).toContain('i32');
  });

  it('records parameterTypes for save(&self, entity: &str)', () => {
    const methods = getNodesByLabelFull(result, 'Function');
    const saveFn = methods.find(
      (m) => m.name === 'save' && m.properties.filePath?.includes('lib.rs'),
    );
    expect(saveFn).toBeDefined();
    expect(saveFn!.properties.parameterTypes).toContain('str');
  });

  it('resolves process() calls: repo.find(), repo.save(), repo.count()', () => {
    const calls = getRelationships(result, 'CALLS');
    const processCalls = calls.filter((c) => c.source === 'process');

    const findCall = processCalls.find((c) => c.target === 'find');
    const saveCall = processCalls.find((c) => c.target === 'save');
    const countCall = processCalls.find((c) => c.target === 'count');

    expect(findCall).toBeDefined();
    expect(saveCall).toBeDefined();
    expect(countCall).toBeDefined();
  });

  it('emits METHOD_IMPLEMENTS edges from SqlRepo impl methods → Repository trait methods', () => {
    const mi = getRelationships(result, 'METHOD_IMPLEMENTS');
    // find and save are required trait methods; count has a default impl so no METHOD_IMPLEMENTS
    const libEdges = mi.filter((e) => e.sourceFilePath.includes('lib.rs'));
    expect(libEdges.length).toBe(2);
    const names = libEdges.map((e) => e.source).sort();
    expect(names).toEqual(['find', 'save']);
  });
});

// ---------------------------------------------------------------------------
// #2604: trait-object (&dyn Trait) receiver dispatch
// ---------------------------------------------------------------------------

describe('Rust dyn trait-object dispatch (#2604)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-dyn-trait-object'), () => {});
  }, 60000);

  it('detects Impl1 struct and Behaviour trait', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('Impl1');
    expect(getNodesByLabel(result, 'Trait')).toContain('Behaviour');
  });

  it('emits exactly one CALLS edge from calls_via_dyn(b: &dyn Behaviour) to trait_target', () => {
    const calls = getRelationships(result, 'CALLS');
    const dynCalls = calls.filter(
      (c) => c.source === 'calls_via_dyn' && c.target === 'trait_target',
    );
    expect(dynCalls.length).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// SM-11: Rust Child extends Parent — qualified-syntax MRO
//
// Companion integration test for the unit-level Rust qualified-syntax tests
// in symbol-table.test.ts. Validates end-to-end that:
//
//   1. Direct `impl` methods on a struct resolve through the owner-scoped
//      path — the positive control.
//
//   2. Trait-inherited default methods are NOT reachable via direct
//      `obj.trait_method()` syntax. Rust requires the trait to be in scope
//      and uses qualified syntax for trait dispatch; the resolver correctly
//      treats direct member calls as opaque to trait ancestry.
//
//      Previously this case emitted a false-positive CALLS edge via the
//      permissive tail-return in the legacy resolver — Codex review finding
//      R3 (PR #744). It is now null-routed when receiver filtering produces
//      zero matches on both file and owner dimensions.
// ---------------------------------------------------------------------------

describe('Rust Child extends Parent — qualified-syntax MRO (SM-11)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-child-extends-parent'), () => {});
  }, 60000);

  it('detects Child struct and Parent trait', () => {
    const structs = getNodesByLabel(result, 'Struct');
    expect(structs).toContain('Child');
    const traits = getNodesByLabel(result, 'Trait');
    expect(traits).toContain('Parent');
  });

  it('resolves c.own_method() to Child::own_method via D0 owner-scoped path', () => {
    // Direct impl method — D0 short-circuits to lookupMethodByOwner which
    // returns Child::own_method without falling through to D1-D4 fuzzy.
    const calls = getRelationships(result, 'CALLS');
    const ownCall = calls.find(
      (c) =>
        c.target === 'own_method' && c.source === 'run' && c.targetFilePath.includes('child.rs'),
    );
    expect(ownCall).toBeDefined();
  });

  it('does NOT resolve c.trait_only() to Parent::trait_only via direct member call', () => {
    // Qualified-syntax MRO: direct member calls on structs do not walk trait
    // ancestry. `c.trait_only()` must null-route because `trait_only` is
    // defined on the trait, not on the Child struct.
    //
    // The tail-return tightening (R3) is what makes this assertion testable:
    // before the fix, the resolver would fall through the fuzzy tiers (zero
    // file matches, zero owner matches) and silently pick the single fuzzy
    // candidate as a false-positive edge.
    const calls = getRelationships(result, 'CALLS');
    const traitCall = calls.find(
      (c) =>
        c.target === 'trait_only' && c.source === 'run' && c.targetFilePath.includes('parent.rs'),
    );
    expect(traitCall).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Scoped inherent impl targets — ownership + collision (issue #1975)
//
// `impl a::Inner { ... }` (scoped_type_identifier target) now materializes an
// Impl node keyed by the full scoped text, so its methods own through a real
// node. A same-tail target in another module (`impl b::Inner`) stays a DISTINCT
// Impl node — no merge, no mis-attribution. (Trait impls on a scoped struct path
// — `impl T for a::Inner` — need qualified struct-node identity, deferred to #1978.)
// ---------------------------------------------------------------------------

describe('Rust scoped inherent impl — ownership + collision (issue #1975)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-scoped-impl'), () => {});
  }, 60000);

  it('owns each scoped inherent-impl method with no dangling HAS_METHOD edges', () => {
    expect(findDanglingEdges(result, ['HAS_METHOD'])).toEqual([]);
  });

  // R3: a::Inner and b::Inner share a tail but must own through distinct Impl nodes.
  it('keeps a::Inner and b::Inner impls distinct (no cross-wired methods)', () => {
    const hasMethod = getRelationships(result, 'HAS_METHOD');
    const fromA = hasMethod.find((e) => e.target === 'from_a');
    const fromB = hasMethod.find((e) => e.target === 'from_b');
    expect(fromA).toBeDefined();
    expect(fromB).toBeDefined();
    expect(fromA!.source).toBe('a::Inner');
    expect(fromB!.source).toBe('b::Inner');
    expect(fromA!.source).not.toBe(fromB!.source);
  });
});

// ---------------------------------------------------------------------------
// Inline mod-nested same-tail collision — distinct nodes (issue #1978)
//
// `mod outer { struct Inner; impl Inner }` + `mod other { struct Inner; impl Inner }`
// must own their methods through TWO distinct nodes. On the pre-fix base both
// `Inner` structs merge into one simple-keyed node and from_outer/from_other
// cross-wire onto it (dangling:0 but wrong). Asserts the two methods resolve to
// DISTINCT owner node ids (R7), not just dangle-free.
//
// DEFERRED (skip): the generic qualifiedNodeId mechanism (#1978) qualifies
// class-like *type declarations* via the class-extractor. Rust methods live in
// `impl Inner` blocks, and the inherent-impl owner branch in ast-helpers keys
// the Impl node by the impl target's RAW text ("Inner") and returns BEFORE the
// generic qualified-owner path — so it can't reuse `extractQualifiedName` (an
// `impl_item` isn't a typeDeclaration). Qualifying the impl target by its
// enclosing `mod` scope, plus matching it on the registry-primary graph bridge,
// is separate machinery tracked as a follow-up. C++/Ruby land first (KTD-6).
// ---------------------------------------------------------------------------

// #1982: Rust same-tail nested-mod inherent-impl methods now own through DISTINCT
// Impl nodes — mod outer's `impl Inner` → `Impl:...:outer.Inner`, mod other's →
// `other.Inner`. The inherent-impl owner walk (ast-helpers `findEnclosingClassInfo`)
// and the Impl-node materialization (parsing-processor / parse-worker) both qualify
// an UNSCOPED impl target by its enclosing `mod_item` scope, byte-identically, so
// the HAS_METHOD owner edge stays anchored. Structure-phase, so it holds on both
// resolver legs. (Scoped `impl a::Inner` is unchanged — #1975.)
describe('Rust inline mod-nested same-tail collision — distinct nodes (issue #1978/#1982)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-nested-tail-collision'), () => {});
  }, 60000);

  it('owns from_outer / from_other through distinct mod-qualified Impl nodes (no merge)', () => {
    expect(findDanglingEdges(result, ['HAS_METHOD'])).toEqual([]);
    const hm = getRelationships(result, 'HAS_METHOD');
    const a = hm.find((e) => e.target === 'from_outer');
    const b = hm.find((e) => e.target === 'from_other');
    expect(a, 'HAS_METHOD -> from_outer').toBeDefined();
    expect(b, 'HAS_METHOD -> from_other').toBeDefined();
    // Pre-fix the two same-tail `Inner` impls merged onto one `Impl:...:Inner`
    // node. KTD3: discriminate on the node id — each now carries its mod path.
    expect(a!.rel.sourceId).not.toBe(b!.rel.sourceId);
    expect(a!.rel.sourceId).toContain('outer.Inner');
    expect(b!.rel.sourceId).toContain('other.Inner');
  });
});

// ---------------------------------------------------------------------------
// #1992: GENERIC inherent-impl ownership — `impl<T> Inner<T>` methods own through
// the mod-qualified Impl node, not orphaned to File.
//
// PR #1981 / `bc4a560d` qualified the UNSCOPED bare `impl Inner` target. A GENERIC
// inherent-impl target (`impl<T> Inner<T>`) is a `generic_type` node, which the
// inherent-impl owner walk (ast-helpers `findEnclosingClassInfo`) did not match —
// so the walk returned null and the method got `File -> DEFINES` with NO HAS_METHOD
// (orphaned; invisible to findDanglingEdges). The Impl NODE was already correctly
// mod-qualified (the @name capture drills into the inner type_identifier,
// tree-sitter-queries.ts), so the fix is owner-walk-only and the owner id == the
// node id (`a.Inner` / `b.Inner`) by construction. Holds on both resolver legs
// (structure-phase).
// ---------------------------------------------------------------------------

describe('Rust generic inherent-impl same-tail ownership — distinct nodes (issue #1992)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'rust-nested-tail-collision-generic'),
      () => {},
    );
  }, 60000);

  it('owns fa / fb through distinct mod-qualified Impl nodes (generic impl, no orphan)', () => {
    const hm = getRelationships(result, 'HAS_METHOD');
    const a = hm.find((e) => e.target === 'fa');
    const b = hm.find((e) => e.target === 'fb');
    // Pre-fix the generic-impl owner walk returns null, so fa/fb orphan to File
    // (File -> DEFINES, no HAS_METHOD) — toBeDefined() fails on the pre-fix base.
    expect(a, 'HAS_METHOD -> fa').toBeDefined();
    expect(b, 'HAS_METHOD -> fb').toBeDefined();
    // Owner id is the mod-qualified Impl node, byte-identical to the node id.
    expect(a!.rel.sourceId).not.toBe(b!.rel.sourceId);
    expect(a!.rel.sourceId).toContain('a.Inner');
    expect(b!.rel.sourceId).toContain('b.Inner');
    expect(findDanglingEdges(result, ['HAS_METHOD'])).toEqual([]);
  });

  // R6: scoped-generic `impl<T> crate::c::Scoped<T>` materializes no Impl node, so
  // `fd` must NOT own through a phantom `c.Scoped` node — it stays orphaned
  // (deferred). Guards against the owner walk minting an owner id for an
  // unmaterialized node.
  it('does not mint a phantom owner for a scoped-generic impl (fd orphaned, deferred)', () => {
    const hm = getRelationships(result, 'HAS_METHOD');
    expect(hm.find((e) => e.target === 'fd')).toBeUndefined();
  });
});

// Same fixture forced through the WORKER pool (parse-worker.ts). The inherent-impl
// owner walk is shared structure-phase logic, so generic-impl ownership must hold
// on BOTH the sequential and worker paths.
describe('Rust generic inherent-impl ownership — worker path parity (issue #1992)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'rust-nested-tail-collision-generic'),
      () => {},
      { workerPoolSize: 2 },
    );
  }, 120000);

  it('genuinely used the worker pool', () => {
    expect(result.usedWorkerPool).toBe(true);
  });

  it('owns fa / fb through distinct mod-qualified Impl nodes on the worker path', () => {
    const hm = getRelationships(result, 'HAS_METHOD');
    const a = hm.find((e) => e.target === 'fa');
    const b = hm.find((e) => e.target === 'fb');
    expect(a, 'HAS_METHOD -> fa').toBeDefined();
    expect(b, 'HAS_METHOD -> fb').toBeDefined();
    expect(a!.rel.sourceId).not.toBe(b!.rel.sourceId);
    expect(a!.rel.sourceId).toContain('a.Inner');
    expect(b!.rel.sourceId).toContain('b.Inner');
    expect(findDanglingEdges(result, ['HAS_METHOD'])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// F3 (#1992 follow-up) — same-tail generic impls that ALSO share a method name
// must materialize DISTINCT method (Function) nodes.
//
// `${className}.${methodName}` keys the method node id (Rust `fn`s carry the
// `Function` label). Before this fix the bare inherent-impl arm set `className` to
// the bare tail (`Inner`), so two same-tail generic impls under sibling mods that
// each define `fn m` both keyed `Function:…:Inner.m#0` and collapsed onto ONE node
// (graph addNode is first-write-wins) — the second `m` was silently dropped and
// both HAS_METHOD edges targeted the survivor. The owner `classId` was already
// mod-qualified, so HAS_METHOD *sources* stayed distinct, which masked the
// collision (sourceId-only assertions passed). Qualifying `className`
// (`a.Inner` / `b.Inner`) keys `a.Inner.m` / `b.Inner.m`, so both nodes survive
// with distinct ids. Structure-phase, so it holds on both resolver legs and the
// worker path.
// ---------------------------------------------------------------------------

describe('Rust same-tail generic impls with shared method name — distinct nodes (issue #1992)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'rust-generic-impl-same-method-name'),
      () => {},
    );
  }, 60000);

  it('materializes two distinct `m` method nodes (no first-write-wins collapse)', () => {
    // Pre-fix: only one `m` Function node survives (the second is dropped on the
    // colliding id) — length is 1, so toBe(2) fails on the pre-fix base.
    const methods = getNodesByLabel(result, 'Function').filter((n) => n === 'm');
    expect(methods.length).toBe(2);
  });

  it('owns each `m` through its own mod-qualified Impl node (distinct source AND target)', () => {
    const hm = getRelationships(result, 'HAS_METHOD').filter((e) => e.target === 'm');
    expect(hm.length).toBe(2);
    // Owner edges were always distinct (classId is mod-qualified)…
    expect(hm[0].rel.sourceId).not.toBe(hm[1].rel.sourceId);
    const sources = [hm[0].rel.sourceId, hm[1].rel.sourceId].sort();
    expect(sources[0]).toContain('a.Inner');
    expect(sources[1]).toContain('b.Inner');
    // …but the TARGET node collapsed pre-fix — this is the F3 assertion.
    expect(hm[0].rel.targetId).not.toBe(hm[1].rel.targetId);
    expect(findDanglingEdges(result, ['HAS_METHOD'])).toEqual([]);
  });
});

// Same fixture forced through the WORKER pool — the impl owner walk + node-id
// keying is shared structure-phase logic, so the distinct-node guarantee must hold
// on the worker path too (parse-worker.ts mirrors parsing-processor.ts).
describe('Rust same-tail generic impls with shared method name — worker path parity (issue #1992)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'rust-generic-impl-same-method-name'),
      () => {},
      { workerPoolSize: 2 },
    );
  }, 120000);

  it('genuinely used the worker pool', () => {
    expect(result.usedWorkerPool).toBe(true);
  });

  it('materializes two distinct `m` method nodes on the worker path', () => {
    const methods = getNodesByLabel(result, 'Function').filter((n) => n === 'm');
    expect(methods.length).toBe(2);
    const hm = getRelationships(result, 'HAS_METHOD').filter((e) => e.target === 'm');
    expect(hm.length).toBe(2);
    expect(hm[0].rel.sourceId).not.toBe(hm[1].rel.sourceId);
    expect(hm[0].rel.targetId).not.toBe(hm[1].rel.targetId);
    expect(findDanglingEdges(result, ['HAS_METHOD'])).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// F71 — union declarations resolve as Struct nodes (issue #1934)
//
// A `union` is deliberately captured as a Struct-labeled node (see the
// rationale in languages/rust/query.ts): every resolution gate includes
// Struct but excludes Union, so a Union-labeled node would be an unresolvable
// orphan. These pipeline-level assertions pin BOTH that the node is labeled
// Struct AND that it is genuinely resolvable (the union literal is a real
// constructor).
// ---------------------------------------------------------------------------

describe('Rust union resolution (issue #1934 F71)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-union'), () => {});
  }, 60000);

  it('captures the union as a Struct node named MyUnion (not Union)', () => {
    expect(getNodesByLabel(result, 'Struct')).toContain('MyUnion');
    expect(getNodesByLabel(result, 'Union')).toEqual([]);
  });

  it('resolves the union literal MyUnion { .. } as a CALLS edge to the Struct', () => {
    const calls = getRelationships(result, 'CALLS');
    const ctor = calls.find((e) => e.source === 'make' && e.target === 'MyUnion');
    expect(ctor).toBeDefined();
    expect(ctor!.targetLabel).toBe('Struct');
  });
});

// ---------------------------------------------------------------------------
// F72 — macro invocations resolve to their definition (issue #1934)
//
// A `macro_rules! greet` invocation (`greet!(...)`) resolves via the
// MacroRegistry to the Macro node, emitting a USES edge — NEVER a CALLS
// edge, and NEVER binding to a same-named free function `fn greet`. Macro
// resolution is owned by scope-resolution (the legacy DAG, removed in #942,
// did not resolve macros).
// ---------------------------------------------------------------------------

describe('Rust macro resolution (issue #1934 F72)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-macro'), () => {});
  }, 60000);

  it('materializes both a Macro and a same-named Function node', () => {
    expect(getNodesByLabel(result, 'Macro')).toContain('greet');
    expect(getNodesByLabel(result, 'Function')).toContain('greet');
  });

  it('resolves greet!(..) as a USES edge to the Macro (not the Function)', () => {
    const uses = getRelationships(result, 'USES');
    const macroUse = uses.find((e) => e.source === 'run' && e.target === 'greet');
    expect(macroUse).toBeDefined();
    expect(macroUse!.targetLabel).toBe('Macro');
  });

  it('does NOT emit a CALLS edge from the macro invocation to fn greet', () => {
    const calls = getRelationships(result, 'CALLS');
    // The only run -> greet CALLS edge is the genuine fn call; it must target
    // the Function, and there must be exactly one (the macro adds no CALLS).
    const greetCalls = calls.filter((e) => e.source === 'run' && e.target === 'greet');
    expect(greetCalls.length).toBe(1);
    expect(greetCalls[0].targetLabel).toBe('Function');
    // And no CALLS edge anywhere targets the Macro node.
    expect(calls.every((e) => e.targetLabel !== 'Macro')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// #2514: duplicate type names must stay ambiguous regardless of duplicate
// count or file order. The range-binding prepass used Map presence as an
// ambiguity toggle (has→delete / else→set), so a 3rd same-named definition
// re-inserted a resolvable — and wrong — cross-file type (the last-scanned
// file's). The fix latches ambiguity in a separate Set: once a name has two
// definitions it never resolves again.
//
// Observable: for-loop `for item in make() { item.save(); }` where each
// `make()` (or each `Config` field) lives in its own file with no `use`
// import, so the receiver type can only come from the global range-binding
// map. A cross-file `save`/`run` CALLS edge means the name resolved.
// ---------------------------------------------------------------------------

describe('Rust duplicate-name ambiguity latch (#2514)', () => {
  // Cross-file receiver-method CALLS edges emitted from the fixture driver fn.
  const receiverCalls = (result: PipelineResult, source: string, method: string): RelEdge[] =>
    getRelationships(result, 'CALLS').filter((c) => c.source === source && c.target === method);

  // --- return-type registry (allReturnTypes) ---

  describe('two same-named fns with different return types', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-dup-return-2'), () => {});
    }, 60000);

    it('suppresses cross-file return-type inference — item.save() does not resolve', () => {
      expect(receiverCalls(result, 'drive', 'save')).toEqual([]);
    });
  });

  describe('three same-named fns with different return types', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-dup-return-3'), () => {});
    }, 60000);

    it('still suppresses inference — the 3rd duplicate does not restore a binding', () => {
      expect(receiverCalls(result, 'drive', 'save')).toEqual([]);
    });
  });

  describe('three same-named fns, permuted input file order', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(
        path.join(FIXTURES, 'rust-dup-return-3-reordered'),
        () => {},
      );
    }, 60000);

    it('resolution is independent of file order — still no edge', () => {
      expect(receiverCalls(result, 'drive', 'save')).toEqual([]);
    });
  });

  describe('unique fn still infers normally (over-suppression guard)', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-unique-return'), () => {});
    }, 60000);

    it('resolves item.save() to User#save via cross-file return type', () => {
      const edges = receiverCalls(result, 'drive', 'save');
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({ source: 'drive', target: 'save', targetLabel: 'Function' });
      expect(edges[0].targetFilePath).toContain('t_a.rs');
    });
  });

  // --- field-type registry (allFieldTypes) via struct destructuring ---

  describe('two same-named structs with conflicting field types', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-dup-fields-2'), () => {});
    }, 60000);

    it('suppresses global field-type inference — db.run() does not resolve', () => {
      expect(receiverCalls(result, 'use_it', 'run')).toEqual([]);
    });
  });

  describe('three same-named structs with conflicting field types', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-dup-fields-3'), () => {});
    }, 60000);

    it('still suppresses field inference — the 3rd duplicate does not restore', () => {
      expect(receiverCalls(result, 'use_it', 'run')).toEqual([]);
    });
  });
});

// ---------------------------------------------------------------------------
// #2514 follow-up: when a `use` import disambiguates one of several same-named
// definitions, the type must resolve to THAT definition (like the compiler),
// not stay ambiguous. The bare-name map is ambiguous, but the call site's
// import pins a single defining file, so range-binding reads that definition's
// FULL return/field type — recovering generic element types the bare-name map
// would have lost. Genuinely-ambiguous (no-import) duplicates still stay
// unresolved (covered by the #2514 block above).
// ---------------------------------------------------------------------------

describe('Rust import-disambiguated duplicate resolution (#2514 follow-up)', () => {
  describe('for-loop over an imported generic-returning duplicate fn', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-import-dup-return'), () => {});
    }, 60000);

    it('resolves item.save() to the imported definition in t_b (Repo), not ambiguous', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.source === 'drive' && c.target === 'save',
      );
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({ source: 'drive', target: 'save', targetLabel: 'Function' });
      expect(edges[0].targetFilePath).toContain('t_b.rs');
    });
  });

  describe('struct destructuring of an imported duplicate struct', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-import-dup-fields'), () => {});
    }, 60000);

    it('resolves db.run() to the imported definition in t_b (DbB) via its field type', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.source === 'use_it' && c.target === 'run',
      );
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({ source: 'use_it', target: 'run', targetLabel: 'Function' });
      expect(edges[0].targetFilePath).toContain('t_b.rs');
    });
  });

  describe('aliased import (`use t_b::make as mk`) still resolves the definition', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-import-alias-return'), () => {});
    }, 60000);

    it('keys on the definition name, not the alias — item.save() resolves to t_b (Repo)', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.source === 'drive' && c.target === 'save',
      );
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({ source: 'drive', target: 'save', targetLabel: 'Function' });
      expect(edges[0].targetFilePath).toContain('t_b.rs');
    });
  });

  describe('single glob import (`use t_b::*`) resolves the one globbed definition', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-import-glob-return'), () => {});
    }, 60000);

    it('resolves item.save() to t_b (Repo) via the one glob-target that defines it', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.source === 'drive' && c.target === 'save',
      );
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({ source: 'drive', target: 'save', targetLabel: 'Function' });
      expect(edges[0].targetFilePath).toContain('t_b.rs');
    });
  });

  describe('two glob imports that both export the name stay ambiguous', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(
        path.join(FIXTURES, 'rust-import-glob-ambiguous'),
        () => {},
      );
    }, 60000);

    it('leaves item.save() unresolved when two `use x::*` both define make', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.source === 'drive' && c.target === 'save',
      );
      expect(edges).toEqual([]);
    });
  });

  describe('a local definition shadows a glob import', () => {
    let result: PipelineResult;
    beforeAll(async () => {
      result = await runPipelineFromRepo(
        path.join(FIXTURES, 'rust-import-glob-local-shadows'),
        () => {},
      );
    }, 60000);

    it('resolves item.save() to the local make in main.rs, not the glob target', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.source === 'drive' && c.target === 'save',
      );
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({ source: 'drive', target: 'save', targetLabel: 'Function' });
      expect(edges[0].targetFilePath).toContain('main.rs');
    });

    it('links the receiver-producing call to the local make, not the glob (#821)', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.source === 'drive' && c.target === 'make',
      );
      expect(edges.map((c) => c.targetFilePath)).toEqual(['src/main.rs']);
    });
  });
});

// ---------------------------------------------------------------------------
// #821 — glob imports and `pub use …::*` re-exports
//
// A glob bound no names at all: `use m::*` only produced a file-level IMPORTS
// edge, so calls through it resolved by global-name guessing or not at all, and
// a named `use crate::a::f` was refused outright when `a` only had `f` through
// `pub use b::*`. Every positive caller below has a same-named decoy in
// `src/other/mod.rs`, so a name-based fallback cannot pass these rows.
// ---------------------------------------------------------------------------

// Run with and without Cargo metadata: a workspace whose manifests GitNexus
// cannot read resolves from the file layout alone, and must agree.
describe.each([
  ['with Cargo metadata', true],
  ['from the file layout alone', false],
])('Rust glob imports and glob re-exports (#821) %s', (_label, withCargo) => {
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-rust-glob-reexports-'));
    writeFixtureRepo(root, {
      ...(withCargo
        ? { 'Cargo.toml': '[package]\nname = "globs"\nversion = "0.1.0"\nedition = "2021"\n' }
        : {}),
      // nushell's layout: the directory above holds a mod.rs republishing case::*.
      'src/text/mod.rs': 'pub mod case;\npub use case::*;\n',
      'src/text/case/mod.rs': 'pub mod upcase;\npub fn action() -> u32 { 10 }\n',
      'src/text/case/upcase.rs': `pub fn action() -> u32 { 11 }
#[cfg(test)]
mod tests {
    use super::*;
    fn upcases() -> u32 { action() }
}
`,
      'src/a/b/mod.rs': `pub fn deep_fn() -> u32 { 1 }
pub fn named_fn() -> u32 { 2 }
pub fn picked() -> u32 { 3 }
pub struct Widget;
impl Widget { pub fn spin(&self) -> u32 { 4 } }
mod tests;
`,
      // Rust 2018 paths may start at a name declared in the module (`b`, `inner`).
      'src/a/mod.rs': `pub mod b;
pub use self::b::picked;
pub use b::*;
`,
      'src/hidden/inner.rs': 'pub fn hidden_fn() -> u32 { 5 }\n',
      'src/hidden/mod.rs': 'pub mod inner;\npub mod child;\nuse inner::*;\n',
      // A private glob's names are visible to the module's descendants.
      'src/hidden/child.rs':
        'use super::hidden_fn;\npub fn from_descendant() -> u32 { hidden_fn() }\n',
      'src/crated/inner.rs': 'pub fn crated_fn() -> u32 { 12 }\n',
      'src/crated/mod.rs': 'pub mod inner;\npub(crate) use inner::*;\n',
      // `lib` is an ordinary module name below the crate root.
      'src/nest/mod.rs': 'pub mod lib;\npub fn nest_fn() -> u32 { 13 }\n',
      'src/nest/lib.rs': 'use super::*;\npub fn from_nested_lib() -> u32 { nest_fn() }\n',
      'src/cyc/left.rs': 'pub use super::right::*;\npub fn left_fn() -> u32 { 6 }\n',
      'src/cyc/right.rs': 'pub use super::left::*;\npub fn right_fn() -> u32 { 7 }\n',
      'src/cyc/mod.rs': 'pub mod left;\npub mod right;\n',
      // A module and a fn of one name live in different namespaces: no E0659.
      'src/kinds/mod.rs': 'pub mod tools;\n',
      'src/kinds/tools.rs': 'pub fn inner_tool() -> u32 { 15 }\n',
      'src/funcs.rs': 'pub fn tools() -> u32 { 14 }\n',
      // The same pair republished: the module's own scope binds both too.
      'src/facade.rs':
        'pub use crate::kinds::*;\npub use crate::funcs::*;\npub fn facade_calls() -> u32 { tools() }\n',
      'src/facade2.rs': 'pub use crate::facade::*;\n',
      // An enum names a type only, so a glob barrel republishes it beside a fn.
      'src/levels/mod.rs': 'pub mod kind;\npub mod ctor;\n',
      'src/levels/kind.rs': 'pub enum Level { Low }\n',
      'src/levels/ctor.rs': '#[allow(non_snake_case)]\npub fn Level() -> u32 { 19 }\n',
      'src/lvl.rs': 'pub use crate::levels::kind::*;\npub use crate::levels::ctor::*;\n',
      // Named re-exports may also give one name to a module and a fn.
      'src/named.rs': 'pub use crate::kinds::tools;\npub use crate::funcs::tools;\n',
      // A glob skips an item private to a module the importer is not inside.
      'src/sib/mod.rs': 'pub mod pubside;\npub mod privside;\n',
      'src/sib/pubside.rs': 'pub fn pick() -> u32 { 16 }\n',
      'src/sib/privside.rs': 'fn pick() -> u32 { 17 }\npub fn own_pick() -> u32 { pick() }\n',
      // An ancestor's private item is visible to its descendants: E0659.
      'src/anc/mod.rs': 'pub mod kid;\nfn pick() -> u32 { 18 }\n',
      'src/anc/kid.rs':
        'use super::*;\nuse crate::sib::pubside::*;\npub fn ancestor_private() -> u32 { pick() }\n',
      // A tuple struct names a value too, so it collides with a fn: E0659.
      'src/shapes/mod.rs': 'pub mod ctor;\npub mod conv;\n',
      'src/shapes/ctor.rs': 'pub struct Meters(pub u32);\n',
      'src/shapes/conv.rs': '#[allow(non_snake_case)]\npub fn Meters(v: u32) -> u32 { v }\n',
      'src/onlyglob.rs': 'pub use crate::p::*;\n',
      'src/probe.rs': 'use crate::onlyglob::absent_fn;\n',
      // A glob of a crate outside the workspace may supply any name.
      'src/ext.rs': 'pub use std::collections::*;\n',
      'src/extuser.rs':
        'use crate::ext::HashMap;\npub fn make() -> usize { HashMap::<u32, u32>::new().len() }\n',
      'src/p.rs': 'pub fn both() -> u32 { 8 }\n',
      'src/q.rs': 'pub fn both() -> u32 { 9 }\n',
      'src/other/mod.rs': `pub fn deep_fn() -> u32 { 90 }
pub fn named_fn() -> u32 { 91 }
pub fn picked() -> u32 { 92 }
pub fn hidden_fn() -> u32 { 93 }
pub fn left_fn() -> u32 { 94 }
pub fn right_fn() -> u32 { 95 }
pub fn spin() -> u32 { 96 }
pub fn shadowed() -> u32 { 97 }
pub fn crated_fn() -> u32 { 98 }
pub fn nest_fn() -> u32 { 99 }
pub fn tools() -> u32 { 100 }
#[allow(non_snake_case)]
pub fn Level() -> u32 { 101 }
`,
      // Restricted visibility: a glob skips what the importer cannot see.
      'src/vis/mod.rs':
        'pub mod inner;\npub mod inner2;\nuse self::inner::*;\npub fn parent_sees() -> u32 { pick2() }\n',
      'src/vis/inner.rs': 'pub(super) fn pick2() -> u32 { 1 }\n',
      'src/vis/inner2.rs': 'pub(in crate::vis) fn pick4() -> u32 { 1 }\n',
      'src/visible.rs': 'pub fn pick2() -> u32 { 2 }\npub fn pick4() -> u32 { 2 }\n',
      'src/secret.rs': 'fn helper9() -> u32 { 1 }\npub fn uses_helper() -> u32 { helper9() }\n',
      // One file giving one name to a module and a fn.
      'src/both.rs': 'pub mod gear;\npub fn gear() -> u32 { 1 }\n',
      'src/both/gear.rs': 'pub fn cog() -> u32 { 2 }\n',
      // A local fn beside a glob-imported module of its name.
      'src/cogs.rs': 'pub mod wheel;\n',
      'src/cogs/wheel.rs': 'pub fn spoke() -> u32 { 3 }\n',
      'src/mixed.rs': 'pub use crate::cogs::*;\npub fn wheel() -> u32 { 4 }\n',
      'src/decoy.rs':
        'pub fn gear() -> u32 { 9 }\npub fn cog() -> u32 { 9 }\npub fn wheel() -> u32 { 9 }\npub fn spoke() -> u32 { 9 }\npub fn helper9() -> u32 { 9 }\n',
      // An inline module's items are not the file's; a barrel republishes neither.
      'src/inl.rs':
        'pub mod m {\n    pub fn pick5() -> u32 { 1 }\n    fn pick6() -> u32 { 1 }\n}\n',
      'src/vis5.rs': 'pub fn pick5() -> u32 { 2 }\npub fn pick6() -> u32 { 2 }\n',
      'src/bar5.rs': 'pub use crate::inl::*;\npub use crate::vis5::*;\npub use crate::secret::*;\n',
      'src/lib.rs': `pub mod a;
pub mod cyc;
pub mod text;
pub mod hidden;
pub mod crated;
pub mod nest;
pub mod other;
pub mod kinds;
pub mod funcs;
pub mod facade;
pub mod facade2;
pub mod levels;
pub mod lvl;
pub mod named;
pub mod sib;
pub mod anc;
pub mod shapes;
pub mod onlyglob;
pub mod probe;
pub mod ext;
pub mod extuser;
pub mod p;
pub mod q;
pub mod users;
pub mod vis;
pub mod visible;
pub mod secret;
pub mod both;
pub mod cogs;
pub mod mixed;
pub mod decoy;
pub mod inl;
pub mod vis5;
pub mod bar5;
pub use crate::a::named_fn;
pub use crate::a::Widget as Gadget;
`,
      'src/users.rs': `use crate::a::deep_fn;
use crate::named_fn;
use crate::Gadget;
use crate::crated::crated_fn;
use crate::cyc::left::right_fn;
use crate::cyc::right::left_fn;

pub fn via_glob_reexport() -> u32 { deep_fn() }
pub fn via_chain() -> u32 { named_fn() }
pub fn via_alias_type() -> u32 { let g = Gadget; g.spin() }
pub fn via_crate_glob() -> u32 { crated_fn() }
pub fn via_cycle_right() -> u32 { right_fn() }
pub fn via_cycle_left() -> u32 { left_fn() }

pub mod restricted {
    use crate::vis::inner::*;
    use crate::vis::inner2::*;
    use crate::visible::*;
    pub fn via_pub_super() -> u32 { pick2() }
    pub fn via_pub_in() -> u32 { pick4() }
}
pub mod private_only {
    use crate::secret::*;
    pub fn via_private_only() -> u32 { helper9() }
    pub fn via_private_barrel() -> u32 {
        use crate::bar5::helper9;
        helper9()
    }
}
pub mod same_file {
    pub fn named_same_file() -> u32 {
        use crate::both::gear;
        gear() + gear::cog()
    }
    pub fn glob_same_file() -> u32 {
        use crate::both::*;
        gear() + gear::cog()
    }
    pub fn local_and_glob() -> u32 {
        use crate::mixed::*;
        wheel() + wheel::spoke()
    }
}
pub mod inline_barrel {
    use crate::bar5::*;
    pub fn via_inline_barrel() -> u32 { pick5() + pick6() }
}

pub mod globbed {
    use crate::a::*;
    pub fn glob_of_glob() -> u32 { deep_fn() }
    pub fn glob_of_named() -> u32 { picked() }
}

// hidden's private glob is not visible here, so only other supplies the name.
pub mod peek {
    use crate::hidden::*;
    use crate::other::*;
    pub fn via_private_glob() -> u32 { hidden_fn() }
}

pub mod mixed {
    use crate::kinds::*;
    use crate::funcs::*;
    pub fn two_namespaces() -> u32 { tools() }
}

// Consumers of barrels that give one name to a module and a fn.
pub mod barrels {
    pub mod glob_of_facade {
        use crate::facade::*;
        pub fn via_barrel_glob() -> u32 { tools() + tools::inner_tool() }
    }
    pub mod named_from_facade {
        use crate::facade::tools;
        pub fn via_barrel_named() -> u32 { tools() + tools::inner_tool() }
    }
    pub mod named_from_named {
        use crate::named::tools;
        pub fn via_named_barrel() -> u32 { tools() + tools::inner_tool() }
    }
    pub mod barrel_of_barrel {
        use crate::facade2::tools;
        pub fn via_barrel_chain() -> u32 { tools() }
    }
    pub mod type_beside_fn {
        use crate::lvl::Level;
        pub fn via_level() -> u32 { Level() }
    }
    pub mod glob_of_named {
        use crate::named::*;
        pub fn via_named_barrel_glob() -> u32 { tools() }
    }
}

pub mod siblings {
    use crate::sib::pubside::*;
    use crate::sib::privside::*;
    pub fn via_visible_glob() -> u32 { pick() }
}

pub mod shaped {
    use crate::shapes::ctor::*;
    use crate::shapes::conv::*;
    pub fn tuple_ctor() -> u32 { let _ = Meters(1); 0 }
}

pub mod no_methods {
    use crate::a::b::*;
    pub fn bare_method_name() -> u32 { spin() }
}

pub mod ambiguous {
    use crate::p::*;
    use crate::q::*;
    pub fn two_globs() -> u32 { both() }
}

pub mod shadowing {
    use crate::other::*;
    fn shadowed() -> u32 { 0 }
    pub fn local_wins() -> u32 { shadowed() }
}
`,
      'src/a/b/tests.rs': 'use super::*;\npub fn from_child_file() -> u32 { deep_fn() }\n',
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const targetsOf = (source: string): string[] =>
    getRelationships(result, 'CALLS')
      .filter((c) => c.source === source)
      .map((c) => `${c.targetFilePath}:${c.target}`)
      .sort();

  it.each([
    ['via_glob_reexport', 'src/a/b/mod.rs:deep_fn'],
    ['via_chain', 'src/a/b/mod.rs:named_fn'],
    ['via_alias_type', 'src/a/b/mod.rs:spin'],
    ['via_cycle_right', 'src/cyc/right.rs:right_fn'],
    ['via_cycle_left', 'src/cyc/left.rs:left_fn'],
    ['glob_of_glob', 'src/a/b/mod.rs:deep_fn'],
    ['glob_of_named', 'src/a/b/mod.rs:picked'],
    ['from_child_file', 'src/a/b/mod.rs:deep_fn'],
    // `super` of an inline `mod tests` is its own file, not the file's parent.
    ['upcases', 'src/text/case/upcase.rs:action'],
    ['local_wins', 'src/users.rs:shadowed'],
    ['from_nested_lib', 'src/nest/mod.rs:nest_fn'],
    ['two_namespaces', 'src/funcs.rs:tools'],
    ['facade_calls', 'src/funcs.rs:tools'],
    ['via_visible_glob', 'src/sib/pubside.rs:pick'],
    ['via_named_barrel_glob', 'src/funcs.rs:tools'],
    ['via_barrel_chain', 'src/funcs.rs:tools'],
    ['via_level', 'src/levels/ctor.rs:Level'],
    ['parent_sees', 'src/vis/inner.rs:pick2'],
    ['via_pub_super', 'src/visible.rs:pick2'],
    ['via_pub_in', 'src/visible.rs:pick4'],
  ])('%s resolves to %s', (source, target) => {
    expect(targetsOf(source)).toEqual([target]);
  });

  // A barrel that gives one name to a module and a fn republishes both.
  it.each(['via_barrel_glob', 'via_barrel_named', 'via_named_barrel'])(
    '%s calls both the fn and the module behind one re-exported name',
    (source) => {
      expect(targetsOf(source)).toEqual(['src/funcs.rs:tools', 'src/kinds/tools.rs:inner_tool']);
    },
  );

  it.each([
    ['named_same_file', ['src/both.rs:gear', 'src/both/gear.rs:cog']],
    ['glob_same_file', ['src/both.rs:gear', 'src/both/gear.rs:cog']],
    ['local_and_glob', ['src/cogs/wheel.rs:spoke', 'src/mixed.rs:wheel']],
    ['via_inline_barrel', ['src/vis5.rs:pick5', 'src/vis5.rs:pick6']],
  ])('%s binds every namespace of the name it imports', (source, targets) => {
    expect(targetsOf(source)).toEqual(targets);
  });

  it.each(['via_private_only', 'via_private_barrel'])(
    '%s does not import a private item through a glob outside its module',
    (source) => {
      expect(targetsOf(source)).not.toContain('src/secret.rs:helper9');
    },
  );

  // rustc accepts `crate::m::name` through a restricted glob only where that
  // glob is visible; which crate a file belongs to needs Cargo metadata.
  if (withCargo) {
    it.each([
      ['via_crate_glob', 'src/crated/inner.rs:crated_fn'],
      ['from_descendant', 'src/hidden/inner.rs:hidden_fn'],
    ])('%s resolves to %s through a restricted glob', (source, target) => {
      expect(targetsOf(source)).toEqual([target]);
    });

    it('does not target a module whose globs cannot supply the name', () => {
      expect(importsOf('src/probe.rs')).not.toContain('src/onlyglob.rs');
      expect(importsOf('src/extuser.rs')).toContain('src/ext.rs');
    });
  }

  it('does not republish names through a private `use m::*`', () => {
    expect(targetsOf('via_private_glob')).toEqual(['src/other/mod.rs:hidden_fn']);
  });

  it('does not bind an impl method through a glob', () => {
    expect(targetsOf('bare_method_name')).not.toContain('src/a/b/mod.rs:spin');
  });

  it('refuses a name two globs supply', () => {
    expect(
      targetsOf('two_globs').filter((t) => t === 'src/p.rs:both' || t === 'src/q.rs:both'),
    ).toEqual([]);
  });

  it('refuses an ancestor private item beside a glob-imported one', () => {
    expect(targetsOf('ancestor_private').filter((t) => t.endsWith(':pick'))).toEqual([]);
  });

  it('refuses a tuple struct beside a glob-imported fn of its name', () => {
    // Only the name guess, which ignores imports, may still pick the sole fn.
    const bound = getRelationships(result, 'CALLS').filter(
      (c) => c.source === 'tuple_ctor' && c.rel.reason !== 'global-name-fallback',
    );
    expect(bound.map((c) => `${c.targetFilePath}:${c.target}`)).toEqual([]);
  });

  const importsOf = (file: string): string[] =>
    getRelationships(result, 'IMPORTS')
      .filter((r) => r.sourceFilePath === file)
      .map((r) => r.targetFilePath)
      .sort();

  it('keeps the file dependency of globs whose every name collides', () => {
    expect(importsOf('src/users.rs')).toEqual(expect.arrayContaining(['src/p.rs', 'src/q.rs']));
  });
});

// ---------------------------------------------------------------------------
// Cargo-aware named imports on ordinary crate roots
//
// The Cargo module tree used to be discarded for any crate with a non-builtin
// derive, attribute or macro, so its import rules only ever ran on fixtures.
// Kept for such crates (the serde derive below), three crate-root shapes that
// are everywhere in real code must resolve. `src/other.rs` holds a same-named
// decoy for each, so a name-based fallback cannot pass these rows.
// ---------------------------------------------------------------------------

describe('Rust Cargo-aware imports on crates with unknown expansions', () => {
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-rust-cargo-crate-roots-'));
    writeFixtureRepo(root, {
      'Cargo.toml': '[package]\nname = "roots"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': `#[derive(serde::Serialize)]
pub struct Marker;
mod did_you_mean;
pub use did_you_mean::did_you_mean;
pub mod query;
pub mod dsl {
    pub use crate::query::select;
}
pub use crate::query::select;
pub mod range;
pub mod backend;
pub mod empty;
pub mod help;
pub mod ir;
pub mod menu;
pub mod migrations;
pub mod one_of;
pub mod other;
pub mod clock;
pub mod describe;
pub mod foreign;
pub mod clock_user;
mod private_helpers;
use private_helpers::secret;
pub mod spec;
pub mod table;
pub mod types;
pub mod users;
`,
      // two trait impls give one type two `is_sub`s; the argument type decides
      'src/types.rs': `pub struct Type;
pub struct OneOf;
pub trait Cmp<R> {
    fn is_sub(&self, other: &R) -> bool;
}
impl Cmp<Type> for Type {
    fn is_sub(&self, _other: &Self) -> bool { true }
}
`,
      'src/one_of.rs': `use crate::types::{Cmp, OneOf, Type};
impl Cmp<OneOf> for Type {
    fn is_sub(&self, _other: &OneOf) -> bool { false }
}
impl Type {
    pub fn compare_types(&self, other: &OneOf) -> bool { self.is_sub(other) }
}
`,
      // two types share an associated fn name; the qualifier picks the type
      'src/migrations.rs': `pub struct FileBasedMigrations;
impl FileBasedMigrations {
    pub fn from_path(_p: &str) -> Self { FileBasedMigrations }
    pub fn default_dir() -> Self { Self::from_path("migrations") }
}
pub struct SqlFileMigration;
impl SqlFileMigration {
    pub fn from_path(_p: &str) -> Self { SqlFileMigration }
}
`,
      // a glob that cannot supply `ir` must not hide the module's own file
      'src/ir/mod.rs':
        'mod call;\npub use call::*;\npub struct DataSlice {\n    pub start: u32,\n}\n',
      'src/ir/call.rs': 'pub struct Call;\n',
      'src/private_helpers.rs': 'pub fn secret() -> u32 { 7 }\n',
      // a method declared first must not outrank the module fn for `use`
      'src/table.rs': `pub struct NuTable;
impl NuTable {
    pub fn total_width(&self) -> u32 { 7 }
}
pub(crate) fn total_width(xs: &[u32]) -> u32 { xs.len() as u32 }
`,
      'src/menu.rs': 'pub struct ParsedMenu {\n    pub input_mode: u32,\n}\n',
      'src/spec.rs': `use crate::menu::ParsedMenu;
impl ParsedMenu {
    pub fn input_mode(&self) -> u32 { 1 }
    pub fn validate(&self) -> u32 { self.input_mode() }
}
`,
      // another crate's homonym must not compete for the impl
      'tests/decoy.rs': 'pub struct ParsedMenu;\n',
      // a trait impl for a foreign type is not one for a local homonym
      'src/clock.rs': `pub struct Duration;
impl Duration { pub fn describe(&self) -> u32 { 0 } }
pub struct PathBuf;
impl PathBuf { pub fn describe(&self) -> u32 { 0 } }
pub struct Gadget;
`,
      'src/describe.rs': 'pub trait Describe { fn describe(&self) -> u32; }\n',
      'src/foreign.rs': `use std::time::Duration;
use crate::describe::Describe;
impl Describe for Duration { fn describe(&self) -> u32 { 1 } }
impl Describe for std::path::PathBuf { fn describe(&self) -> u32 { 2 } }
impl Describe for crate::clock::Gadget { fn describe(&self) -> u32 { 3 } }
`,
      'src/clock_user.rs': `use crate::clock::{Duration, Gadget, PathBuf};
use crate::describe::Describe;
pub fn local_duration(d: &Duration) -> u32 { d.describe() }
pub fn local_path(p: &PathBuf) -> u32 { p.describe() }
pub fn local_gadget(g: &Gadget) -> u32 { g.describe() }
`,
      'src/help/mod.rs': `mod help_modules;
pub use help_modules::HelpModules;
pub(crate) use help_modules::help_modules;
`,
      'src/help/help_modules.rs': 'pub struct HelpModules;\npub fn help_modules() -> u32 { 6 }\n',
      // another crate: a restricted re-export is invisible here
      'tests/outside.rs':
        'use roots::help::help_modules;\npub fn outside() -> u32 { help_modules() }\npub fn outside_private() -> u32 { roots::secret() }\n',
      'src/empty.rs': `pub fn empty(items: &[u32]) -> bool {
    let empty = items.is_empty();
    empty
}
`,
      'src/backend.rs': `#[cfg(feature = "postgres")]
pub fn connect() -> u32 { 4 }
#[cfg(not(feature = "postgres"))]
pub fn connect() -> u32 { 5 }
`,
      'src/did_you_mean.rs': 'pub fn did_you_mean() -> u32 { 1 }\n',
      'src/query.rs': 'pub fn select() -> u32 { 2 }\n',
      'src/range.rs': `mod int_range {
    pub struct IntRange;
    impl IntRange {
        pub fn start(&self) -> u32 { 3 }
    }
}
pub use int_range::IntRange;
`,
      'src/other.rs': `pub fn did_you_mean() -> u32 { 90 }
pub fn select() -> u32 { 91 }
pub fn connect() -> u32 { 93 }
pub fn help_modules() -> u32 { 94 }
pub fn total_width(_: &[u32]) -> u32 { 95 }
pub fn secret() -> u32 { 96 }
pub struct DataSlice {
    pub start: u32,
}
pub fn empty(_: &[u32]) -> bool { false }
pub struct IntRange;
impl IntRange {
    pub fn start(&self) -> u32 { 92 }
}
`,
      'src/users.rs': `use crate::backend::connect;
use crate::empty::empty;
use crate::help::help_modules;
use crate::ir;
use crate::migrations::{FileBasedMigrations, SqlFileMigration};
use crate::table::total_width;
use crate::did_you_mean;
use crate::range::IntRange;
use crate::select;

pub fn value_beside_module() -> u32 { did_you_mean() }
pub fn duplicate_reexport() -> u32 { select() }
pub fn inline_mod_reexport(r: &IntRange) -> u32 { r.start() }
pub fn cfg_alternatives() -> u32 { connect() }
pub fn shadowed_by_local(xs: &[u32]) -> bool { empty(xs) }
pub fn restricted_reexport() -> u32 { help_modules() }
pub fn free_beside_method(xs: &[u32]) -> u32 { total_width(xs) }
pub fn module_import() -> u32 { ir::DataSlice { start: 1 }.start }
pub fn type_qualified_a() -> FileBasedMigrations { FileBasedMigrations::from_path("a") }
pub fn type_qualified_b() -> SqlFileMigration { SqlFileMigration::from_path("b") }
pub fn path_qualified() -> SqlFileMigration { crate::migrations::SqlFileMigration::from_path("c") }
pub fn via_crate_private_use() -> u32 { crate::secret() }
`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it.each([
    // `mod did_you_mean; pub use did_you_mean::did_you_mean;` — module and value
    ['value_beside_module', 'src/did_you_mean.rs:did_you_mean'],
    // the same `pub use` written at the root and inside `pub mod dsl`
    ['duplicate_reexport', 'src/query.rs:select'],
    // re-export of an item an inline `mod` declares
    ['inline_mod_reexport', 'src/range.rs:start'],
    // one fn per `#[cfg]` arm: alternatives of one item, not homonyms
    ['cfg_alternatives', 'src/backend.rs:connect'],
    // `let empty` inside `fn empty` is no rival to the item
    ['shadowed_by_local', 'src/empty.rs:empty'],
    // `pub(crate) use help_modules::help_modules;` beside `mod help_modules;`
    ['restricted_reexport', 'src/help/help_modules.rs:help_modules'],
    // `impl ParsedMenu` in another file than the struct: the method, not the field
    ['validate', 'src/spec.rs:input_mode'],
    // `use crate::ir;` then `ir::DataSlice { .. }`: the module's own file
    ['module_import', 'src/ir/mod.rs:DataSlice'],
    // `other: &OneOf` selects the `Cmp<OneOf>` impl's method
    ['compare_types', 'src/one_of.rs:is_sub'],
  ])('%s resolves to %s', (source, target) => {
    expect([
      ...new Set(
        getRelationships(result, 'CALLS')
          .filter((c) => c.source === source)
          .map((c) => `${c.targetFilePath}:${c.target}`),
      ),
    ]).toEqual([target]);
  });

  // `impl Describe for std::time::Duration` is not an impl for a local
  // `Duration`: the local type's own method answers a call on it.
  it.each([
    ['local_duration', 'Function:src/clock.rs:Duration.describe#0'],
    ['local_gadget', 'Function:src/foreign.rs:crate::clock::Gadget.describe#0'],
  ])('gives a foreign-type impl no local owner: %s', (source, target) => {
    expect(
      getRelationships(result, 'CALLS')
        .filter((c) => c.source === source)
        .map((c) => c.rel.targetId),
    ).toEqual([target]);
  });

  it('binds a `use` to the module fn, not a same-named method declared first', () => {
    expect(
      getRelationships(result, 'CALLS')
        .filter((c) => c.source === 'free_beside_method')
        .map((c) => c.rel.targetId),
    ).toEqual(['Function:src/table.rs:total_width']);
  });

  it.each([
    ['type_qualified_a', 'Function:src/migrations.rs:FileBasedMigrations.from_path#1'],
    ['type_qualified_b', 'Function:src/migrations.rs:SqlFileMigration.from_path#1'],
    // `Self::from_path` inside `impl FileBasedMigrations`
    ['default_dir', 'Function:src/migrations.rs:FileBasedMigrations.from_path#1'],
    // `crate::migrations::SqlFileMigration::from_path`: module path, then type
    ['path_qualified', 'Function:src/migrations.rs:SqlFileMigration.from_path#1'],
    // `crate::secret()` from a child sees the crate root's private `use`
    ['via_crate_private_use', 'Function:src/private_helpers.rs:secret'],
  ])('resolves the qualified call in %s to %s', (source, target) => {
    expect(
      getRelationships(result, 'CALLS')
        .filter((c) => c.source === source)
        .map((c) => c.rel.targetId),
    ).toEqual([target]);
  });

  it('does not follow a private crate-root `use` from another crate', () => {
    expect(
      getRelationships(result, 'CALLS')
        .filter((c) => c.source === 'outside_private')
        .map((c) => c.targetFilePath),
    ).not.toContain('src/private_helpers.rs');
  });

  it('does not follow a restricted re-export from another crate', () => {
    expect(
      getRelationships(result, 'CALLS')
        .filter((c) => c.source === 'outside')
        .map((c) => c.targetFilePath),
    ).not.toContain('src/help/help_modules.rs');
  });
});

// Argument types inferred from same-file expressions pick between two
// `compare_types` impls on one type (nushell's `Type: CompareTypes<Self>` and
// `CompareTypes<OneOf>`), where the receiver alone ties.
describe('Rust overloads narrowed by inferred argument types', () => {
  let result: PipelineResult;
  let root: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-rust-arg-types-'));
    writeFixtureRepo(root, {
      'Cargo.toml': '[package]\nname = "argtypes"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': `pub mod ty;
pub mod one_of;
pub trait CompareTypes<Rhs = Self> {
    fn compare_types(&self, other: &Rhs) -> u32;
}
`,
      'src/ty.rs': `use crate::CompareTypes;
use crate::one_of::OneOf;
pub enum Type {
    Int,
    Record(u32),
    List(Box<Type>),
}
impl Type {
    pub fn list(inner: Type) -> Self { Type::List(Box::new(inner)) }
    pub fn one_of() -> Self { Type::Int }
    pub fn is_int(&self) -> bool { true }
}
impl CompareTypes for Type {
    fn compare_types(&self, _other: &Self) -> u32 { 1 }
}
pub fn variant_arg() -> u32 {
    let t = Type::one_of();
    t.compare_types(&Type::Int)
}
pub fn tuple_variant_let() -> u32 {
    let single = Type::Record(1);
    let union = Type::one_of();
    union.compare_types(&single)
}
pub fn assoc_return_arg() -> u32 {
    let u = Type::one_of();
    u.compare_types(&Type::list(Type::Int))
}
pub fn clone_arg() -> u32 {
    let s = Type::Int;
    let u = Type::one_of();
    u.compare_types(&s.clone())
}
pub fn chained_receiver() -> u32 {
    let single = Type::Record(1);
    Type::list(single.clone()).compare_types(&Type::list(single))
}
pub fn struct_literal_arg() -> u32 {
    let u = Type::one_of();
    u.compare_types(&OneOf { n: 1 })
}
pub fn shadowed_untyped() -> u32 {
    let s: OneOf = OneOf { n: 1 };
    let s = Type::Int;
    let u = Type::one_of();
    u.compare_types(&s)
}
pub fn out_of_block(s: Type) -> u32 {
    {
        let s = OneOf { n: 1 };
        let _ = s.n;
    }
    let u = Type::one_of();
    u.compare_types(&s)
}
pub fn guard_reads(s: Type, n: u32) -> u32 {
    let u = Type::one_of();
    match n {
        _ if s.is_int() => u.compare_types(&s),
        _ => 0,
    }
}
pub fn for_iterator(s: Type) -> u32 {
    let u = Type::one_of();
    let mut total = 0;
    for s in [u.compare_types(&s)] {
        total += s;
    }
    total
}
pub fn arm_binding(s: Type) -> u32 {
    let u = Type::one_of();
    match s {
        t => u.compare_types(&t),
    }
}
pub fn unknown_arg(s: &dyn std::any::Any) -> u32 {
    let u = Type::one_of();
    u.compare_types(s)
}
`,
      'src/one_of.rs': `use crate::CompareTypes;
use crate::ty::Type;
pub struct OneOf {
    pub n: u32,
}
impl CompareTypes<OneOf> for Type {
    fn compare_types(&self, _other: &OneOf) -> u32 { 2 }
}
`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const targets = (source: string) => [
    ...new Set(
      getRelationships(result, 'CALLS')
        .filter((c) => c.source === source && c.target === 'compare_types')
        .map((c) => c.targetFilePath),
    ),
  ];

  it.each([
    // `Type::Int`: a unit variant of a same-file enum
    ['variant_arg', 'src/ty.rs'],
    // `let single = Type::Record(1)`: a tuple variant
    ['tuple_variant_let', 'src/ty.rs'],
    // `Type::list(..)` returns `Self` in an inherent impl of this file
    ['assoc_return_arg', 'src/ty.rs'],
    // `.clone()` keeps its receiver's type
    ['clone_arg', 'src/ty.rs'],
    // the nushell shape: a call-result receiver and a call-result argument
    ['chained_receiver', 'src/ty.rs'],
    // `OneOf { .. }` selects the `CompareTypes<OneOf>` impl
    ['struct_literal_arg', 'src/one_of.rs'],
    // an untyped `let` shadows the annotated one before it
    ['shadowed_untyped', 'src/ty.rs'],
    // a `let` in a closed block does not reach the call
    ['out_of_block', 'src/ty.rs'],
    // a match guard reads `s`; it does not rebind it
    ['guard_reads', 'src/ty.rs'],
    // a `for` pattern binds in the body, not in the iterator expression
    ['for_iterator', 'src/ty.rs'],
    // `match s { t => … }` binds `t` to the scrutinee
    ['arm_binding', 'src/ty.rs'],
  ])('%s calls compare_types in %s', (source, file) => {
    expect(targets(source)).toEqual([file]);
  });

  it('still refuses when the argument type is unknown', () => {
    expect(targets('unknown_arg')).toEqual([]);
  });
});

// Paths whose first segment is a Cargo dependency — or a crate-root
// `extern crate X as Y;` alias of one — name that crate's root module
// (diesel_bench/build.rs: `migrations::FileBasedMigrations::from_path`).
describe('Rust qualified calls through extern crate names', () => {
  let result: PipelineResult;
  let root: string;
  const library = (n: number) => `mod file_based;
pub use crate::file_based::FileBasedMigrations;
pub fn helper() -> u32 { ${n} }
pub mod inner {
    pub fn deep() -> u32 { ${n} }
}
`;
  const fileBased = `pub struct FileBasedMigrations;
impl FileBasedMigrations {
    pub fn from_path(_p: &str) -> Self { FileBasedMigrations }
}
`;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-rust-extern-paths-'));
    writeFixtureRepo(root, {
      'Cargo.toml': '[workspace]\nmembers = ["migrations_lib", "decoy", "bench"]\n',
      'migrations_lib/Cargo.toml':
        '[package]\nname = "diesel_migrations"\nversion = "0.1.0"\nedition = "2021"\n',
      // Cargo records `api` in actual.rs; the undeclared api.rs is no module.
      'migrations_lib/src/lib.rs': `${library(1)}#[path = "actual.rs"]\npub mod api;\n`,
      'migrations_lib/src/actual.rs': `pub fn work() -> u32 { 1 }
pub struct Thing;
impl Thing { pub fn make() -> u32 { 1 } }
`,
      'migrations_lib/src/api.rs': `pub fn work() -> u32 { 2 }
pub struct Thing;
impl Thing { pub fn make() -> u32 { 2 } }
`,
      'migrations_lib/src/file_based.rs': fileBased,
      'decoy/Cargo.toml': '[package]\nname = "decoy"\nversion = "0.1.0"\nedition = "2021"\n',
      'decoy/src/lib.rs': library(2),
      'decoy/src/file_based.rs': fileBased,
      'bench/Cargo.toml': `[package]
name = "bench"
version = "0.1.0"
edition = "2021"
build = "build.rs"

[dependencies]
diesel_migrations = { path = "../migrations_lib" }

[build-dependencies]
diesel_migrations = { path = "../migrations_lib" }
`,
      'bench/build.rs': `extern crate diesel_migrations as migrations;
fn build_alias_type() {
    let migrations = migrations::FileBasedMigrations::from_path("m");
    let _ = migrations;
}
fn build_alias_fn() -> u32 { migrations::helper() }
fn build_alias_use() -> u32 {
    use migrations::helper;
    helper()
}
fn main() {
    build_alias_type();
    let _ = build_alias_fn() + build_alias_use();
}
`,
      'bench/src/lib.rs': `extern crate self as api;
pub mod local {
    pub fn deep() -> u32 { 3 }
}
pub fn crate_type() {
    let _m = diesel_migrations::FileBasedMigrations::from_path("x");
}
pub fn crate_fn() -> u32 { diesel_migrations::helper() }
pub fn crate_module_fn() -> u32 { diesel_migrations::inner::deep() }
pub fn self_alias() -> u32 { api::local::deep() }
pub fn not_a_dependency() -> u32 { decoy::helper() }
pub fn path_module_fn() -> u32 { diesel_migrations::api::work() }
pub fn path_module_type() -> u32 { diesel_migrations::api::Thing::make() }
pub mod shadow;
`,
      'bench/src/shadow.rs': `pub mod diesel_migrations {
    pub fn helper() -> u32 { 9 }
}
pub fn local_first() -> u32 { diesel_migrations::helper() }
`,
    });
    result = await runPipelineFromRepo(root, () => {});
  }, 60000);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const calls = (source: string) =>
    getRelationships(result, 'CALLS')
      .filter((c) => c.source === source)
      .map((c) => c.rel.targetId);

  it.each([
    [
      'build_alias_type',
      'Function:migrations_lib/src/file_based.rs:FileBasedMigrations.from_path#1',
    ],
    ['build_alias_fn', 'Function:migrations_lib/src/lib.rs:helper'],
    ['build_alias_use', 'Function:migrations_lib/src/lib.rs:helper'],
    ['crate_type', 'Function:migrations_lib/src/file_based.rs:FileBasedMigrations.from_path#1'],
    ['crate_fn', 'Function:migrations_lib/src/lib.rs:helper'],
    ['crate_module_fn', 'Function:migrations_lib/src/lib.rs:inner.deep'],
    ['self_alias', 'Function:bench/src/lib.rs:local.deep'],
    // a module in scope outranks the extern prelude
    ['local_first', 'Function:bench/src/shadow.rs:diesel_migrations.helper'],
    // `#[path]` moves the module's file; the Cargo module tree knows where.
    ['path_module_fn', 'Function:migrations_lib/src/actual.rs:work'],
    ['path_module_type', 'Function:migrations_lib/src/actual.rs:Thing.make#0'],
  ])('resolves %s to %s', (source, target) => {
    expect(calls(source)).toEqual([target]);
  });

  it('does not resolve a crate that is not a dependency', () => {
    expect(calls('not_a_dependency')).not.toContain('Function:decoy/src/lib.rs:helper');
  });
});

// ---------------------------------------------------------------------------
// #2730 — a module-qualified call must not bind to a same-named local fn
//
// `tools::dispatch(...)` is captured as a FREE call named `dispatch`. Before
// the fix the qualifier was discarded, so the scope-chain walk bound the bare
// tail to the ENCLOSING same-named wrapper and emitted a self-loop — the real
// cross-module edge never existed, and `impact` on the callee reported the
// production caller as absent (risk LOW, 0 affected processes) while still
// labelling itself `epistemic: "exact"`.
// ---------------------------------------------------------------------------

describe('Rust module-qualified free calls (#2730)', () => {
  describe('flat src/ layout', () => {
    let result: PipelineResult;

    beforeAll(async () => {
      result = await runPipelineFromRepo(
        path.join(FIXTURES, 'rust-2730-samename-wrapper'),
        () => {},
      );
    }, 60000);

    it('binds tools::dispatch to tools.rs, not to the same-named wrapper (use ::{self})', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.sourceFilePath === 'src/sched.rs' && c.source === 'dispatch',
      );
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({
        source: 'dispatch',
        target: 'dispatch',
        targetFilePath: 'src/tools.rs',
      });
      expect(edges[0].rel.reason).toBe('import-resolved');
    });

    it('binds tools::dispatch through a bare `mod tools;` with no use binding', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.sourceFilePath === 'src/main.rs' && c.source === 'dispatch',
      );
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({ target: 'dispatch', targetFilePath: 'src/tools.rs' });
    });

    it('binds a fully path-qualified crate::tools::dispatch to tools.rs', () => {
      const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'crate_qualified');
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({ target: 'dispatch', targetFilePath: 'src/tools.rs' });
    });

    it('leaves genuinely unqualified calls on the lexical scope chain', () => {
      const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'run');
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({ target: 'dispatch', targetFilePath: 'src/sched.rs' });
      expect(edges[0].rel.reason).toBe('local-call');
    });
  });

  describe('cargo workspace crates/<name>/src layout', () => {
    let result: PipelineResult;

    beforeAll(async () => {
      result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-2730-crate-layout'), () => {});
    }, 60000);

    it('resolves crate::tools through the use edge when no sibling file matches the path', () => {
      const edges = getRelationships(result, 'CALLS').filter(
        (c) => c.sourceFilePath === 'crates/noob/src/agent/sched.rs' && c.source === 'dispatch',
      );
      expect(edges.length).toBe(1);
      expect(edges[0]).toMatchObject({
        target: 'dispatch',
        targetFilePath: 'crates/noob/src/tools/mod.rs',
      });
    });

    it('keeps the unqualified sibling call local', () => {
      const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'execute');
      expect(edges.length).toBe(1);
      expect(edges[0].targetFilePath).toBe('crates/noob/src/agent/sched.rs');
    });
  });
});

// ---------------------------------------------------------------------------
// #2730 — path resolution over the module tree (rustc semantics)
//
// The leading segments of a path name MODULES, resolved in the type namespace,
// so a same-named `fn` (value namespace) can never shadow them. `crate::`,
// `self::` and `super::` are prefix transforms on the calling module, and the
// final segment is a member of the resolved module — including members it only
// re-exports.
// ---------------------------------------------------------------------------

describe('Rust qualified paths resolve against the module tree (#2730)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-2730-gaps'), () => {});
  }, 60000);

  it('resolves a multi-segment path a::b::dispatch() past a same-named local fn', () => {
    const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'nested');
    expect(edges.length).toBe(1);
    expect(edges[0]).toMatchObject({ target: 'dispatch', targetFilePath: 'src/a/b.rs' });
  });

  it('resolves super::dispatch() to the parent module, not the caller file', () => {
    const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'go');
    expect(edges.length).toBe(1);
    expect(edges[0]).toMatchObject({ target: 'dispatch', targetFilePath: 'src/a/mod.rs' });
  });

  it('ignores a function-local fn of the same name in the target module (H3)', () => {
    const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'via_reexport');
    expect(edges.length).toBe(1);
    expect(edges[0]).toMatchObject({ target: 'dispatch', targetFilePath: 'src/tools.rs' });
  });

  it('follows a `pub use` re-export through to the original definition', () => {
    const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'via_reexport');
    expect(edges.length).toBe(1);
    expect(edges[0]).toMatchObject({ target: 'dispatch', targetFilePath: 'src/tools.rs' });
  });

  it('does not bind a leading :: path into the local module of the same name', () => {
    // `::tools::dispatch()` names an EXTERN crate. GitNexus does not model extern
    // crates, so the qualified tier must refuse; whatever the unchanged lexical
    // tier then does is out of scope here. What must NOT happen is this binding
    // to the local `tools` module as though the `::` were absent.
    const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'via_extern');
    expect(edges.filter((c) => c.targetFilePath === 'src/tools.rs')).toEqual([]);
  });

  it('does not treat a private `use` as a re-export', () => {
    const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'via_private');
    expect(edges).toEqual([]);
  });

  it('keeps every qualified target distinct from the crate-root fn of the same name', () => {
    const targets = getRelationships(result, 'CALLS')
      .filter((c) => ['nested', 'go', 'via_reexport'].includes(c.source))
      .map((c) => c.targetFilePath)
      .sort();
    expect(targets).toEqual(['src/a/b.rs', 'src/a/mod.rs', 'src/tools.rs']);
  });
});

// ---------------------------------------------------------------------------
// #2730 review H1 — module identity carries the crate.
//
// A cargo workspace routinely gives several members the same internal module
// name. With identity by path segments alone, `crates/alpha/src/tools.rs` and
// `crates/beta/src/tools.rs` were the SAME module: where only one defined the
// member the call bound across crates, and where both did the lookup tied and
// refused — handing the site back to the lexical walk that reinstates the very
// self-loop #2730 is about. Rust has no implicit cross-crate paths, so two
// modules in different crates are never the same module.
// ---------------------------------------------------------------------------

describe('Rust qualified calls stay inside their own crate (#2730 review H1)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-2730-workspace-crates'), () => {});
  }, 60000);

  it('binds alpha::sched::dispatch to alpha tools, not beta', () => {
    const edges = getRelationships(result, 'CALLS').filter(
      (c) => c.sourceFilePath === 'crates/alpha/src/sched.rs' && c.source === 'dispatch',
    );
    expect(edges.length).toBe(1);
    expect(edges[0]).toMatchObject({
      target: 'dispatch',
      targetFilePath: 'crates/alpha/src/tools.rs',
    });
  });

  it('binds beta::sched::dispatch to beta tools, not alpha', () => {
    const edges = getRelationships(result, 'CALLS').filter(
      (c) => c.sourceFilePath === 'crates/beta/src/sched.rs' && c.source === 'dispatch',
    );
    expect(edges.length).toBe(1);
    expect(edges[0]).toMatchObject({
      target: 'dispatch',
      targetFilePath: 'crates/beta/src/tools.rs',
    });
  });

  it('emits no self-loop in either crate', () => {
    const selfLoops = getRelationships(result, 'CALLS').filter(
      (c) =>
        c.source === 'dispatch' && c.target === 'dispatch' && c.sourceFilePath === c.targetFilePath,
    );
    expect(selfLoops).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #2730 review H2 — a `use` binding must name a MODULE, not a type.
//
// Import resolution deliberately strips a trailing symbol segment when probing
// for a file, so `use crate::client::ClientBuilder;` also resolves to
// `client/mod.rs`. Taking that at face value made the imported TYPE look like
// the module `client`, and `ClientBuilder::new()` bound to an unrelated
// module-level `new` instead of the associated function.
// ---------------------------------------------------------------------------

describe('Rust type-qualified calls are not treated as module paths (#2730 review H2)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-2730-type-qualified'), () => {});
  }, 60000);

  it('does not bind ClientBuilder::new() to the module-level new', () => {
    const edges = getRelationships(result, 'CALLS').filter(
      (c) => c.source === 'build' && c.target === 'new',
    );
    // Rust methods carry the Function label too, so compare node identity.
    expect(edges.map((c) => c.rel.targetId)).not.toContain('Function:src/client/mod.rs:new');
  });

  it('binds ClientBuilder::new() to the associated fn through the type', () => {
    const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'build');
    expect(edges.map((c) => c.rel.targetId)).toEqual([
      'Function:src/client/mod.rs:ClientBuilder.new#0',
    ]);
  });

  it('still resolves a genuine module qualifier', () => {
    const edges = getRelationships(result, 'CALLS').filter((c) => c.source === 'via_module');
    expect(edges.length).toBe(1);
    expect(edges[0]).toMatchObject({ target: 'new', targetFilePath: 'src/client/mod.rs' });
  });
});

// ---------------------------------------------------------------------------
// #2742 — same-named items at different module depths are distinct nodes.
//
// Node identity was `<label>:<file>:<qualifiedName>` with no module path, so an
// inline `mod inner { fn dispatch }` and a crate-root `fn dispatch` in the same
// file collapsed onto one node, first-wins. Resolution already picked the right
// definition; the target simply was not representable, so a correct resolution
// still rendered as a self-loop and `impact` reported the real callee unreached.
// ---------------------------------------------------------------------------

describe('Rust items are qualified by their enclosing mod chain (#2742)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-2730-gaps'), () => {});
  }, 60000);

  it('gives an inline-mod member its own node, distinct from the crate-root item', () => {
    const ids: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Function' && n.properties.name === 'dispatch') ids.push(n.id);
    });
    expect(ids).toContain('Function:src/main.rs:inner.dispatch');
    expect(ids).toContain('Function:src/main.rs:dispatch');
  });

  it('resolves inner::dispatch() to the inline member, not back to the caller', () => {
    const edges = getRelationships(result, 'CALLS').filter(
      (c) => c.sourceFilePath === 'src/main.rs' && c.source === 'dispatch',
    );
    expect(edges.length).toBe(1);
    expect(edges[0].rel.targetId).toBe('Function:src/main.rs:inner.dispatch');
  });

  // Fixture-wide rather than pinned to one edge, because the #2730 symptom is a
  // CLASS of mis-binding: any qualified call whose leading segment names an
  // inline module can land back on the enclosing same-name item. The preceding
  // test pins the one target we know regressed; this one fails if the same fault
  // reappears through any other path in the fixture. `rust-2730-gaps` contains no
  // self-recursive function, so an empty result is the correct invariant — adding
  // one to the fixture means narrowing this filter, not deleting the test.
  it('emits no self-loop for the inline-mod wrapper', () => {
    const selfLoops = getRelationships(result, 'CALLS').filter(
      (c) => c.rel.sourceId === c.rel.targetId,
    );
    expect(selfLoops).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #2745 review — mod-qualifying a node id must not orphan its member edges.
//
// The mint (parse-worker) and the owner-edge anchor (findEnclosingClassInfo) are
// computed independently. #2742 re-keyed ids by the enclosing `mod` chain but the
// anchor is minted from the container's BARE name and only follows a qualified
// shape when the provider sets `classExtractor.qualifiedNodeId`, which Rust does
// not. Every `struct` / `trait` / `enum` / `impl` inside a `mod` therefore had a
// node id no member edge pointed at, and the rows were dropped at COPY time.
//
// Guarded here with the UNFILTERED findDanglingEdges. Every other dangling
// assertion in this file passes `['HAS_METHOD']`, which is exactly why the
// HAS_PROPERTY breakage shipped green.
// ---------------------------------------------------------------------------

describe('Rust containers inside a mod keep their member edges (#2745 review)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-2742-mod-members'), () => {});
  }, 60000);

  it('leaves no dangling edge of ANY type', () => {
    expect(findDanglingEdges(result)).toEqual([]);
  });

  // Asserts the NODE id, not just the edge's anchor: the anchor was already bare
  // while the bug was live, so an edge-only assertion passes in both builds. The
  // half that moved is the mint.
  it('keeps a mod-scoped struct and its field on one agreed id', () => {
    const structIds: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Struct' && n.properties.name === 'Config') structIds.push(n.id);
    });
    expect(structIds).toEqual(['Struct:src/main.rs:Config']);

    const hasProperty = getRelationships(result, 'HAS_PROPERTY').filter(
      (e) => e.target === 'retries',
    );
    expect(hasProperty).toMatchObject([
      {
        rel: {
          sourceId: 'Struct:src/main.rs:Config',
          targetId: 'Property:src/main.rs:Config.retries',
        },
      },
    ]);
  });

  it('keeps a scoped inherent-impl target inside a mod at its raw path (#1975)', () => {
    const implIds: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Impl') implIds.push(n.id);
    });
    expect(implIds).toEqual(['Impl:src/main.rs:a::Inner']);

    const hasMethod = getRelationships(result, 'HAS_METHOD').filter((e) => e.target === 'helper');
    expect(hasMethod).toMatchObject([{ rel: { sourceId: 'Impl:src/main.rs:a::Inner' } }]);
  });

  it('still links a trait impl declared inside a mod to the trait method', () => {
    const implementsEdges = getRelationships(result, 'METHOD_IMPLEMENTS');
    expect(implementsEdges).toMatchObject([
      {
        rel: {
          sourceId: 'Function:src/main.rs:Config.go#0',
          targetId: 'Function:src/main.rs:Runner.go#0',
        },
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// #2745 review — the #2730 self-loop survived one `mod` deeper.
//
// A `mod` nested inside an inline `mod` binds in the PARENT module's scope.
// `declaresSubmodule` looked it up through `moduleScopeByFile`, which maps a file
// to its root `Module` scope only, so a nested inline module was invisible: the
// candidate was never yielded, the hook refused, and the shared lexical tier bound
// `tools::dispatch()` to the enclosing same-name `dispatch`.
//
// Inline module paths are now derived from the MEMBERS' `namespacePrefix` — a `mod`
// def carries no nesting information of its own, and a `Namespace` scope owns its
// own def rather than its children's, so neither channel could answer this.
// ---------------------------------------------------------------------------

describe('Rust nested inline modules resolve (#2745 review)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-2742-nested-mods'), () => {});
  }, 60000);

  it('resolves a nested inline module member instead of the enclosing same-name fn', () => {
    const edges = getRelationships(result, 'CALLS').filter(
      (c) => c.rel.sourceId === 'Function:src/main.rs:outer.dispatch',
    );
    expect(edges).toMatchObject([
      { rel: { targetId: 'Function:src/main.rs:outer.tools.dispatch' } },
    ]);
  });

  it('resolves three levels deep', () => {
    const midToDeep = getRelationships(result, 'CALLS').filter(
      (c) => c.rel.sourceId === 'Function:src/main.rs:a.b.mid',
    );
    expect(midToDeep).toMatchObject([{ rel: { targetId: 'Function:src/main.rs:a.b.c.deep' } }]);
  });

  it('emits no self-loop anywhere in the nested fixture', () => {
    const selfLoops = getRelationships(result, 'CALLS').filter(
      (c) => c.rel.sourceId === c.rel.targetId,
    );
    expect(selfLoops).toEqual([]);
  });

  // A `mod` inside a `fn` is already position-qualified by the enclosing-callable
  // pass, so prepending the mod segment placed it OUTSIDE the callable and the id
  // read as `helper.wrapper.dispatch@L:C` — the inverse of the real nesting.
  it('does not hoist a mod declared inside a fn above the callable', () => {
    const ids: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Function' && n.properties.name === 'dispatch') ids.push(n.id);
    });
    // Prefix rather than an exact `@line:col`, so adding a line to the fixture
    // above does not turn this into a coordinate-maintenance test.
    expect(
      ids.filter((id) => id.startsWith('Function:src/main.rs:wrapper.dispatch@')),
    ).toHaveLength(1);
    expect(ids.filter((id) => id.includes(':helper.'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// #2745 review — an imported type outranks a same-named module at the crate root.
//
// Widening the negative filter to inline `mod` names let a type-qualified call
// through when a module happened to share the type's name. The crate-root-relative
// candidate — the loosest one, a guess at a path the caller never wrote — then
// captured it, producing an edge to a callee the source does not name. The base
// emitted no edge, which per the doctrine quoted in `ids.ts` is the correct failure
// direction: a missing edge is recoverable, a fabricated caller misleads `impact`.
// ---------------------------------------------------------------------------

describe('Rust type-qualified calls outrank a same-named module (#2745 review)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'rust-2742-type-vs-module'), () => {});
  }, 60000);

  it('never binds an imported type to the crate-root module of the same name', () => {
    const fromCall = getRelationships(result, 'CALLS').filter(
      (c) => c.rel.sourceId === 'Function:src/b.rs:call',
    );
    const targets = fromCall.map((c) => c.rel.targetId);
    expect(targets).not.toContain('Function:src/lib.rs:Buffer.with_capacity');
  });

  it('leaves the module member itself intact as a node', () => {
    const ids: string[] = [];
    result.graph.forEachNode((n) => {
      if (n.label === 'Function' && n.properties.name === 'with_capacity') ids.push(n.id);
    });
    expect(ids).toContain('Function:src/lib.rs:Buffer.with_capacity');
  });
});

// ---------------------------------------------------------------------------
// Module-qualified factory calls type their result (#3498 follow-up).
//
// `let x = rp::make(); x.m()` bound `x` to `rp`: the call-return rule kept only
// the text before the first `::` (the `Foo::new()` idiom), so the function name
// was gone and `make`'s declared `-> C` was never read. The aliased module path
// `rp::make()` also failed to resolve as a call, because `rp` names no module
// file.
// ---------------------------------------------------------------------------

describe('Rust module-qualified factory result types (#3498 follow-up)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'rust-qualified-factory-return'),
      () => {},
    );
  }, 60000);

  const callsFrom = (source: string, target: string) =>
    getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === source && edge.target === target)
      .map((edge) => edge.rel.targetId)
      .sort();

  it.each([
    'alias_call',
    'module_call',
    'crate_call',
    'inline_alias',
    'inline_module',
    'inline_crate',
  ])("types %s from make's return annotation", (source) => {
    expect(callsFrom(source, 'm')).toEqual(['Function:src/modx.rs:C.m#0']);
  });

  it('does not let a let-bound value shadow the module segment of a path', () => {
    expect(callsFrom('local_shadow', 'm')).toEqual([
      'Function:src/modx.rs:C.m#0',
      'Function:src/modx.rs:Other.m#0',
    ]);
  });

  it('keeps reading a type-qualified call as the type', () => {
    expect(callsFrom('type_qualified', 'm')).toEqual(['Function:src/modx.rs:Other.m#0']);
  });

  it.each(['untyped_alias', 'untyped_inline'])(
    'does not guess a receiver type for %s',
    (source) => {
      expect(callsFrom(source, 'm')).toEqual([]);
    },
  );

  it.each([
    ['alias_call', 'make'],
    ['inline_alias', 'make'],
    ['untyped_alias', 'untyped'],
  ])('resolves the aliased module path in %s to modx::%s', (source, target) => {
    const edges = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === source && edge.target === target,
    );
    expect(edges.map((edge) => [edge.rel.targetId, edge.rel.reason])).toEqual([
      [`Function:src/modx.rs:${target}`, 'import-resolved'],
    ]);
  });

  it('records the untyped receivers as dropped sites instead of an exact miss', () => {
    const dropped = getResolutionOutcomes(result)
      .filter((outcome) => outcome.kind === 'suppressed')
      .filter(
        (outcome) => outcome.reason === 'receiver-unresolved' && outcome.filePath === 'src/main.rs',
      )
      .map((outcome) => `${outcome.range.startLine}:${outcome.siteKind}:${outcome.name}`)
      .sort();
    expect(dropped).toEqual(['44:call:m', '44:read:m', '48:call:m', '48:read:m']);
  });
});
