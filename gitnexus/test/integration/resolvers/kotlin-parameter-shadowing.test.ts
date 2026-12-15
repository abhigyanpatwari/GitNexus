/**
 * Kotlin: a local or loop variable that reuses a parameter's name (#4483).
 *
 * The local owns the name from its declaration to the end of its block; the
 * parameter owns it everywhere else in the function, including after a branch
 * or loop body that declared the local. Both classes declare every method, so
 * a wrong receiver type SWAPS a target instead of emptying the set.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRelationships, runPipelineFromRepo, writeFixtureRepo } from './helpers.js';
import type { PipelineResult } from './helpers.js';
import { cleanupTempDirSync } from '../../helpers/test-db.js';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';
import { SupportedLanguages } from 'gitnexus-shared';

const FILE = 'Shadow.kt';

const SOURCE = `package shadow

class KUser {
    fun save() {}
    fun before() {}
    fun after() {}
    fun inside() {}
    fun items(): List<KUser> = emptyList()
}

class KAddress {
    fun save() {}
    fun before() {}
    fun after() {}
    fun inside() {}
    fun items(): List<KUser> = emptyList()
}

fun annotatedLocal(l: KAddress) {
    val l: KUser = KUser()
    l.save()
}

fun inferredLocal(l: KAddress) {
    val l = KUser()
    l.save()
}

fun callBeforeLocal(l: KAddress) {
    l.before()
    val l = KUser()
    l.save()
}

fun loopLeak(l: KAddress, xs: List<KUser>) {
    l.before()
    for (l in xs) {
        l.inside()
    }
    l.after()
}

fun partial(l: KAddress, flag: Boolean) {
    l.before()
    if (flag) {
        val l = KUser()
        l.inside()
    }
    l.after()
}

fun usersOf(xs: List<KUser>): List<KUser> = xs

fun withUser(f: (KUser) -> Unit) {}

// A lambda parameter with a written type, read through an alias. withUser
// gives no receiver type, so only the written type types l.
fun lambdaTypedAlias(l: KAddress) {
    withUser { l: KUser -> val copy = l; copy.save() }
    l.after()
}

fun loopOverParam(l: KAddress) {
    for (l in usersOf(l.items())) {
        l.inside()
    }
    l.after()
}

fun tryLeak(l: KAddress) {
    l.before()
    try {
        val l = KUser()
        l.inside()
    } finally {
    }
    l.after()
}

fun finallyLeak(l: KAddress) {
    l.before()
    try {
        l.inside()
    } finally {
        val l = KUser()
        l.save()
    }
    l.after()
}

fun pairOf(a: KUser, b: KUser): Pair<KUser, KUser> = Pair(a, b)

// The branches of an \`if\` agree on a type, and the left side of \`?:\` types
// its value: the local owns the name with that type.
fun branchLocal(l: KAddress, flag: Boolean, a: KUser, b: KUser) {
    l.before()
    val l = if (flag) a else b
    l.save()
}

fun elvisBlockLocal(l: KAddress, flag: Boolean, a: KUser?, b: KUser) {
    l.before()
    if (flag) {
        val l = a ?: b
        l.inside()
    }
    l.after()
}

// A local whose value has no type known here still owns the name: a call on
// it reads neither the parameter's type nor any other.
fun untypedLocal(l: KAddress, flag: Boolean, a: KUser, b: KAddress) {
    l.before()
    val l = if (flag) a else b
    l.save()
}

fun untypedBlockLocal(l: KAddress, flag: Boolean, b: KUser) {
    l.before()
    if (flag) {
        val l = load() ?: b
        l.inside()
    }
    l.after()
}

// A local read from the parameter it shadows takes the parameter's type.
fun elvisOfParam(user: KUser?) { val user = user ?: return; user.save() }

fun varCopyOfParam(user: KUser) { var user = user; user.save() }

fun blockElvisOfParam(user: KUser?, flag: Boolean) { if (flag) { val user = user ?: return; user.inside() } }

fun notNullOfParam(l: KAddress?) { val l = l!!; l.save() }

fun parenthesizedParam(l: KAddress) { val l = (l); l.save() }

fun whenOfParam(l: KAddress?) { val l = when { l != null -> l; else -> return }; l.save() }

fun blockCopyOfParam(l: KAddress, flag: Boolean) { l.before(); if (flag) { val l = l; l.inside() }; l.after() }

// A nested function's parameter hides the outer one inside it.
fun outerParam(l: KUser) {
    fun innerParam(l: KAddress) { val l = l; l.save() }
    l.after()
}

// A member of a local object hides no local of the function around it.
fun objectMember(l: KAddress, flag: Boolean) {
    val user = KUser()
    val o = object {
        val user = KAddress()
        fun memberRead() { if (flag) { val u = user; u.inside() } }
    }
    l.after()
}

// A local function's values read the enclosing function's locals.
fun outerLocal(l: KAddress, flag: Boolean) {
    val user = KUser()
    fun innerLocal() { if (flag) { val u = user; u.inside() }; if (flag) { val l = user; l.save() } }
    l.after()
}

fun destructuredLocal(l: KAddress, a: KUser, b: KUser) {
    val (l, m) = pairOf(a, b)
    l.save()
}

fun typedDestructuredLocal(l: KAddress, a: KUser, b: KUser) {
    val (l: KUser, m) = pairOf(a, b)
    l.save()
}
`;

const user = (method: string) => `Method:${FILE}:KUser.${method}#0`;
const address = (method: string) => `Method:${FILE}:KAddress.${method}#0`;

const ROWS: ReadonlyArray<{ name: string; targets: readonly string[] }> = [
  { name: 'annotatedLocal', targets: [user('save')] },
  { name: 'inferredLocal', targets: [user('save')] },
  { name: 'callBeforeLocal', targets: [address('before'), user('save')] },
  { name: 'loopLeak', targets: [address('before'), user('inside'), address('after')] },
  { name: 'partial', targets: [address('before'), user('inside'), address('after')] },
  // The iterable reads the parameter; the loop variable owns only the body.
  {
    name: 'loopOverParam',
    targets: [
      `Function:${FILE}:usersOf#1~List`,
      address('items'),
      user('inside'),
      address('after'),
    ],
  },
  {
    name: 'lambdaTypedAlias',
    targets: [`Function:${FILE}:withUser#1~(KUser) -> Unit`, user('save'), address('after')],
  },
  { name: 'tryLeak', targets: [address('before'), user('inside'), address('after')] },
  {
    name: 'finallyLeak',
    targets: [address('before'), address('inside'), user('save'), address('after')],
  },
  { name: 'branchLocal', targets: [address('before'), user('save')] },
  { name: 'elvisBlockLocal', targets: [address('before'), user('inside'), address('after')] },
  { name: 'untypedLocal', targets: [address('before')] },
  { name: 'untypedBlockLocal', targets: [address('before'), address('after')] },
  { name: 'elvisOfParam', targets: [user('save')] },
  { name: 'varCopyOfParam', targets: [user('save')] },
  { name: 'blockElvisOfParam', targets: [user('inside')] },
  { name: 'notNullOfParam', targets: [address('save')] },
  { name: 'parenthesizedParam', targets: [address('save')] },
  { name: 'whenOfParam', targets: [address('save')] },
  {
    name: 'blockCopyOfParam',
    targets: [address('before'), address('inside'), address('after')],
  },
  { name: 'outerParam', targets: [user('after')] },
  // A nested function's id carries its 0-based position.
  {
    name: `outerParam.innerParam@${SOURCE.split('\n').findIndex((line) => line.includes('fun innerParam'))}:4`,
    targets: [address('save')],
  },
  { name: 'outerLocal', targets: [address('after')] },
  {
    name: `outerLocal.innerLocal@${SOURCE.split('\n').findIndex((line) => line.includes('fun innerLocal'))}:4`,
    targets: [user('inside'), user('save')],
  },
  { name: 'destructuredLocal', targets: [`Function:${FILE}:pairOf#2~KUser,KUser`] },
  {
    name: 'typedDestructuredLocal',
    targets: [`Function:${FILE}:pairOf#2~KUser,KUser`, user('save')],
  },
];

describe.skipIf(optionalGrammarGate(SupportedLanguages.Kotlin).skip)(
  'Kotlin locals that shadow a parameter (#4483)',
  () => {
    let dir = '';
    let result: PipelineResult | undefined;
    const callers = new Map<string, string>();

    beforeAll(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-kotlin-param-shadow-'));
      writeFixtureRepo(dir, { [FILE]: SOURCE });
      result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
      // These callers have unique qualified names, including the nested functions' positions.
      for (const node of result.graph.iterNodes()) {
        if (node.label !== 'Function') continue;
        const [name] = node.id.split('#');
        expect(callers.has(name)).toBe(false);
        callers.set(name, node.id);
      }
    }, 120000);

    afterAll(() => {
      // Not a bare `rmSync`: a pipeline run can still hold a handle open, which
      // surfaces as EBUSY/EPERM on Windows.
      if (dir !== '') cleanupTempDirSync(dir);
    });

    // Each row checks which receiver a call on the shadowed name reaches, so
    // only method and function targets count. Constructor calls such as
    // `KUser()` are left out: whether one gets an edge is not what these rows test.
    function callTargets(name: string): string[] {
      if (result === undefined) throw new Error('pipeline did not run');
      const callerId = callers.get(`Function:${FILE}:${name}`);
      if (callerId === undefined) throw new Error(`Missing caller ${name}`);
      return [
        ...new Set(
          getRelationships(result, 'CALLS')
            .filter((edge) => edge.rel.sourceId === callerId)
            .map((edge) => edge.rel.targetId)
            .filter((targetId) => !/^(Class|Constructor):/.test(targetId)),
        ),
      ].sort();
    }

    it('every row has a live caller node', () => {
      if (result === undefined) throw new Error('pipeline did not run');
      expect(ROWS.filter((row) => !callers.has(`Function:${FILE}:${row.name}`))).toEqual([]);
    });

    // Kotlin resolves a local of an enclosing scope before a member of an
    // implicit receiver, so `user` in `memberRead` is the function's `KUser`.
    it('a member of a local object hides no local of the function around it', () => {
      if (result === undefined) throw new Error('pipeline did not run');
      const targets = getRelationships(result, 'CALLS')
        .filter((edge) => edge.rel.sourceId.includes('memberRead'))
        .map((edge) => edge.rel.targetId)
        .filter((targetId) => !/^(Class|Constructor):/.test(targetId));
      expect([...new Set(targets)]).toEqual([user('inside')]);
    });

    for (const row of ROWS) {
      it(`${row.name}: resolves each call against the binding that owns the name there`, () => {
        expect(callTargets(row.name)).toEqual([...row.targets].sort());
      });
    }
  },
);
