import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';

// Supply checkJs only to the compiler, after both config-free indexing runs.
function declaredCalls(repoPath: string) {
  writeFixtureRepo(repoPath, {
    'tsconfig.json': JSON.stringify({
      compilerOptions: {
        allowJs: true,
        checkJs: true,
        noEmit: true,
        strict: true,
        types: [],
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'Bundler',
      },
    }),
  });
  return compilerReport(repoPath);
}

// Direct calls can share an edge. Every call through a local alias
// must retain its exact occurrence, including mixed direct/alias usage.
function expectedSetterCalls(caller: string, name: string, row: string, line: number) {
  const position =
    name === 'scopeBlockSetterShadow'
      ? row.indexOf('const set=')
      : row.search(/(?:async )?function\*? set\(/);
  assert.notEqual(position, -1);
  const setter = caller + '.set@' + line + ':' + position;
  const edges = [caller + ' -> ' + setter];
  const ids: string[] = [];
  const mixed = ['cbPriorAliased', 'cbPriorAlternated', 'cbPriorConditionalAlias'].includes(name);
  if (name === 'aliasChain' || mixed) {
    edges.push(caller + ' -> ' + setter);
    const invocations = [...row.matchAll(mixed ? /\balias\(\)/g : /\bb\(\)/g)];
    assert.equal(invocations.length, mixed ? 1 : 2);
    if (mixed) ids.push('rel:CALLS:' + caller + '->' + setter);
    for (const match of invocations) {
      const from = line + 1 + ':' + match.index;
      const to = line + 1 + ':' + (match.index + match[0].length);
      ids.push('rel:CALLS:' + caller + '->' + setter + ':' + from + ':' + to);
    }
  }
  if (name === 'deferredCallback')
    edges.push(caller + ' -> ' + caller + '.late@' + line + ':' + row.indexOf('function late('));
  return { edges, ids, setter };
}

function assertLiteralSetterCalls(
  file: string,
  rows: string[],
  edges: string[],
  calls: string[],
  signatures: string[][],
) {
  return assertCachedCalls(
    { [file]: rows.join('\n') },
    edges,
    ({ graph, repoPath, usedWorkerPool }) => {
      const copied = [...graph.iterRelationshipsByType('CALLS')].filter(
        (edge) => !edge.targetId.includes('.run@'),
      );
      assert.deepEqual(copied.map((edge) => edge.id).sort(), calls.sort());
      if (usedWorkerPool) return;
      const refs = declaredCalls(repoPath).CALLS.sites.filter(
        (site) => site.file === file && site.target === file + '#1:0',
      );
      assert.deepEqual(
        refs.map((site) => [site.start, site.end, site.target]),
        signatures,
      );
    },
  );
}

for (const file of ['app.js', 'app.ts']) {
  test(
    'keeps conditional and shadowed setters separate from a definite alias in ' + file,
    async () => {
      const library = `export class User { save(){return 1} }
export function next(){return 2}
export function previous(){return 3}`;
      const source = `import {User, next, previous} from './user.js';
export function via(){const x=new User();function set(){x.save=next}const run=set;run();return x.save()}
export function unused(){const x=new User();function set(){x.save=next}const run=set;return x.save()}
export function shadow(){const x=new User();function set(){x.save=next}{const set=()=>3;set()}return x.save()}
export function disabled(){const x=new User();function set(){x.save=next}if(false){set()}return x.save()}
export function groupedAlias(){const x=new User();function set(){x.save=next}const run=((set));const invoke=(run);((invoke))();return x.save()}
export function groupedDisabled(){const x=new User();function set(){x.save=next}if(false)((set)());return x.save()}
export function groupedChoice(flag=false){const x=new User();function set(){x.save=next}const run=(set);if(flag)(run)();return x.save()}
export function choice(flag=false){const x=new User();x.save=previous;function set(){x.save=next}if(flag)set();return x.save()}
export function branch(flag=false){const x=new User();function set(){if(flag){x.save=next}}set();return x.save()}
export function block(flag=false){const x=new User();function set(){x.save=next}if(flag){set()}return x.save()}
export function repeated(){const x=new User();const f=()=>x.save();const t=f();x.save=next;return t+f()}`;
      const names = [
        'via',
        'unused',
        'shadow',
        'disabled',
        'groupedAlias',
        'groupedDisabled',
        'groupedChoice',
        'choice',
        'branch',
        'block',
        'repeated',
      ];
      const rows = source.split('\n');
      const caller = 'Function:' + file + ':';
      const nested = (name: string, declaration: string, key: string) => {
        const line = names.indexOf(name) + 1;
        return (
          caller +
          name +
          ' -> ' +
          caller +
          name +
          '.' +
          key +
          '@' +
          line +
          ':' +
          rows[line].indexOf(declaration)
        );
      };
      const read = nested('repeated', 'const f', 'f');
      await assertCachedCalls(
        { 'user.js': library, 'decoy.js': library, [file]: source },
        [
          ...names.map((name) => caller + name + ' -> Class:user.js:User'),
          ...[
            'via',
            'disabled',
            'groupedAlias',
            'groupedDisabled',
            'groupedChoice',
            'choice',
            'branch',
            'block',
          ].map((name) => nested(name, 'function set', 'set')),
          nested('shadow', 'const set', 'set'),
          read,
          read,
          caller + 'via -> Function:user.js:next',
          caller + 'groupedAlias -> Function:user.js:next',
          ...['unused', 'shadow', 'disabled', 'groupedDisabled'].map(
            (name) => caller + name + ' -> Method:user.js:User.save#0',
          ),
        ],
        ({ repoPath, usedWorkerPool, graph }) => {
          const spans = names.map((_, index) => {
            const line = index + 2;
            const col = rows[line - 1].indexOf('x.save()');
            return [line + ':' + col, line + ':' + (col + 8)];
          });
          // Each call has a signature. A conditional write or two calls
          // straddling a write do not prove a single executable target.
          const calls = [...graph.iterRelationshipsByType('CALLS')].filter(
            (edge) => edge.targetId.includes(':user.js:') && !edge.targetId.startsWith('Class:'),
          );
          assert.deepEqual(
            calls.map((edge) => edge.id.split(':').slice(-4).join(':')).sort(),
            spans.slice(0, 6).map((span) => span.join(':')),
          );
          if (usedWorkerPool) return;
          assert.deepEqual(
            declaredCalls(repoPath)
              .CALLS.sites.filter((site) => site.file === file && site.target === 'user.js#1:20')
              .map((site) => [site.start, site.end]),
            spans,
          );
        },
      );
    },
  );

  test(
    'keeps distinct member writes and local aliases at each setter invocation in ' + file,
    async () => {
      const library = `export class User { change(){return 0} save() {return 1} }
export function replacement() {return 2}
export function next() {return 3}`;
      const annotated = file.endsWith('.ts')
        ? 'let cb:()=>number=next;'
        : '/** @type {()=>number} */ let cb=next;';
      const source = `import {User,next,replacement} from './user.js';
export function twoKeys(flag=false){const x=new User();function set(){x.save=next;x.change=replacement}set();return x.save()+x.change()}
export function twoSites(flag=false){const x=new User();function set(){x.save=next;x.change=replacement}set();const a=x.save();set();return a+x.change()}
export function alternating(flag=false){const x=new User();function set(){x.save=next;x.change=next;x.save=replacement}set();return x.save()+x.change()}
export function copyFirst(flag=false){const x=new User();const y=x;function set(){y.save=next;x.save=replacement}set();return x.save()+y.save()}
export function copyLast(flag=false){const x=new User();const y=x;function set(){x.save=next;y.save=replacement}set();return x.save()+y.save()}
export function different(flag=false){const x=new User();const y=new User();function set(){x.save=next;y.save=replacement}set();return x.save()+y.save()}
export function old(flag=false){let x=new User();const y=x;x=new User();function set(){x.save=next;y.save=replacement}set();return x.save()+y.save()}
export function local(flag=false){const x=new User();function set(){const cb=next;x.save=cb}set();return x.save()}
export function localTwice(flag=false){const x=new User();function set(){const a=next;const cb=a;x.save=cb}set();return x.save()}
export function branch(flag=false){const x=new User();function set(){const cb=flag?next:replacement;x.save=cb}set();return x.save()}
export function inBody(flag=false){const x=new User();function set(){const y=x;x.save=next;y.save=replacement}set();return x.save()}
export function outside(flag=false){const x=new User();const y=new User();function set(){const y=x;x.save=next;y.save=replacement}set();return x.save()}
export function shadow(flag=false){const x=new User();const cb=next;function set(){const cb=replacement;x.save=cb}set();return x.save()}
export function shadowBack(flag=false){const x=new User();const alias=next;function set(){const next=replacement;x.save=alias}set();return x.save()}
export function tworeset(flag=false){let x=new User();const y=x;function set(){x.save=next;y.save=replacement}set();const a=x.save();x=new User();set();return a+x.save()+y.save()}
export function condition(flag=false){const x=new User();const cb=flag?next:replacement;function set(){x.save=cb}set();return x.save()}
export function indirect(flag=false){const x=new User();const cb=next;function set(){x.save=cb}if(flag)set();return x.save()}
export async function first(flag=false){const x=new User();async function set(){x.save=next;await 0;x.change=replacement}await set();return x.save()+x.change()}
export async function prior(flag=false){const x=new User();async function set(){x.save=next;await 0}await set();return x.save()}
export async function initial(flag=false){const x=new User();async function set(){x.save=next;x.change=replacement}await set();return x.save()+x.change()}
export async function second(flag=false){const x=new User();async function set(){await 0;x.save=next;x.change=replacement}await set();return x.save()+x.change()}
export function secondQuick(flag=false){const x=new User();async function set(){await 0;x.save=next;x.change=replacement}set();return x.save()+x.change()}
export function afterMaybe(flag=false){const x=new User();async function set(){if(flag){await 0;x.save=next}}set();return x.save()}
export function branchLater(flag=false){const x=new User();async function set(){if(flag){x.save=next;await 0}}set();return x.save()}
export function conditional(flag=false){const x=new User();async function set(){if(flag)await 0;x.save=next}set();return x.save()}
export function early(flag=false){const x=new User();function* set(){x.save=next;yield 0;x.change=replacement}set().next();return x.save()+x.change()}
export function late(flag=false){const x=new User();function* set(){yield 0;x.save=next;x.change=replacement}set().next();return x.save()+x.change()}
export function yieldMaybe(flag=false){const x=new User();function* set(){if(flag){yield 0;x.save=next}}set().next();return x.save()}
export function yieldFirst(flag=false){const x=new User();function* set(){x.save=next;x.change=replacement;yield 1}set().next();return x.save()+x.change()}
export function awaitValue(){const x=new User();async function set(){await (x.save=next);x.change=replacement}set();return x.save()+x.change()}
export function unstarted(){const x=new User();function* set(){yield (x.save=next)}set();return x.save()}
export function yieldValue(flag=false){const x=new User();function* set(){yield(x.save=next);x.change=replacement}set().next();return x.save()+x.change()}
export async function guarded(flag=false){const x=new User();async function set(){x.save=next;await 0;if(flag)x.save=replacement}await set();return x.save()}
export async function wrapped(flag=false){const x=new User();async function set(){await 0;x.save=next}await (set());return x.save()}
export async function pending(flag=false){const x=new User();async function set(){if(flag)await 0;await 0;x.save=next}set();x.save=replacement;await 0;return x.save()}
export async function awaitTwice(flag=false){const x=new User();async function set(){await 0;x.save=next}await set();x.save=replacement;set();return x.save()}
export async function setterResult(flag=false){const x=new User();async function set(){await 0;return x.save=next}await set();return x.save()}
export function setterResultSync(flag=false){const x=new User();async function set(){await 0;return x.save=next}set();return x.save()}
export async function unawaited(flag=false){const x=new User();async function set(){await 0;x.save=next}set();return x.save()}
export async function replacedBefore(flag=false){const x=new User();async function set(){x.save=next;await 0;x.save=replacement}set();return x.save()}
export async function mixedWrites(flag=false){const x=new User();async function set(){x.change=next;await 0;x.save=replacement}await set();set();return x.save()+x.change()}
export async function asyncLocal(flag=false){const x=new User();async function set(){x.save=next;await 0;x.change=replacement}set();return x.save()+x.change()}
export async function awaitComments(flag=false){const x=new User();async function set(){await /* wait */0;x.save=next}await set();return x.save()}
export function callThen(flag=false){const x=new User();async function set(){x.save=next;await 0;x.save=replacement}void set();return x.save()}
export async function callWrapped(flag=false){const x=new User();async function set(){x.save=next} (await set());return x.save()}
export async function maybeEarlyReturn(flag=false){const x=new User();async function set(){if(flag)return;await 0;x.save=next}await set();return x.save()}
export function yieldUnknown(flag=false){const x=new User();function* set(){yield* (flag?[1]:[]);x.save=next}set().next();return x.save()}
export function instant(flag=false){const x=new User();async function set(){x.save=next;return}set();return x.save()}
export async function awaitGen(flag=false){const x=new User();async function* set(){x.save=next;await 0;x.change=replacement;yield 0;x.save=replacement}await set().next();return x.save()+x.change()}
export async function oneAgain(flag=false){const x=new User();async function set(){x.save=next;await 0;x.save=replacement}await set();set();return x.save()}
export async function beforeWaiting(flag=false){const x=new User();async function set(){x.save=next;await 0;x.save=replacement}set();const a=x.save();await set();return a}
export function snapshotBeforeWrite(flag=false){const x=new User();let cb=next;function set(){x.save=cb}set();cb=replacement;return x.save()}
export function latestCallback(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;set();return x.save()}
export function consecutiveSetters(flag=false){const x=new User();let fn=next;function set(){x.save=fn}set();set();const a=x.save();fn=replacement;set();set();return x.save()+a}
export function readEachVersion(flag=false){const x=new User();let v=next;function set(){x.save=v}set();const a=x.save();v=replacement;set();return a+x.save()}
export function threeCallbackValues(flag=false){const x=new User();let cb=next;function set(){x.save=cb}set();const a=x.save();cb=replacement;set();const b=x.save();cb=next;set();return a+b+x.save()}
export function conditionalValue(flag=false){const x=new User();let cb=next;function set(){x.save=cb}set();const a=x.save();cb=replacement;set();const b=x.save();cb=flag?next:replacement;set();return a+b+x.save()}
export function conditionalWrite(flag=false){const x=new User();let cb=next;function set(){x.save=cb}if(flag)cb=replacement;set();return x.save()}
export function uncertainSecondWrite(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;if(flag)cb=next;set();return x.save()}
export function finalDirectWrite(flag=false){const x=new User();let cb=next;function set(){x.save=cb}if(flag)cb=replacement;cb=next;set();return x.save()}
export function laterConditionalWrite(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;set();if(flag)cb=next;return x.save()}
export function deferredCallback(flag=false){const x=new User();let cb=next;function set(){x.save=cb}function late(){cb=next}cb=replacement;if(flag)late();set();return x.save()}
export function localCallbackShadow(flag=false){const x=new User();let cb=next;function set(){const cb=replacement;x.save=cb}set();const a=x.save();cb=replacement;set();return a+x.save()}
export function shadowedTarget(flag=false){const x=new User();let cb=next;function set(){const v=cb;const next=replacement;x.save=v}set();const a=x.save();cb=replacement;set();return a+x.save()}
export function localCallbackAlias(flag=false){const x=new User();let cb=next;function set(){const alias=cb;x.save=alias}cb=replacement;set();return x.save()}
export function nestedCallbackAliases(flag=false){const x=new User();let cb=next;function set(){const a=cb;const b=a;x.save=b}set();const z=x.save();cb=replacement;set();return z+x.save()}
export function twoCapturedKeys(flag=false){const x=new User();let cb=next;function set(){const a=cb;x.change=a;x.save=cb}set();const z=x.change()+x.save();cb=replacement;set();return z+x.change()+x.save()}
export function interleavedStore(flag=false){const x=new User();let cb=next;function set(){x.save=cb}set();const a=x.save();cb=replacement;x.save=next;set();return a+x.save()}
export function conditionalSetter(flag=false){const x=new User();let cb=next;function set(){x.save=cb}set();cb=replacement;if(flag)set();return x.save()}
export async function beforePause(flag=false){const x=new User();let cb=next;async function set(){x.save=cb;await 0}set();cb=replacement;await 0;return x.save()}
export async function afterPause(flag=false){const x=new User();let cb=next;async function set(){await 0;x.save=cb}await set();const a=x.save();cb=replacement;await set();return a+x.save()}
export function firstStep(flag=false){const x=new User();let cb=next;function* set(){x.save=cb}set().next();const a=x.save();cb=replacement;set().next();return a+x.save()}
export function snapshotAfterWrite(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;set();cb=next;return x.save()}
export function branchWithPriorStore(flag=false){const x=new User();let cb=next;function set(){x.save=cb}x.save=next;if(flag)cb=replacement;set();return x.save()}
export function uncertainWithPriorStore(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;x.save=next;if(flag)cb=next;set();return x.save()}
export function conditionalThenKnown(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;x.save=next;if(flag)cb=next;set();const v=x.save();cb=replacement;set();return v+x.save()}
export function ambiguousAfterStore(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;if(flag)cb=next;x.save=next;set();return x.save()}
export function afterUncertainSetter(flag=false){const x=new User();let cb=next;function set(){x.save=cb}set();const v=x.save();cb=replacement;if(flag)set();return v+x.save()}
export function capturedBeforeDeclaration(flag=false){const x=new User();function set(){x.save=cb}let cb=next;set();const v=x.save();cb=replacement;set();return v+x.save()}
export function distinctCallbackValues(flag=false){const x=new User();let cb=next;let other=replacement;function set(){x.save=cb;x.change=other}set();const v=x.save()+x.change();cb=replacement;other=next;set();return v+x.save()+x.change()}
export function lastSetterWrite(flag=false){const x=new User();let cb=next;function set(){x.save=next;x.save=cb}set();const v=x.save();cb=replacement;set();return v+x.save()}
export function mutableVar(flag=false){const x=new User();var cb=next;function set(){x.save=cb}set();const v=x.save();cb=replacement;set();return v+x.save()}
export function redeclaredVar(flag=false){const x=new User();var cb=next;function set(){x.save=cb}set();const v=x.save();var cb=replacement;set();return v+x.save()}
export function conditionalInitializer(flag=false){const x=new User();let cb=flag?next:replacement;function set(){x.save=cb}set();const v=x.save();cb=next;set();return v+x.save()}
export function savedSource(flag=false){const x=new User();let al=next;const cb=al;al=replacement;function set(){x.save=cb}set();return x.save()}
export function savedReplacement(flag=false){const x=new User();let al=next;al=replacement;const cb=al;al=next;function set(){x.save=cb}set();return x.save()}
export function nestedMutable(flag=false){const x=new User();let alt=next;let cb=alt;alt=replacement;function set(){x.save=cb}set();const v=x.save();cb=alt;alt=next;set();return v+x.save()}
export function annotatedUpdate(flag=false){const x=new User();${annotated}function set(){x.save=cb}set();const v=x.save();cb=replacement;set();return v+x.save()}
export function annotatedAlias(flag=false){const x=new User();${annotated}function set(){const cap=cb;x.save=cap}set();const v=x.save();cb=replacement;set();return v+x.save()}
export function annotatedCondition(flag=false){const x=new User();${annotated}function set(){x.save=cb}x.save=next;if(flag)cb=replacement;set();return x.save()}
export function annotatedBefore(flag=false){const x=new User();function set(){x.save=cb}${annotated}set();const v=x.save();cb=replacement;set();return v+x.save()}
export function annotatedShadow(flag=false){const x=new User();${annotated}function set(){const replacement=next;x.save=cb}cb=replacement;set();return x.save()}
export function annotatedCopy(flag=false){const x=new User();${annotated}const store=cb;function set(){x.save=store}cb=replacement;set();return x.save()}
export function annotatedCapture(flag=false){const x=new User();${annotated}function set(){const y=x;y.save=cb}set();const z=x.save();cb=replacement;set();return z+x.save()}
export function intermediateAlias(flag=false){const x=new User();let cb=next;let alias=next;alias=replacement;cb=alias;alias=next;function set(){x.save=cb}set();return x.save()}
export function localUpdate(flag=false){const x=new User();function set(){let tmp=next;tmp=replacement;x.save=tmp}set();return x.save()}
export function throughCopy(flag=false){const x=new User();function set(){let tmp=next;tmp=replacement;const cb=tmp;x.save=cb}set();return x.save()}
export function insideUpdate(flag=false){const x=new User();let cb=next;function set(){let tmp=replacement;tmp=cb;x.save=tmp}set();const z=x.save();cb=replacement;set();return z+x.save()}
export function savedLocal(flag=false){const x=new User();let cb=next;let tmp=cb;cb=replacement;function set(){x.save=tmp}set();return x.save()}
export function twoCopies(flag=false){const x=new User();let cb=next;let one=cb;let two=one;cb=replacement;function set(){x.save=two}set();return x.save()}
export function localSelf(flag=false){const x=new User();function set(){let tmp=next;tmp=tmp;x.save=tmp}set();return x.save()}
export function localShadow(flag=false){const x=new User();function set(){const replacement=next;let tmp=next;tmp=replacement;x.save=tmp}set();return x.save()}
export function shadowedImport(flag=false){const x=new User();let cb=next;function set(){const replacement=next;let tmp=cb;x.save=tmp}cb=replacement;set();return x.save()}
export function afterLocalCopy(flag=false){const x=new User();function set(){let tmp=next;x.save=tmp;tmp=replacement}set();return x.save()}
export function branchUpdate(flag=false){const x=new User();function set(){let tmp=next;if(flag)tmp=replacement;x.save=tmp}set();return x.save()}
export function branchCopy(flag=false){const x=new User();let cb=next;if(flag)cb=replacement;let tmp=cb;cb=replacement;function set(){x.save=tmp}set();return x.save()}
export function keepsItself(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=cb;set();return x.save()}
export function copyBeforeLocalChange(flag=false){const x=new User();function set(){let tmp=next;let cb=tmp;tmp=replacement;x.save=cb}set();return x.save()}
export function distinctReads(flag=false){const x=new User();function set(){let tmp=next;x.save=tmp;tmp=replacement;x.change=tmp}set();return x.save()+x.change()}
export function localDeclared(flag=false){const x=new User();function set(){let cb;cb=next;x.save=cb}set();return x.save()}
export function localList(flag=false){const x=new User();let cb=next;function set(){let tmp=cb,tmp2=tmp;tmp2=replacement;x.save=tmp2}set();return x.save()}
export function storedLocal(flag=false){const x=new User();let cb;cb=next;const saved=cb;function set(){x.save=saved}set();cb=replacement;set();return x.save()}
export function blockCopy(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const next=replacement;cb=next}set();return x.save()}
export function shadowedTwice(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const next=replacement;cb=next}set();const z=x.save();{const replacement=next;cb=replacement}return z+x.save()}
export function blockAlias(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{let alias=replacement;cb=alias;alias=next}set();return x.save()}
export function insideBlock(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{cb=replacement}set();return x.save()}
export function blockBeforeUpdate(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const tmp=cb;cb=replacement;cb=tmp}set();return x.save()}
export function blockUnsafe(flag=false){const x=new User();let cb=next;function set(){x.save=cb}if(flag){const alias=replacement;cb=alias}set();return x.save()}
export function nestedCopy(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const next=replacement;cb=next;{const next=cb;cb=next}}set();return x.save()}
export function conditionalUpdate(flag=false){const x=new User();let cb=next;function set(){x.save=cb}if(flag){cb=replacement}else{cb=next}set();return x.save()}
export function twoDifferentCopies(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const same=replacement;cb=same}set();const z=x.save();{const same=next;cb=same}set();return z+x.save()}
export function scopeUnrelated(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{const q=1;set()}return x.save()}
export function scopeBeforeShadow(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const cb=replacement;set()}cb=replacement;set();return x.save()}
export function scopeAfterShadow(flag=false){const x=new User();let cb=next;function set(){x.save=cb}set();const a=x.save();cb=replacement;{const cb=next;set()}return a+x.save()}
export function scopeInsideOuter(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const cb=replacement;set();return x.save()}}
export function scopeFixed(flag=false){const x=new User();function set(){x.save=replacement}{const cb=next;set()}return x.save()}
export function scopeNestedShadow(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{const y=x;{const cb=next;set()}}return x.save()}
export function scopeBlockEntry(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const z=0;set();cb=replacement;set()}return x.save()}
export function scopeConditional(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;if(flag){const z=next;set()}return x.save()}
export function scopeNotRun(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;if(false){const z=next;set()}return x.save()}
export function scopeDefinite(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;if(true){const z=next;set()}return x.save()}
export function scopeBlockSetterShadow(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{const set=()=>x.change=next;set()}return x.save()+x.change()}
export function scopeRepeatedOuter(flag=false){const x=new User();let cb=next;function set(){x.save=cb}set();cb=replacement;{const z=0;set()}cb=next;set();return x.save()}
export function scopeCopyInside(flag=false){const x=new User();let cb=next;function set(){x.save=cb}let out=0;{const z=0;set();out=x.save()}cb=replacement;set();return out+x.save()}
export function scopeChangeInside(flag=false){const x=new User();let cb=next;function set(){x.save=cb}set();const a=x.save();{const replacement=next;cb=replacement;set()}return a+x.save()}
export function scopeLateOuter(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const z=0;set()}cb=replacement;set();return x.save()}
export function scopeSingleStatic(flag=false){const x=new User();let cb=next;function set(){x.save=cb}if(true){cb=replacement}set();return x.save()}
export function scopeBlockStatic(flag=false){const x=new User();let cb=next;function set(){x.save=cb}if(true){const other=replacement;cb=other}set();return x.save()}
export function scopeSkipsDead(flag=false){const x=new User();let cb=next;function set(){x.save=cb}if(false){const other=replacement;cb=other}set();return x.save()}
export function scopeBranchReset(flag=false){const x=new User();let cb=next;function set(){x.save=cb}if(true){cb=replacement}else{cb=next}set();return x.save()}
export function scopeBodyLoop(flag=false){const x=new User();let cb=next;function set(){x.save=cb}for(let i=0;i<Number(flag);i++){const z=next;set()}return x.save()}
export function sourceBlock(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{const replacement=next;set()}cb=next;return x.save()}
export function shadowFunction(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{function replacement(){return 4}set()}return x.save()}
export function shadowFunctionNext(flag=false){const x=new User();let cb=replacement;function set(){x.save=cb}cb=next;{function next(){return 4}set()}return x.save()}
export function shadowBinding(flag=false){const x=new User();let cb=replacement;function set(){x.save=cb}cb=next;{const next=()=>4;set()}return x.save()}
export function shadowLet(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{let replacement=()=>4;set()}return x.save()}
export function shadowAlias(flag=false){const x=new User();let cb=replacement;function set(){x.save=cb}cb=next;{const next=replacement;const alias=set;alias()}return x.save()}
export function shadowSetterAlias(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{function replacement(){return 4}const alias=set;alias()}return x.save()}
export function aliasInside(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{const alias=set;alias()}return x.save()}
export function aliasMaybe(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const alias=set;if(flag)alias()}return x.save()}
export function aliasChain(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const alias=set;const b=alias;b();cb=replacement;b()}return x.save()}
export function afterActive(flag=false){const x=new User();let cb=next;function set(){x.save=cb}{const x=new User();set()}cb=replacement;return x.save()}
export function twoObjects(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;let out=0;{const x=new User();set();out=x.save()}return out+x.save()}
export function innerReceiver(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{const x=new User();set();return x.save()}}
export function fixedInner(flag=false){const x=new User();function set(){x.save=replacement}{const x=new User();set();return x.save()}}
export function extraCall(flag=false){const x=new User();let cb=next;function set(){x.save=cb}cb=replacement;{const x=new User();set()}return x.save()}
export function cbSetterDirect(flag=false){const x=new User();let cb=next;function set(){cb=replacement;x.save=cb}set();return x.save()}
export function cbSetterRepeatAfter(flag=false){const x=new User();let cb=next;function set(){cb=replacement;x.save=cb}set();const t=x.save();cb=next;set();return t+x.save()}
export function cbSetterLocalAlias(flag=false){const x=new User();let cb=next;function set(){const current=replacement;cb=current;x.save=cb}set();return x.save()}
export function cbSetterMutableAlias(flag=false){const x=new User();let cb=next;function set(){let current=replacement;cb=current;current=next;x.save=cb}set();return x.save()}
export function cbSetterFixedAlias(flag=false){const x=new User();let cb=next;function set(){cb=replacement;const current=cb;cb=next;x.save=current}set();return x.save()}
export function cbSetterTwoWrites(flag=false){const x=new User();let cb=next;function set(){cb=replacement;cb=next;x.save=cb}set();return x.save()}
export function cbSetterOuterTwo(flag=false){const x=new User();let cb=next;let other=replacement;function set(){cb=other;x.save=cb}set();const t=x.save();other=next;set();return t+x.save()}
export function cbSetterUnknown(flag=false){const x=new User();let cb=next;function set(){if(flag)cb=replacement;x.save=cb}set();return x.save()}
export function cbSetterUnknownAfter(flag=false){const x=new User();let cb=next;function set(){cb=replacement;if(flag)cb=next;x.save=cb}set();return x.save()}
export function cbSetterOuterMaybe(flag=false){const x=new User();let cb=next;function set(){cb=replacement;x.save=cb}if(flag)set();return x.save()}
export function cbSetterOuterEarlier(flag=false){const x=new User();let cb=next;function set(){cb=replacement;x.save=cb}if(flag)cb=replacement;set();return x.save()}
export function cbSetterStored(flag=false){const x=new User();let cb=next;function set(){cb=replacement;x.save=cb;cb=next}set();return x.save()}
export function cbSetterShadow(flag=false){const x=new User();let cb=next;function set(){let replacement=next;cb=replacement;x.save=cb}set();return x.save()}
export function cbSetterInstalled(flag=false){const x=new User();let cb=next;function set(){cb=next;x.save=replacement}set();return x.save()}
export function cbSetterPair(flag=false){const x=new User();let cb=next;function set(){cb=replacement;x.change=cb;cb=next;x.save=cb}set();return x.change()+x.save()}
export function cbSetterAsyncStart(flag=false){const x=new User();let cb=next;async function set(){cb=replacement;x.save=cb}set();return x.save()}
export function cbSetterLocalCopy(flag=false){const x=new User();let cb=next;function set(){cb=replacement;let temp=cb;x.save=temp}set();return x.save()}
export function cbPriorWrittenOuter(flag=false){const x=new User();let cb=next;function set(){let tmp=cb;cb=replacement;x.save=tmp}set();const z=x.save();set();return z+x.save()}
export function cbPriorSelf(flag=false){const x=new User();let cb=next;function set(){cb=cb;x.save=cb}set();return x.save()}
export function cbPriorReadBefore(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}set();return x.save()}
export function cbPriorRepeatBefore(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}set();const t=x.save();set();return t+x.save()}
export function cbPriorClosure(flag=false){const x=new User();let cb=next;function set(){const old=cb;cb=replacement;x.save=old}cb=replacement;set();cb=next;return x.save()}
export function cbPriorFlip(flag=false){const x=new User();let cb=next;let alt=replacement;function set(){const t=cb;cb=alt;alt=t;x.save=cb}set();const n=x.save();set();return n+x.save()}
export function cbPriorSavedBefore(flag=false){const x=new User();let cb=next;function set(){const remembered=cb;cb=replacement;x.save=remembered}set();const t=x.save();cb=next;set();return t+x.save()}
export function cbPriorPossible(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}if(flag)set();set();return x.save()}
export function cbPriorAdjacent(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}set();set();return x.save()}
export function cbPriorLast(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}set();set();set();return x.save()}
export function cbPriorMaybe(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}if(flag)set();set();return x.save()}
export function cbPriorNever(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}if(false)set();set();return x.save()}
export function cbPriorNested(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}{const a=0;set()}set();return x.save()}
export function cbPriorNestedAfter(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}set();{const a=0;set()}return x.save()}
export function cbPriorReset(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}set();cb=next;set();return x.save()}
export function cbPriorResetIf(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}set();if(flag)cb=next;set();return x.save()}
export function cbPriorAliased(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}const alias=set;set();const n=x.save();alias();return n+x.save()}
export function cbPriorAlternated(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}const alias=set;alias();const n=x.save();set();return n+x.save()}
export function cbPriorConditionalAlias(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}const alias=set;if(flag)alias();set();return x.save()}
export function cbPriorLoop(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}for(let i=0;i<Number(flag);i++)set();set();return x.save()}
export function cbPriorTwiceIf(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}if(flag){set();set()}set();return x.save()}
export function cbPriorEscape(flag=false){const x=new User();let cb=next;function set(){x.save=cb;cb=replacement}const a=[set];if(flag)a[0]();set();return x.save()}
export function cbPriorCycle(flag=false){const x=new User();let cb=next;let other=replacement;function set(){const old=cb;cb=other;other=old;x.save=old}set();set();const r=x.save();set();return r+x.save()}
export function cbPriorPriorValue(flag=false){const x=new User();let cb=next;function set(){const prior=cb;cb=replacement;x.save=prior}set();return x.save()}
export function cbPriorBeforeAndAfter(flag=false){const x=new User();let cb=next;set();const n=x.save();function set(){x.save=cb;cb=replacement}set();return n+x.save()}
export function cbPriorTwoVariables(flag=false){const x=new User();let cb=next;let alt=replacement;function set(){x.save=cb;cb=alt}set();alt=next;set();return x.save()}
export function cbPriorCbConditional(flag=false){const x=new User();let cb=next;let alt=replacement;function set(){x.save=cb;cb=alt}if(flag)alt=next;set();set();return x.save()}`;
      const next = 'Function:user.js:next',
        replacement = 'Function:user.js:replacement';
      const cases: [string, (string | null)[]][] = [
        ['twoKeys', [next, replacement]],
        ['twoSites', [next, replacement]],
        ['alternating', [replacement, next]],
        ['copyFirst', [replacement, replacement]],
        ['copyLast', [replacement, replacement]],
        ['different', [next, replacement]],
        ['old', [next, replacement]],
        ['local', [next]],
        ['localTwice', [next]],
        ['branch', [null]],
        ['inBody', [replacement]],
        ['outside', [replacement]],
        ['shadow', [replacement]],
        ['shadowBack', [next]],
        ['tworeset', [replacement, next, replacement]],
        ['condition', [null]],
        ['indirect', [null]],
        ['first', [next, replacement]],
        ['prior', [next]],
        ['initial', [next, replacement]],
        ['second', [next, replacement]],
        ['secondQuick', ['Method:user.js:User.save#0', 'Method:user.js:User.change#0']],
        ['afterMaybe', ['Method:user.js:User.save#0']],
        ['branchLater', [null]],
        ['conditional', [null]],
        ['early', [next, 'Method:user.js:User.change#0']],
        ['late', ['Method:user.js:User.save#0', 'Method:user.js:User.change#0']],
        ['yieldMaybe', ['Method:user.js:User.save#0']],
        ['yieldFirst', [next, replacement]],
        ['awaitValue', [next, 'Method:user.js:User.change#0']],
        ['unstarted', ['Method:user.js:User.save#0']],
        ['yieldValue', [next, 'Method:user.js:User.change#0']],
        ['guarded', [null]],
        ['wrapped', [next]],
        ['pending', [null]],
        ['awaitTwice', [replacement]],
        ['setterResult', [next]],
        ['setterResultSync', ['Method:user.js:User.save#0']],
        ['unawaited', ['Method:user.js:User.save#0']],
        ['replacedBefore', [next]],
        ['mixedWrites', [replacement, next]],
        ['asyncLocal', [next, 'Method:user.js:User.change#0']],
        ['awaitComments', [next]],
        ['callThen', [next]],
        ['callWrapped', [next]],
        ['maybeEarlyReturn', [null]],
        ['yieldUnknown', [null]],
        ['instant', [next]],
        ['awaitGen', [next, replacement]],
        ['oneAgain', [next]],
        ['beforeWaiting', [next]],
        ['snapshotBeforeWrite', [next]],
        ['latestCallback', [replacement]],
        ['consecutiveSetters', [next, replacement]],
        ['readEachVersion', [next, replacement]],
        ['threeCallbackValues', [next, replacement, next]],
        ['conditionalValue', [next, replacement, null]],
        ['conditionalWrite', [null]],
        ['uncertainSecondWrite', [null]],
        ['finalDirectWrite', [next]],
        ['laterConditionalWrite', [replacement]],
        ['deferredCallback', [null]],
        ['localCallbackShadow', [replacement, replacement]],
        ['shadowedTarget', [next, replacement]],
        ['localCallbackAlias', [replacement]],
        ['nestedCallbackAliases', [next, replacement]],
        ['twoCapturedKeys', [next, next, replacement, replacement]],
        ['interleavedStore', [next, replacement]],
        ['conditionalSetter', [null]],
        ['beforePause', [next]],
        ['afterPause', [next, replacement]],
        ['firstStep', [next, replacement]],
        ['snapshotAfterWrite', [replacement]],
        ['branchWithPriorStore', [null]],
        ['uncertainWithPriorStore', [null]],
        ['conditionalThenKnown', [null, replacement]],
        ['ambiguousAfterStore', [null]],
        ['afterUncertainSetter', [next, null]],
        ['capturedBeforeDeclaration', [next, replacement]],
        ['distinctCallbackValues', [next, replacement, replacement, next]],
        ['lastSetterWrite', [next, replacement]],
        ['mutableVar', [next, replacement]],
        ['redeclaredVar', [next, replacement]],
        ['conditionalInitializer', [null, next]],
        ['savedSource', [next]],
        ['savedReplacement', [replacement]],
        ['nestedMutable', [next, replacement]],
        ['annotatedUpdate', [next, replacement]],
        ['annotatedAlias', [next, replacement]],
        ['annotatedCondition', [null]],
        ['annotatedBefore', [next, replacement]],
        ['annotatedShadow', [replacement]],
        ['annotatedCopy', [next]],
        ['annotatedCapture', [next, replacement]],
        ['intermediateAlias', [replacement]],
        ['localUpdate', [replacement]],
        ['throughCopy', [replacement]],
        ['insideUpdate', [next, replacement]],
        ['savedLocal', [next]],
        ['twoCopies', [next]],
        ['localSelf', [next]],
        ['localShadow', [next]],
        ['shadowedImport', [replacement]],
        ['afterLocalCopy', [next]],
        ['branchUpdate', [null]],
        ['branchCopy', [null]],
        ['keepsItself', [next]],
        ['copyBeforeLocalChange', [next]],
        ['distinctReads', [next, replacement]],
        ['localDeclared', [next]],
        ['localList', [replacement]],
        ['storedLocal', [next]],
        ['blockCopy', [replacement]],
        ['shadowedTwice', [replacement, replacement]],
        ['blockAlias', [replacement]],
        ['insideBlock', [replacement]],
        ['blockBeforeUpdate', [next]],
        ['blockUnsafe', [null]],
        ['nestedCopy', [replacement]],
        ['conditionalUpdate', [null]],
        ['twoDifferentCopies', [replacement, next]],
        ['scopeUnrelated', [replacement]],
        ['scopeBeforeShadow', [replacement]],
        ['scopeAfterShadow', [next, replacement]],
        ['scopeInsideOuter', [next]],
        ['scopeFixed', [replacement]],
        ['scopeNestedShadow', [replacement]],
        ['scopeBlockEntry', [replacement]],
        ['scopeConditional', [null]],
        ['scopeNotRun', ['Method:user.js:User.save#0']],
        ['scopeDefinite', [replacement]],
        ['scopeBlockSetterShadow', ['Method:user.js:User.save#0', next]],
        ['scopeRepeatedOuter', [next]],
        ['scopeCopyInside', [next, replacement]],
        ['scopeChangeInside', [next, next]],
        ['scopeLateOuter', [replacement]],
        ['scopeSingleStatic', [replacement]],
        ['scopeBlockStatic', [replacement]],
        ['scopeSkipsDead', [next]],
        ['scopeBranchReset', [replacement]],
        ['scopeBodyLoop', [null]],
        ['sourceBlock', [replacement]],
        ['shadowFunction', [replacement]],
        ['shadowFunctionNext', [next]],
        ['shadowBinding', [next]],
        ['shadowLet', [replacement]],
        ['shadowAlias', [next]],
        ['shadowSetterAlias', [replacement]],
        ['aliasInside', [replacement]],
        ['aliasMaybe', [null]],
        ['aliasChain', [replacement]],
        ['afterActive', [next]],
        ['twoObjects', ['Method:user.js:User.save#0', replacement]],
        ['innerReceiver', ['Method:user.js:User.save#0']],
        ['fixedInner', ['Method:user.js:User.save#0']],
        ['extraCall', [replacement]],
        ['cbSetterDirect', [replacement]],
        ['cbSetterRepeatAfter', [replacement, replacement]],
        ['cbSetterLocalAlias', [replacement]],
        ['cbSetterMutableAlias', [replacement]],
        ['cbSetterFixedAlias', [replacement]],
        ['cbSetterTwoWrites', [next]],
        ['cbSetterOuterTwo', [replacement, next]],
        ['cbSetterUnknown', [null]],
        ['cbSetterUnknownAfter', [null]],
        ['cbSetterOuterMaybe', [null]],
        ['cbSetterOuterEarlier', [replacement]],
        ['cbSetterStored', [replacement]],
        ['cbSetterShadow', [next]],
        ['cbSetterInstalled', [replacement]],
        ['cbSetterPair', [replacement, next]],
        ['cbSetterAsyncStart', [replacement]],
        ['cbSetterLocalCopy', [replacement]],
        ['cbPriorWrittenOuter', [next, replacement]],
        ['cbPriorSelf', [next]],
        ['cbPriorReadBefore', [next]],
        ['cbPriorRepeatBefore', [next, replacement]],
        ['cbPriorClosure', [replacement]],
        ['cbPriorFlip', [replacement, next]],
        ['cbPriorSavedBefore', [next, next]],
        ['cbPriorPossible', [null]],
        ['cbPriorAdjacent', [replacement]],
        ['cbPriorLast', [replacement]],
        ['cbPriorMaybe', [null]],
        ['cbPriorNever', [next]],
        ['cbPriorNested', [replacement]],
        ['cbPriorNestedAfter', [replacement]],
        ['cbPriorReset', [next]],
        ['cbPriorResetIf', [null]],
        ['cbPriorAliased', [next, replacement]],
        ['cbPriorAlternated', [next, replacement]],
        ['cbPriorConditionalAlias', [null]],
        ['cbPriorLoop', [null]],
        ['cbPriorTwiceIf', [null]],
        ['cbPriorEscape', [null]],
        ['cbPriorCycle', [replacement, next]],
        ['cbPriorPriorValue', [next]],
        ['cbPriorBeforeAndAfter', [next, replacement]],
        ['cbPriorTwoVariables', [replacement]],
        ['cbPriorCbConditional', [null]],
      ];
      const rows = source.split('\n');
      const edges: string[] = [],
        ids: string[] = [],
        signatures: string[][] = [];
      const settersWithAliases = new Set<string>();
      for (const [i, [name, targets]] of cases.entries()) {
        const caller = 'Function:' + file + ':' + name;
        const row = rows[i + 1];
        const expected = expectedSetterCalls(caller, name, row, i + 1);
        edges.push(caller + ' -> Class:user.js:User', ...expected.edges);
        ids.push(...expected.ids);
        if (expected.ids.length) settersWithAliases.add(expected.setter);
        const calls = [...row.matchAll(/[xy]\.(save|change)\(\)/g)];
        assert.equal(calls.length, targets.length);
        for (const [j, match] of calls.entries()) {
          const start = i + 2 + ':' + match.index,
            end = i + 2 + ':' + (match.index + match[0].length);
          signatures.push([start, end, match[1] === 'change' ? 'user.js#1:20' : 'user.js#1:39']);
          const target = targets[j];
          if (!target) continue;
          edges.push(caller + ' -> ' + target);
          ids.push('rel:CALLS:' + caller + '->' + target + ':' + start + ':' + end);
        }
      }
      await assertCachedCalls(
        { [file]: source, 'user.js': library, 'decoy.js': library },
        edges,
        ({ graph, repoPath, usedWorkerPool }) => {
          const actual = [...graph.iterRelationshipsByType('CALLS')].filter(
            (edge) =>
              edge.targetId.startsWith('Function:user.js:') ||
              edge.targetId.startsWith('Method:user.js:') ||
              settersWithAliases.has(edge.targetId),
          );
          assert.deepEqual(actual.map((edge) => edge.id).sort(), [...ids].sort());
          if (usedWorkerPool) return;
          const declared = declaredCalls(repoPath).CALLS.sites.filter(
            (site) =>
              site.file === file &&
              (site.target === 'user.js#1:20' || site.target === 'user.js#1:39'),
          );
          assert.deepEqual(
            declared.map((site) => [site.start, site.end, site.target]),
            signatures,
          );
        },
      );
    },
  );

  test('orders adjacent reads of one captured method in ' + file, async () => {
    const library = `export class User { save(){return 1} }
export function next(){return 2}
export function replacement(){return 3}`;
    const source = `import {User,next,replacement} from './user.js';
export function before(){const x=new User();const f=()=>x.save();const sum=f()+f();x.save=next;return sum}
export function after(){const x=new User();const f=()=>x.save();x.save=next;const sum=f()+f();(x.save=replacement);return sum}
export function copied(){const x=new User();const f=()=>x.save();const g=f;x.save=next;return f()+g()}
export function branches(flag=false){const x=new User();const f=()=>x.save();x.save=next;return flag?f():f()}
export function across(){const x=new User();const f=()=>x.save();x.save=next;return f()+(x.save=replacement,f())}
export function indirect(){const x=new User();const f=()=>x.save();const y=x;const a=f();y.save=next;return a+f()}`;
    const names = ['before', 'after', 'copied', 'branches', 'across', 'indirect'];
    const rows = source.split('\n');
    const edges: string[] = [],
      expected: string[] = [],
      declared: string[][] = [];
    for (const [i, name] of names.entries()) {
      const row = rows[i + 1],
        start = row.indexOf('x.save()');
      const caller = 'Function:' + file + ':' + name;
      const reader = caller + '.f@' + (i + 1) + ':' + row.indexOf('const f');
      const call = caller + ' -> ' + reader;
      edges.push(caller + ' -> Class:user.js:User', call, call);
      const site = [i + 2 + ':' + start, i + 2 + ':' + (start + 8)];
      declared.push(site);
      if (name === 'across' || name === 'indirect') continue;
      const target = name === 'before' ? 'Method:user.js:User.save#0' : 'Function:user.js:next';
      edges.push(reader + ' -> ' + target);
      expected.push('rel:CALLS:' + reader + '->' + target + ':' + site.join(':'));
    }
    await assertCachedCalls(
      { [file]: source, 'user.js': library, 'decoy.js': library },
      edges,
      ({ repoPath, graph, usedWorkerPool }) => {
        const reads = [...graph.iterRelationshipsByType('CALLS')].filter((edge) =>
          edge.sourceId.includes('.f@'),
        );
        assert.deepEqual(reads.map((edge) => edge.id).sort(), [...expected].sort());
        if (usedWorkerPool) return;
        assert.deepEqual(
          declaredCalls(repoPath)
            .CALLS.sites.filter((site) => site.file === file && site.target === 'user.js#1:20')
            .map((site) => [site.start, site.end]),
          declared,
        );
      },
    );
  });

  test(
    'keeps only unique method targets across loop iterations and computed writes in ' + file,
    async () => {
      const library = `export class User { save(){return 1} change(){return 0} }
export function next(){return 2}
export function replacement(){return 3}
export function decoy(){return 4}`;
      // Each row has one read. A shared source site can see different
      // functions on consecutive iterations, including inside an arrow.
      const cases = [
        ['direct', 'for(let i=0;i<2;i++){sum+=x.save();x.save=replacement}'],
        ['written', 'for(let i=0;i<2;i++){x.save=replacement;sum+=x.save()}', 'replacement'],
        [
          'branchRead',
          'for(let i=0;i<2;i++){if(flag){x.save=replacement;sum+=x.save()}}',
          'replacement',
        ],
        ['branchExit', 'for(let i=0;i<2;i++){if(flag){x.save=replacement;}sum+=x.save()}'],
        ['blockRead', 'for(let i=0;i<2;i++){{x.save=replacement;}sum+=x.save()}', 'replacement'],
        ['forInitializer', 'for(let n=x.save();n>1;n--){x.save=replacement;}', 'next'],
        ['forOfSource', 'for(const n of [x.save()]){x.save=replacement;}', 'next'],
        ['forInSource', 'for(const k in {a:x.save()}){x.save=replacement;}', 'next'],
        ['propertyValue', 'const o={x:0,value:x.save()};x.save=replacement;sum=o.value', 'next'],
        ['computedKey', 'x.save=replacement;sum={[x.save()]:1}[3]', 'replacement'],
        ['maybeChanged', 'if(flag)x.save=replacement;sum=({v:x.save()}).v'],
        ['forInAlias', 'const y=x;for(const k in {a:x.save()}){y.save=replacement;}', 'next'],
        ['inactiveBody', 'for(;false;){x.save=replacement;}sum=x.save()', 'next'],
        ['inactiveWhile', 'while(false){x.save=replacement;}sum=x.save()', 'next'],
        ['inactiveIf', 'if(false){x.save=replacement;}sum=x.save()', 'next'],
        ['unchanged', 'if(flag)x.save=next;sum=x.save()', 'next'],
        ['sameInBlock', 'if(flag){x.save=next}sum=x.save()', 'next'],
        ['fallback', 'x.save=x.save||replacement;sum=x.save()', 'next'],
        ['nullish', 'x.save=x.save??replacement;sum=x.save()', 'next'],
        ['retained', 'const copy=x;x.save=copy.save||replacement;sum=x.save()', 'next'],
        ['nestedFallback', 'x.save=(void flag,x.save||replacement);sum=x.save()', 'next'],
        ['priorReplacement', 'x.save=replacement;x.save=x.save??next;sum=x.save()', 'replacement'],
        ['interleaved', 'x.save=(x.save=replacement,x.save||next);sum=x.save()', 'replacement'],
        [
          'repeatedFallback',
          'x.save=x.save||replacement;x.save=x.save??replacement;sum=x.save()',
          'next',
        ],
        ['laterWrite', 'x.save=x.save||replacement;x.save=replacement;sum=x.save()', 'replacement'],
        ['fallbackCompound', 'x.save ||= replacement;sum=x.save()', 'next'],
        ['fallbackIndexed', 'x["save"] ||= replacement;sum=x.save()', 'next'],
        ['fallbackNullCompound', 'x.save ??= replacement;sum=x.save()', 'next'],
        ['fallbackBoth', 'x.save=(flag?x.save:x.save)||replacement;sum=x.save()', 'next'],
        ['fallbackGuard', 'x.save||(x.save=replacement);sum=x.save()', 'next'],
        ['fallbackAliasGuard', 'const copy=x;copy.save??(x.save=replacement);sum=x.save()', 'next'],
        [
          'fallbackStale',
          'const saved=x.save;x.save=replacement;x.save=saved??replacement;sum=x.save()',
          'next',
        ],
        [
          'fallbackConditional',
          'if(flag)x.save=replacement;x.save=x.save||replacement;sum=x.save()',
        ],
        [
          'fallbackDistinct',
          'const b=new User();b.save=replacement;b.save||(x.save=replacement);sum=x.save()',
          'next',
        ],
        ['fallbackChanged', 'x.save &&= replacement;sum=x.save()', 'replacement'],
        [
          'fallbackFromOther',
          'x.change=replacement;x.save=x.change||next;sum=x.save()',
          'replacement',
        ],
        ['fallbackAfterAnd', 'x.save&&(x.save=replacement);sum=x.save()', 'replacement'],
        [
          'fallbackAfterCopy',
          'const saved=x.save;x.save=replacement;saved||(x.save=next);sum=x.save()',
          'replacement',
        ],
        [
          'fallbackReassigned',
          'let saved=x.save;saved=replacement;x.save=saved||next;sum=x.save()',
          'replacement',
        ],
        [
          'fallbackReassignedTwice',
          'let saved=next;saved=replacement;x.save=saved||next;x.save=x.save??next;sum=x.save()',
          'replacement',
        ],
        [
          'fallbackMaybeReassigned',
          'let saved=x.save;if(flag)saved=replacement;x.save=saved||next;sum=x.save()',
          ['next', 'replacement'],
        ],
        ['fallbackImport', 'x.save=replacement||decoy;sum=x.save()', 'replacement'],
        [
          'fallbackImportAlias',
          'const saved=replacement;x.save=saved??decoy;sum=x.save()',
          'replacement',
        ],
        [
          'fallbackShadowedWrite',
          'let v=x.save;{const next=replacement;v=next}x.save=v||decoy;sum=x.save()',
          'replacement',
        ],
        [
          'fallbackOuterRead',
          'const v=x.save;{const next=replacement;x.save=v||decoy}sum=x.save()',
          'next',
        ],
        ['fallbackIndexedCopy', "const k='save';let v=x[k];x.save=v||decoy;sum=x.save()", 'next'],
        [
          'fallbackUnpacked',
          'let v=x.save;[v]=[replacement];x.save=v||decoy;sum=x.save()',
          'replacement',
        ],
        ['fallbackMutable', 'let v=x.save;v ??= replacement;x.save=v||decoy;sum=x.save()', 'next'],
        [
          'fallbackArms',
          'x.save=(flag?next:replacement)||decoy;sum=x.save()',
          ['next', 'replacement'],
        ],
        [
          'fallbackEitherBranch',
          'let v=x.save;if(flag)v=replacement;else v=next;x.save=v??decoy;sum=x.save()',
          ['next', 'replacement'],
        ],
        [
          'fallbackStoredChoice',
          'let v=x.save;const saved=flag?v:replacement;v=decoy;x.save=saved||decoy;sum=x.save()',
          ['next', 'replacement'],
        ],
        [
          'fallbackCopiedBeforeWrite',
          'let saved=x.save;x.save=saved||decoy;saved=replacement;saved=decoy;sum=x.save()',
          'next',
        ],
        [
          'fallbackSavedChoice',
          'const saved=flag?x.save:replacement;x.save=saved??decoy;sum=x.save()',
          ['next', 'replacement'],
        ],
        [
          'fallbackSavedCopy',
          'let v=x.save;if(flag)v=replacement;const saved=v;x.save=saved||decoy;sum=x.save()',
          ['next', 'replacement'],
        ],
        [
          'fallbackSavedDefault',
          'let v=flag?next:undefined;if(!v)v=replacement;x.save=v??decoy;sum=x.save()',
          ['next', 'replacement'],
        ],
        [
          'fallbackMaybeEmpty',
          'let v=flag?replacement:undefined;x.save=v||next;sum=x.save()',
          ['next', 'replacement'],
        ],
        [
          'fallbackCorrelated',
          'let v=flag?x.save:undefined;if(flag)v=replacement;x.save=v||decoy;sum=x.save()',
        ],
        [
          'fallbackSavedClosure',
          'let v=x.save;function set(){v=replacement}if(flag)set();x.save=v||decoy;sum=x.save()',
        ],
        [
          'fallbackShadow',
          'const saved=x.save;{const saved=replacement;x.save=saved??next};sum=x.save()',
          'replacement',
        ],
        [
          'fallbackDescriptor',
          "Object.defineProperty(x,'save',{value:flag?next:replacement,writable:true});x.save ||= next;sum=x.save()",
        ],
        ['fallbackSame', 'x.save=flag?next:x.save;x.save=x.save||replacement;sum=x.save()', 'next'],
        ['fallbackNested', 'x.save=(x.save=next)||replacement;sum=x.save()', 'next'],
        ['fallbackChain', 'x.save=x.save||next||replacement;sum=x.save()', 'next'],
        ['sameTest', 'if(flag)x.save=flag?next:replacement;sum=x.save()', 'next'],
        ['oppositeTest', 'if(!flag){x.save=flag?replacement:next}sum=x.save()', 'next'],
        ['sameTestNegated', 'if(flag)x.save=!flag?replacement:next;sum=x.save()', 'next'],
        ['changedTest', 'if(flag){flag=false;x.save=flag?next:replacement}sum=x.save()'],
        ['otherTest', 'if(flag)x.save=sum?next:replacement;sum=x.save()'],
        ['changedArm', 'if(flag)x.save=flag?replacement:next;sum=x.save()'],
        ['conditionalWrite', 'if(flag)x.save=(flag=false)?next:replacement;sum=x.save()'],
        [
          'stableCopy',
          'x.save=replacement;const copy=x;if(flag)x.save=replacement;sum=x.save()',
          'replacement',
        ],
        [
          'stableVar',
          'x.save=replacement;var copy=x;if(flag)x.save=replacement;sum=x.save()',
          'replacement',
        ],
        ['unstableVar', 'var f=next;x.save=f;var f=replacement;if(flag)x.save=f;sum=x.save()'],
        [
          'twoBlocks',
          'if(flag){x.save=replacement}else{x.save=replacement}sum=x.save()',
          'replacement',
        ],
        [
          'identical',
          'if(flag)x.save=replacement;else x.save=replacement;sum=x.save()',
          'replacement',
        ],
        ['identicalKey', 'if(flag)x["save"]=next;sum=x.save()', 'next'],
        ['unchangedLogical', 'flag&&(x.save=next);sum=x.save()', 'next'],
        ['different', 'if(flag)x.save=next;else x.save=replacement;sum=x.save()'],
        ['hiddenSource', 'if(flag){const next=replacement;x.save=next}sum=x.save()'],
        ['changedSource', 'let f=next;x.save=f;f=replacement;if(flag)x.save=f;sum=x.save()'],
        ['guardWrites', 'let f=next;x.save=f;if((f=replacement,flag))x.save=f;sum=x.save()'],
        ['inactiveChoice', 'if(false)x.save=flag?next:replacement;sum=x.save()', 'next'],
        ['nestedOrder', 'sum=({write:x.save=replacement,v:x.save()}).v', 'replacement'],
        ['skipRight', 'false&&(x.save=replacement);sum=x.save()', 'next'],
        ['lastOperand', 'x.save=(void flag,replacement);sum=x.save()', 'replacement'],
        ['commented', 'x.save=(void flag,replacement /* active */);sum=x.save()', 'replacement'],
        ['nestedResult', 'x.save=(x.save=next,replacement);sum=x.save()', 'replacement'],
        ['lastWrite', 'x.save=(x.save=replacement,next);sum=x.save()', 'next'],
        ['sameKey', 'x.save=(x.save=replacement);sum=x.save()', 'replacement'],
        ['during', 'x.save=(x.save=replacement,sum=x.save(),next)', 'replacement'],
        ['earliest', 'x.save=(sum=x.save(),x.save=replacement,next)', 'next'],
        ['innerAlias', 'const y=x;x.save=(y.save=replacement,next);sum=x.save()', 'next'],
        ['outerAlias', 'const y=x;y.save=(x.save=next,replacement);sum=x.save()', 'replacement'],
        ['nestedConditional', 'if(flag)x.save=(x.save=next,replacement);sum=x.save()'],
        ['lastShadow', '{const replacement=next;x.save=(void 1,replacement)}sum=x.save()', 'next'],
        ['lastCopy', 'let f=next;x.save=(f=replacement,f);sum=x.save()', 'replacement'],
        ['lastMaybe', 'if(flag)x.save=(void 0,replacement);sum=x.save()'],
        ['runRight', 'true&&(x.save=replacement);sum=x.save()', 'replacement'],
        ['skipNullish', 'const a=(flag?next:null)??(x.save=replacement);sum=x.save()'],
        ['picked', 'const a=true?(x.save=replacement):next;sum=x.save()', 'replacement'],
        ['testFirst', 'const a=(x.save=replacement)===replacement?x.save():0;sum=a', 'replacement'],
        ['ordered', 'sum=(x.save=replacement).length+x.save()', 'replacement'],
        ['unpicked', 'const a=flag?(x.save=replacement):next;sum=x.save()'],
        [
          'deduplicated',
          'let y=x;const z=new User();' +
            'if(flag)y=z;'.repeat(24) +
            'y.save=replacement;'.repeat(24) +
            'sum=x.save()',
        ],
        ['nestedAfter', 'sum=({v:x.save(),write:x.save=replacement}).v', 'next'],
        ['nestedMaybe', 'const o={change:flag&&(x.save=replacement)};sum=x.save()'],
        ['firstPass', 'do{x.save=replacement;}while(false);sum=x.save()', 'replacement'],
        ['escape', 'do{if(flag)break;x.save=replacement;}while(false);sum=x.save()'],
        [
          'restored',
          'let y=x;if(flag)y=new User();y.save=next;y=x;y.save=replacement;sum=x.save()',
          'replacement',
        ],
        [
          'newOwner',
          'let y=new User();y=x;y.save=replacement;y=new User();y.save=next;sum=x.save()',
          'replacement',
        ],
        [
          'unknownOwner',
          'let y=x;y=x;y.save=replacement;if(flag)y=new User();y.save=next;sum=x.save()',
        ],
        [
          'earlierCopy',
          'let y=x;y=x;const z=y;y=new User();y.save=next;z.save=replacement;sum=x.save()',
          'replacement',
        ],
        ['skipped', 'for(;flag;){x.save=replacement;break}sum=x.save()'],
        ['changed', 'let y=x;if(flag)y=new User();y.save=replacement;sum=x.save()'],
        ['prior', 'let y=new User();y=x;if(flag)y=new User();y.save=replacement;sum=x.save()'],
        [
          'captured',
          'let y=x;const z=y;y=new User();z.save=replacement;sum=x.save()',
          'replacement',
        ],
        ['reassigned', 'var y=x;y=new User();y.save=replacement;sum=x.save()', 'next'],
        [
          'mutableCopy',
          'var y=x;var z=y;y=new User();z.save=replacement;sum=x.save()',
          'replacement',
        ],
        [
          'bothArms',
          'let y=new User();if(flag)y=x;else y=x;y.save=replacement;sum=x.save()',
          'replacement',
        ],
        [
          'shadow',
          'let y=new User();{const x=new User();y=x;}y.save=replacement;sum=x.save()',
          'next',
        ],
        [
          'localAlias',
          'let y=new User();{const local=x;y=local;}y.save=replacement;sum=x.save()',
          'replacement',
        ],
        ['throughBlock', 'var y=new User();{if(flag)y=x;}y.save=replacement;sum=x.save()'],
        ['savedChoice', 'const u=flag?x:new User();let y=u;y.save=replacement;sum=x.save()'],
        ['logicalChoice', 'const u=flag&&x||new User();let y=u;y.save=replacement;sum=x.save()'],
        ['wrapped', 'let y=(x);if(flag)y=new User();y.save=replacement;sum=x.save()'],
        ['sequence', 'let y=(void 0,x);y.save=replacement;sum=x.save()', 'replacement'],
        ['tupleCopy', 'let y=new User();[y]=[x];y.save=replacement;sum=x.save()', 'replacement'],
        ['tupleReset', 'let y=x;[y]=[new User()];y.save=replacement;sum=x.save()', 'next'],
        [
          'loopSource',
          'let y=new User();for(y of flag?[x]:[]){void y}y.save=replacement;sum=x.save()',
        ],
        [
          'loopTarget',
          'let y=x;for(y of flag?[new User()]:[]){void y}y.save=replacement;sum=x.save()',
        ],
        [
          'nextIteration',
          'let y=new User();for(let i=0;i<(flag?2:1);i++){y.save=replacement;y=x}sum=x.save()',
        ],
        [
          'earlier',
          'let y=x;if(flag)y=new User();set();sum=x.save();function set(){y.save=replacement}',
        ],
        [
          'laterCall',
          'let y=x;if(flag)y=new User();function set(){y.save=replacement}sum=x.save();set()',
          'next',
        ],
        [
          'savedCallback',
          'let y=x;let cb=replacement;function set(){y.save=cb}set();cb=next;y=new User();sum=x.save()',
          'replacement',
        ],
        ['unread', 'var y=x;function set(){y.save=replacement}sum=x.save()', 'next'],
        ['dynamic', "for(let i=0;i<2;i++){sum+=x.save();x[flag?'save':'change']=replacement}"],
        ['copied', 'const y=x;for(const i of [0,1]){sum+=x.save();y.save=replacement}'],
        [
          'choice',
          'const y=flag?x:new User();for(let i=0;i<2;i++){sum+=x.save();y.save=replacement}',
        ],
        ['nested', 'const z=new User();const y=flag?z:(flag?z:x);y.save=replacement;sum=x.save()'],
        ['fresh', "x[flag?'save':'change']=replacement;sum=x.save()"],
        [
          'renewed',
          "const k=flag?'change':'save';x[k]=replacement;x.save=next;x[k]=replacement;sum=x.save()",
        ],
        ['held', 'const f=()=>x.save();let i=0;while(i++<2){sum+=f();x.save=replacement}'],
        [
          'setter',
          'const f=()=>x.save();function set(){x.save=replacement}for(let i=0;i<2;i++){sum+=f();set()}',
        ],
        ['once', 'const f=()=>x.save();do{sum+=f();x.save=replacement}while(false)', 'next'],
        ['last', 'for(let i=0;i<2;i++){sum+=x.save();x.save=replacement;break}', 'next'],
        [
          'other',
          'const f=()=>x.save();for(let i=0;i<2;i++){sum+=f();x.change=replacement}',
          'next',
        ],
        ['before', 'sum=x.save();for(let i=0;i<2;i++){x.save=replacement}', 'next'],
        ['later', "x[flag?'save':'change']=replacement;x.save=next;sum=x.save()", 'next'],
        ['selected', "x[false?'change':'save']=replacement;sum=x.save()", 'replacement'],
        ['inactive', "const k=flag?'save':'change';if(false)x[k]=replacement;sum=x.save()", 'next'],
      ] as const;
      const source = ["import {User,next,replacement,decoy} from './user.js';"];
      const edges: string[] = [],
        expected: string[] = [],
        declared: string[][] = [];
      for (const [name, body, target] of cases) {
        const initial = name === 'fresh' ? '' : 'x.save=next;';
        const line = source.length;
        const row =
          'export function ' +
          name +
          '(flag=false){const x=new User();' +
          initial +
          'let sum=0;' +
          body +
          ';return sum}';
        source.push(row);
        const caller = 'Function:' + file + ':' + name;
        edges.push(caller + ' -> Class:user.js:User');
        const read = row.indexOf('const f');
        const owner = read < 0 ? caller : caller + '.f@' + line + ':' + read;
        if (read >= 0) edges.push(caller + ' -> ' + owner);
        if (row.includes('function set()') && name !== 'unread')
          edges.push(
            caller + ' -> ' + caller + '.set@' + line + ':' + row.indexOf('function set()'),
          );
        const start = row.indexOf('x.save()');
        const span = [line + 1 + ':' + start, line + 1 + ':' + (start + 8)];
        declared.push(span);
        if (!target) continue;
        for (const selected of [target].flat()) {
          edges.push(owner + ' -> Function:user.js:' + selected);
          expected.push(
            'rel:CALLS:' + owner + '->Function:user.js:' + selected + ':' + span.join(':'),
          );
        }
      }
      await assertCachedCalls(
        { [file]: source.join('\n'), 'user.js': library, 'decoy.js': library },
        edges,
        ({ repoPath, graph, usedWorkerPool }) => {
          const calls = [...graph.iterRelationshipsByType('CALLS')].filter((e) =>
            e.targetId.startsWith('Function:user.js:'),
          );
          assert.deepEqual(calls.map((e) => e.id).sort(), [...expected].sort());
          if (!usedWorkerPool)
            assert.deepEqual(
              declaredCalls(repoPath)
                .CALLS.sites.filter((s) => s.file === file && s.target === 'user.js#1:20')
                .map((s) => [s.start, s.end]),
              declared,
            );
        },
      );
    },
  );

  test(
    'checks the lexical initializer of a local class before a logical write in ' + file,
    async () => {
      const source = `function initial() {}
function next() {}
export function direct() {
  class Local { save = initial }
  const item = new Local();
  item.save &&= next;
  return item.save();
}
export function copied() {
  const saved = initial;
  class Base { save = saved }
  class Child extends Base {}
  const item = new Child();
  item.save &&= next;
  item.save ||= initial;
  return item.save();
}
export function hidden(initial = undefined) {
  class Hidden { save = initial }
  const item = new Hidden();
  item.save &&= next;
  return item.save();
}`;
      const fn = 'Function:' + file + ':';
      const cls = 'Class:' + file + ':';
      await assertCachedCalls(
        { [file]: source },
        [
          fn + 'direct -> ' + cls + 'Local',
          fn + 'direct -> ' + fn + 'next',
          fn + 'copied -> ' + cls + 'Child',
          fn + 'copied -> ' + fn + 'next',
          fn + 'hidden -> ' + cls + 'Hidden',
          fn + 'hidden -> Property:' + file + ':Hidden.save',
        ],
        ({ graph }) => {
          assert.ok(
            graph.getNode(fn + 'initial'),
            'the shadowed module function must still be indexed',
          );
        },
      );
    },
  );

  test('checks the initialized field before a logical write in ' + file, async () => {
    const lib = file === 'app.js' ? 'user.js' : 'user.ts';
    const library = `export function initial(){return 1}
export function next(){return 2}
export function decoy(){return 3}
export class Field { save=initial }
export class Child extends Field {}
export class Inline { save=()=>1 }
export class Extra { save=initial; spare=decoy }
export class Static { static save=decoy; save=initial }
export class Explicit { save=()=>1; constructor(flag=false){if(flag)this.save=decoy} }
export class Access { get save(){return initial} set save(fn){} }
const saved=initial;
export class Alias { save=saved }
export class Override extends Field { save=decoy }`;
    const original = 'Property:' + lib + ':Field.save';
    const inline = 'Method:' + lib + ':Inline.save';
    const next = 'Function:' + lib + ':next';
    const cases = [
      ['picked', 'Field', 'x.save &&= next', next],
      ['indexed', 'Field', "x['save'] &&= next", next],
      ['inherited', 'Child', 'x.save &&= next', next],
      ['extra', 'Extra', 'x.save &&= next', next],
      ['aliased', 'Alias', 'x.save &&= next', next],
      ['override', 'Override', 'x.save &&= next', next],
      ['staticSide', 'Static', 'x.save &&= next', next],
      ['inline', 'Inline', 'x.save &&= next', next],
      ['throughOr', 'Field', 'x.save &&= next;x.save ||= decoy', next],
      ['throughNullish', 'Inline', 'x.save &&= next;x.save ??= decoy', next],
      ['throughAnd', 'Child', 'x.save &&= decoy;x.save &&= next', next],
      ['throughRead', 'Extra', 'x.save &&= next;x.save = x.save || decoy', next],
      ['throughCopy', 'Field', 'x.save &&= next;const old=x.save;x.save=old??decoy', next],
      ['mixed', 'Inline', 'x.save &&= flag ? next : decoy;x.save ||= decoy'],
      ['conditionalClosure', 'Inline', 'x.save &&= flag ? next : (()=>4);x.save ||= decoy'],
      ['conditionalBinding', 'Inline', 'x.save &&= flag ? next : [decoy][0];x.save ??= decoy'],
      ['unchanged', 'Field', '', original],
      ['or', 'Field', 'x.save ||= decoy', original],
      ['nullish', 'Field', 'x.save ??= decoy', original],
      ['inlineKept', 'Inline', 'x.save ||= decoy', inline],
      ['conditional', 'Inline', 'if(flag)x.save &&= next'],
      ['constructed', 'Explicit', 'x.save &&= next'],
      ['setter', 'Access', 'x.save &&= next'],
    ] as const;
    const signatures = new Map([
      ['Inline', '6:27'],
      ['Explicit', '9:29'],
      ['Override', '3:7'],
    ]);
    const rows = [
      "import {Field,Child,Extra,Static,Inline,Explicit,Access,Alias,Override,next,decoy} from './user.js';",
    ];
    const edges: string[] = [],
      expected: string[] = [],
      declarations: string[][] = [];
    for (const [name, owner, body, target] of cases) {
      const caller = 'Function:' + file + ':' + name;
      const row = `export function ${name}(flag=false){const x=new ${owner}();${body};return x.save()}`;
      rows.push(row);
      edges.push(caller + ' -> Class:' + lib + ':' + owner);
      const start = row.indexOf('x.save()');
      const span = [rows.length + ':' + start, rows.length + ':' + (start + 8)];
      // The compiler reports the field's declared signature, even when a
      // later write establishes a different executable value.
      declarations.push([...span, lib + '#' + (signatures.get(owner) ?? '1:7')]);
      if (target) {
        edges.push(caller + ' -> ' + target);
        expected.push('rel:CALLS:' + caller + '->' + target + ':' + span.join(':'));
      }
    }
    await assertCachedCalls(
      { [file]: rows.join('\n'), [lib]: library, [lib.replace('user', 'shadow')]: library },
      edges,
      ({ repoPath, graph, usedWorkerPool }) => {
        const calls = [...graph.iterRelationshipsByType('CALLS')].filter(
          (edge) => !edge.targetId.startsWith('Class:'),
        );
        assert.deepEqual(calls.map((edge) => edge.id).sort(), expected.sort());
        if (usedWorkerPool) return;
        const starts = new Set(declarations.map(([start]) => start));
        const sites = declaredCalls(repoPath).CALLS.sites.filter(
          (site) => site.file === file && starts.has(site.start),
        );
        assert.deepEqual(
          sites.map((site) => [site.start, site.end, site.target]),
          declarations,
        );
      },
    );
  });

  test('proves an unchanged prototype before skipping a fallback in ' + file, async () => {
    const library = `export class User { save(){return 1} change(){this.save=next;return false} }
export class Child extends User {}
export class Explicit { save(){return 2} constructor(flag=false){if(flag)this.save=next} }
export function next(){return 3}
export function decoy(){return 4}
export function replacement(){return 5}`;
    const original = 'Method:user.js:User.save#0';
    const replacement = 'Function:user.js:replacement';
    const cases = [
      ['direct', 'User', 'x.save ||= decoy', original],
      ['inherited', 'Child', 'x.save=x.save??decoy', original],
      ['changed', 'User', 'x.change();x.save ||= decoy'],
      ['initialized', 'Explicit', 'x.save ||= decoy'],
      ['beforeRead', 'User', 'x.save=replacement;x.change();x.save ||= decoy'],
      ['insideRead', 'User', 'x.save=replacement;x.save=(x.change(),x.save||decoy)'],
      ['fromCopy', 'User', 'x.save=replacement;const copy=x;copy.change();x.save ||= decoy'],
      ['testCall', 'User', 'x.save=x.change()?replacement:x.save||decoy'],
      [
        'savedBefore',
        'User',
        'x.save=replacement;const saved=x.save;x.change();x.save=saved||decoy',
        replacement,
      ],
      ['copiedBefore', 'User', 'const saved=x.save;x.change();x.save=saved||decoy', original],
      [
        'underShadow',
        'User',
        'const saved=x.save;{const next=replacement;x.save=saved||decoy}',
        original,
      ],
      [
        'restored',
        'User',
        'x.save=next;x.change();x.save=replacement;x.save ||= decoy',
        replacement,
      ],
    ] as const;
    const source = ["import {User,Child,Explicit,next,decoy,replacement} from './user.js';"];
    const edges: string[] = [],
      expected: string[] = [],
      declared: string[][] = [];
    for (const [name, owner, body, target] of cases) {
      const caller = 'Function:' + file + ':' + name;
      const arg = owner === 'Explicit' ? 'flag' : '';
      const row =
        'export function ' +
        name +
        '(flag=false){const x=new ' +
        owner +
        '(' +
        arg +
        ');' +
        body +
        ';return x.save()}';
      source.push(row);
      edges.push(caller + ' -> Class:user.js:' + owner);
      if (body.includes('.change()')) edges.push(caller + ' -> Method:user.js:User.change#0');
      const start = row.indexOf('x.save()');
      const span = [source.length + ':' + start, source.length + ':' + (start + 8)];
      declared.push([...span, owner === 'Explicit' ? 'user.js#3:24' : 'user.js#1:20']);
      if (target) {
        edges.push(caller + ' -> ' + target);
        expected.push('rel:CALLS:' + caller + '->' + target + ':' + span.join(':'));
      }
    }
    await assertCachedCalls(
      { [file]: source.join('\n'), 'user.js': library, 'decoy.js': library },
      edges,
      ({ repoPath, graph, usedWorkerPool }) => {
        const reads = [...graph.iterRelationshipsByType('CALLS')].filter(
          (e) => e.targetId === original || e.targetId === replacement,
        );
        assert.deepEqual(reads.map((e) => e.id).sort(), expected.sort());
        if (usedWorkerPool) return;
        const references = declaredCalls(repoPath).CALLS.sites.filter(
          (s) => s.file === file && (s.target === 'user.js#1:20' || s.target === 'user.js#3:24'),
        );
        assert.deepEqual(
          references.map((s) => [s.start, s.end, s.target]),
          declared,
        );
      },
    );
  });

  test('orders repeated setter calls and stops at the first suspension in ' + file, async () => {
    const source = `import {User,next,replacement} from './user.js';
export function two(){const x=new User();function set(){x.save=next} set();const a=x.save();x.save=replacement;set();return a+x.save()}
export function early(){const x=new User();function set(){x.save=next} set();if(false)set();return x.save()}
export function twoAlias(){const x=new User();function set(){x.save=next}const a=set;set();x.save=replacement;a();return x.save()}
export function split(){let x=new User();function set(){x.save=next}set();const y=x;x=new User();set();return x.save()+y.save()}
export function replace(){let x=new User();function set(){x.save=next}set();const y=x;x=new User();x.save=replacement;set();return x.save()+y.save()}
export function copy(){let x=new User();function set(){x.save=next}set();x=new User();const y=x;y.save=replacement;set();return x.save()+y.save()}
export function uncertain(flag=false){let x=new User();function set(){x.save=next}set();x=new User();if(flag)set();return x.save()}
export function mult(){const x=new User();function set(){x.save=next;x.save=replacement}set();return x.save()}
export function asyncAfter(){const x=new User();async function set(){await 0;x.save=next}set();return x.save()}
export function asyncBefore(){const x=new User();async function set(){x.save=next;await 0}set();return x.save()}
export function asyncThen(){const x=new User();async function set(){x.save=next;await 0;x.save=replacement}set();return x.save()}
export async function asyncRun(){const x=new User();async function set(){await 0;x.save=next}await set();return x.save()}
export function asyncBad(flag=false){const x=new User();async function set(){if(flag)await 0;x.save=next}set();return x.save()}
export function unusedGen(){const x=new User();function* set(){x.save=next}set();return x.save()}
export function calledGen(){const x=new User();function* set(){x.save=next}set().next();return x.save()}
export function genAfter(){const x=new User();function* set(){yield 0;x.save=next}set().next();return x.save()}`;
    const library = `export class User { save(){return 1} }
export function next(){return 2}
export function replacement(){return 3}`;
    const fn = 'Function:' + file + ':';
    const original = 'Method:user.js:User.save#0';
    const next = 'Function:user.js:next';
    const replacement = 'Function:user.js:replacement';
    const cases: [string, string[]][] = [
      ['two', [next, next]],
      ['early', [next]],
      ['twoAlias', [next]],
      ['split', [next, next]],
      ['replace', [next, next]],
      ['copy', [next, next]],
      ['uncertain', []],
      ['mult', [replacement]],
      ['asyncAfter', [original]],
      ['asyncBefore', [next]],
      ['asyncThen', [next]],
      ['asyncRun', [next]],
      ['asyncBad', []],
      ['unusedGen', [original]],
      ['calledGen', [next]],
      ['genAfter', [original]],
    ];
    const rows = source.split('\n');
    const edges: string[] = [];
    const declared: string[][] = [];
    const actualIds: string[] = [];
    for (const [i, [name, targets]] of cases.entries()) {
      const row = rows[i + 1];
      const start = row.indexOf('async function set');
      const caller = fn + name;
      const setter =
        caller +
        '.set@' +
        (i + 1) +
        ':' +
        (start >= 0 ? start : row.indexOf('function', row.indexOf('{')));
      edges.push(caller + ' -> Class:user.js:User', caller + ' -> ' + setter);
      // The direct spelling aggregates calls. The alias has its own site.
      if (name === 'twoAlias') edges.push(caller + ' -> ' + setter);
      const sites = [...row.matchAll(/[xy]\.save\(\)/g)].map(({ index }) => [
        i + 2 + ':' + index,
        i + 2 + ':' + (index + 8),
      ]);
      declared.push(...sites);
      for (const [j, target] of targets.entries()) {
        edges.push(caller + ' -> ' + target);
        actualIds.push('rel:CALLS:' + caller + '->' + target + ':' + sites[j].join(':'));
      }
    }
    await assertCachedCalls(
      { [file]: source, 'user.js': library, 'decoy.js': library },
      edges,
      ({ repoPath, graph, usedWorkerPool }) => {
        const calls = [...graph.iterRelationshipsByType('CALLS')].filter(
          (edge) => edge.targetId.includes(':user.js:') && !edge.targetId.startsWith('Class:'),
        );
        assert.deepEqual(calls.map((edge) => edge.id).sort(), [...actualIds].sort());
        if (usedWorkerPool) return;
        assert.deepEqual(
          declaredCalls(repoPath)
            .CALLS.sites.filter((site) => site.file === file && site.target === 'user.js#1:20')
            .map((site) => [site.start, site.end]),
          declared,
        );
      },
    );
  });

  test('orders private literal calls at synchronous setter invocations in ' + file, async () => {
    const rows = [
      'function first(){return 1}',
      'function actual(){return 2}',
      'function spare(){return 3}',
      "const key='go';",
    ];
    const generator = 'const run=function*(){old.go=actual}';
    const cases = [
      ['direct', 'run()', 'old.go()', ['actual']],
      ['earlier', 'const before=old.go();run()', 'old.go()', ['actual']],
      ['indexed', '((run))()', 'old[key]()', ['actual']],
      ['computed', 'run()', 'old.go()', ['actual'], 'const run=()=>{old[key]=actual}'],
      ['alias', 'const a=(run);(a)()', 'old.go()', ['actual']],
      ['prior', 'old.go=spare;run()', 'old.go()', ['actual']],
      ['preconditional', 'if(flag)old.go=spare;run()', 'old.go()', ['actual']],
      ['after', 'run();old.go=spare', 'old.go()', ['spare']],
      ['again', 'run();old.go=spare;run()', 'old.go()', ['actual'], undefined, 2],
      ['inactive', 'if(false)(run)()', 'old.go()', ['first', 'old.go']],
      ['disabledThen', 'if(false)run();run()', 'old.go()', ['actual'], undefined, 2],
      ['ignored', 'void ((run))', 'old.go()', ['first', 'old.go'], undefined, 0],
      ['typeofRead', 'typeof run', 'old.go()', ['first', 'old.go'], undefined, 0],
      ['typeofCall', 'typeof ((run)())', 'old.go()', ['actual']],
      ['stored', 'const result=(run())', 'old.go()', ['actual']],
      ['storedType', 'const result=typeof run()', 'old.go()', ['actual']],
      ['storedMaybe', 'if(flag){const result=run()}', 'old.go()', ['first', 'actual']],
      ['conditionalValue', 'const result=flag&&run()', 'old.go()', ['first', 'actual']],
      ['named', 'if(false)run()', 'old.go()', ['first', 'old.go'], 'function run(){old.go=actual}'],
      ['deadAlias', 'const a=run;if(false)a()', 'old.go()', ['first']],
      ['asyncEarly', 'run()', 'old.go()', ['actual'], 'const run=async()=>{old.go=actual}'],
      ['genRead', 'run()', 'old.go()', ['first'], 'function* run(){old.go=actual}'],
      ['genNext', 'run().next()', 'old.go()', ['actual'], 'function* run(){old.go=actual}'],
      ['genAlias', 'const a=run;a()', 'old.go()', ['first'], generator],
      ['genDiscard', 'void run()', 'old.go()', ['first'], generator],
      ['genType', 'typeof run()', 'old.go()', ['first'], generator],
      ['genGrouped', '((run())).next()', 'old.go()', ['actual'], generator],
      ['genStoredStep', 'const step=run().next()', 'old.go()', ['actual'], generator],
      ['genFirst', 'run();run().next()', 'old.go()', ['actual'], generator, 2],
      ['genLater', 'run().next();old.go=spare;run()', 'old.go()', ['spare'], generator, 2],
      ['genMaybe', 'run();if(flag)run().next()', 'old.go()', ['first', 'actual'], generator, 2],
      ['conditional', 'if(flag)run()', 'old.go()', ['first', 'actual']],
    ] as const;
    const edges: string[] = [];
    const calls: string[] = [];
    const signatures: string[][] = [];
    for (const [
      name,
      body,
      call,
      targets,
      writer = 'const run=()=>{old.go=actual}',
      count = 1,
    ] of cases) {
      const caller = 'Function:' + file + ':' + name;
      const row =
        `export function ${name}(flag=false){const old={go:first};` +
        `${writer};${body};return ${call}}`;
      rows.push(row);
      const setter = caller + '.run@' + (rows.length - 1) + ':' + row.indexOf(writer);
      for (let i = 0; i < count; i++) edges.push(caller + ' -> ' + setter);
      function read(at: number, names: readonly string[]) {
        const span = [rows.length + ':' + at, rows.length + ':' + (at + call.length)];
        signatures.push([...span, file + '#1:0']);
        for (const target of names) {
          const id =
            target === 'old.go'
              ? 'Property:' +
                file +
                ':' +
                name +
                '.go@' +
                (rows.length - 1) +
                ':' +
                row.indexOf('go:first')
              : 'Function:' + file + ':' + target;
          edges.push(caller + ' -> ' + id);
          calls.push('rel:CALLS:' + caller + '->' + id + ':' + span.join(':'));
        }
      }
      if (name === 'earlier') read(row.indexOf(call), ['first']);
      read(row.lastIndexOf(call), targets);
    }
    await assertLiteralSetterCalls(file, rows, edges, calls, signatures);
  });

  test('applies a grouped closure write before copying a method in ' + file, async () => {
    const rows = [
      'function first(){return 1}',
      'function actual(){return 2}',
      'function spare(){return 3}',
      "const key='go';",
    ];
    const cases = [
      ['grouped', '(run)()', 'return box.go()', 'actual'],
      ['nested', '(((run)))()', 'return box[key]()', 'actual'],
      ['held', '(run)()', 'const held=box.go;return held()', 'actual'],
      ['saved', '((run))()', 'const held=box[key];return held()', 'actual'],
      ['aroundCall', '((run)())', 'return box.go()', 'actual'],
      ['unconditional', 'if(true)(run)()', 'return box.go()', 'actual'],
      ['latest', '(run)();old.go=spare', 'return box.go()', 'spare'],
      ['shadow', '{const run=()=>{old.go=spare};(run)()}', 'return box.go()', 'spare'],
      ['conditional', 'if(flag)(run)()', 'return box.go()'],
      ['short', 'flag&&((run))()', 'return box.go()'],
      ['either', 'const skip=()=>{};(flag?run:skip)()', 'return box.go()', undefined, false],
      ['comma', 'const skip=()=>{};(void run,skip)()', 'return box.go()', undefined, false],
      ['keyed', 'const skip=()=>{};([run,skip][flag?0:1])()', 'return box.go()', undefined, false],
    ] as const;
    const edges: string[] = [],
      calls: string[] = [],
      signatures: string[][] = [];
    for (const [name, body, result, target, direct = true] of cases) {
      const caller = 'Function:' + file + ':' + name;
      const row =
        `export function ${name}(flag=false){let box={go:first};const old=box;` +
        `const run=()=>{old.go=actual};${body};box={go:old.go};${result}}`;
      rows.push(row);
      if (direct) {
        const declaration = row.lastIndexOf('const run=');
        edges.push(caller + ' -> ' + caller + '.run@' + (rows.length - 1) + ':' + declaration);
      }
      const start = row.lastIndexOf('return ') + 'return '.length;
      const span = [rows.length + ':' + start, rows.length + ':' + (row.length - 1)];
      // The copied property retains its declared signature. Its executable
      // value depends on whether the writer actually ran before the copy.
      signatures.push([...span, file + '#1:0']);
      if (target) {
        const callee = 'Function:' + file + ':' + target;
        edges.push(caller + ' -> ' + callee);
        calls.push('rel:CALLS:' + caller + '->' + callee + ':' + span.join(':'));
      }
    }
    await assertLiteralSetterCalls(file, rows, edges, calls, signatures);
  });

  test('orders captured method writes and reads at a single local call in ' + file, async () => {
    const library = `export class User { change(){return 0} save() {return 1} }
export function replacement() {return 2}
export function next() {return 3}`;
    const source = `import {User,next,replacement} from './user.js';
export function both(){const x=new User();const y=x;const a=x.save();function set(){y.save=next}set();return a+x.save()}
export function update(){const x=new User();const y=x;function set(){y.save=next}set();const cb=x.save;return cb()}
export function replaced(){const x=new User();const y=x;x.save=replacement;function set(){y.save=next}set();return x.save()}
export function other(){const x=new User();const y=new User();function set(){y.save=next}set();return x.save()}
export function unused(){const x=new User();function set(){x.save=next}return x.save()}
export function saved(){const x=new User();const f=()=>x.save();x.save=next;return f()}
export function stored(){const x=new User();const f=()=>x.save();const t=f();x.save=next;return t}
export function later(){const x=new User();const y=x;const f=()=>x.save();y.save=next;return f()}
export function arrow(){const x=new User();const f=()=>{x.save=next};f();return x.save()}`;
    const fn = 'Function:' + file + ':';
    const original = ' -> Method:user.js:User.save#0';
    const installed = ' -> Function:user.js:next';
    const writers = ['both', 'update', 'replaced', 'other'];
    const readers = ['saved', 'stored', 'later'];
    const inner = (name: string, index: number, key: string) =>
      fn +
      name +
      '.' +
      key +
      '@' +
      index +
      ':' +
      source.split('\n')[index].indexOf(key === 'set' ? 'function set' : 'const f');
    await assertCachedCalls(
      { 'user.js': library, 'other.js': library, [file]: source },
      [
        ...[...writers, ...readers, 'unused', 'arrow'].map(
          (name) => fn + name + ' -> Class:user.js:User',
        ),
        ...writers.map((name, index) => fn + name + ' -> ' + inner(name, index + 1, 'set')),
        ...readers.map((name, index) => fn + name + ' -> ' + inner(name, index + 6, 'f')),
        fn + 'arrow -> ' + inner('arrow', 9, 'f'),
        fn + 'both' + original,
        fn + 'both' + installed,
        fn + 'update' + installed,
        fn + 'replaced' + installed,
        fn + 'other' + original,
        fn + 'unused' + original,
        inner('saved', 6, 'f') + installed,
        inner('stored', 7, 'f') + original,
        inner('later', 8, 'f') + installed,
        fn + 'arrow' + installed,
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        // Both method calls and the saved callback use the original declared
        // signature. The actual value switches on the call of the setter.
        const edges = [...graph.iterRelationshipsByType('CALLS')];
        for (const [name, at] of [
          ['both', 'Method:user.js:User.save#0:2:60:2:68'],
          ['both', 'Function:user.js:next:2:111:2:119'],
          ['update', 'Function:user.js:next:3:110:3:114'],
        ])
          assert.ok(
            edges.some((edge) => edge.sourceId === fn + name && edge.id.endsWith('->' + at)),
            at,
          );
        if (usedWorkerPool) return;
        const { CALLS } = declaredCalls(repoPath);
        assert.deepEqual(
          CALLS.sites
            .filter(
              (site) =>
                site.file === file && site.target === 'user.js#1:39' && /^[23]:/.test(site.start),
            )
            .map((site) => [site.start, site.end]),
          [
            ['2:60', '2:68'],
            ['2:111', '2:119'],
            ['3:110', '3:114'],
          ],
        );
      },
    );
  });

  test('tracks method writes by constructed instance across copies in ' + file, async () => {
    const library = `export class User { save() {return 1} }
export function next(){return 2}
export function other(){return 3}`;
    const caller = 'Function:' + file + ':';
    const source = `import {User,next,other} from './user.js';
export function through(){const x=new User();const y=x;y.save=next;return x.save()}
export function stored(){const x=new User();const y=x;x.save=other;const first=y.save;y.save=next;return first()+x.save()}
export function nested(){const x=new User();{const y=x;{const x=new User();y.save=next}}return x.save()}
export function reset(){let x=new User();const y=x;x.save=next;x=new User();return y.save()+x.save()}
export function after(){let x=new User();x=new User();const y=x;x.save=next;return y.save()}
export function shadow(){const x=new User();const y=x;{const y=new User();y.save=next}return x.save()}
export function uncertain(flag=false){const x=new User();const y=x;x.save=other;if(flag){y.save=next}return x.save()}`;
    await assertCachedCalls(
      { 'user.js': library, 'decoy.js': library, [file]: source },
      [
        ...['through', 'stored', 'nested', 'reset', 'after', 'shadow', 'uncertain'].map(
          (name) => caller + name + ' -> Class:user.js:User',
        ),
        ...['through', 'stored', 'nested', 'reset', 'after'].map(
          (name) => caller + name + ' -> Function:user.js:next',
        ),
        caller + 'stored -> Function:user.js:other',
        caller + 'reset -> Method:user.js:User.save#0',
        caller + 'shadow -> Method:user.js:User.save#0',
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        // The two references share a declaration. Only the copy still
        // holds the method installed before the second construction.
        const row = source.split('\n')[4];
        const at = (name: string) => '5:' + row.indexOf(name + '.save()');
        const span = (name: string) => [at(name), '5:' + (row.indexOf(name + '.save()') + 8)];
        const edges = Array.from(graph.iterRelationshipsByType('CALLS')).filter(
          (edge) => edge.sourceId === caller + 'reset',
        );
        for (const [receiver, target] of [
          ['x', 'Method:user.js:User.save#0'],
          ['y', 'Function:user.js:next'],
        ])
          assert.ok(
            edges.some(
              (edge) =>
                edge.targetId === target && edge.id.endsWith(':' + span(receiver).join(':')),
            ),
          );
        if (usedWorkerPool) return;
        assert.deepEqual(
          declaredCalls(repoPath)
            .CALLS.sites.filter(
              (site) =>
                site.file === file && site.start.startsWith('5:') && site.target === 'user.js#1:20',
            )
            .map((site) => [site.start, site.end]),
          [span('y'), span('x')],
        );
      },
    );
  });

  test('orders local receiver and method writes independently in ' + file, async () => {
    const library = `export class User { save() {return 1} }
export function replacement() {return 2}
export function next() {return 3}`;
    const caller = 'Function:' + file + ':';
    const method = ' -> Method:user.js:User.save#0';
    await assertCachedCalls(
      {
        'user.js': library,
        'decoy.js': library,
        [file]: `import {User, replacement, next} from './user.js';
export function ordered() {
  const x = new User();
  const first = x.save;
  x.save = replacement;
  const kept = x.save;
  x.save = next;
  return first()+kept()+x.save();
}
export function reset() {
  let x = new User();
  x.save = replacement;
  x = new User();
  return x.save();
}
export function shadow() {
  const x = new User();
  { const x = new User(); x.save = next; }
  return x.save();
}
export function early() {
  const x = new User();
  const prior = x.save;
  const result = prior();
  x.save = replacement;
  return result;
}`,
      },
      [
        ...['ordered', 'reset', 'shadow', 'early'].map(
          (name) => caller + name + ' -> Class:user.js:User',
        ),
        caller + 'ordered' + method,
        caller + 'ordered -> Function:user.js:replacement',
        caller + 'ordered -> Function:user.js:next',
        caller + 'reset' + method,
        caller + 'shadow' + method,
        caller + 'early' + method,
      ],
      ({ graph, repoPath, usedWorkerPool }) => {
        // The declared signature stays User.save for all three reads. Only
        // the first call can execute that body after the two replacements.
        if (!usedWorkerPool) {
          const { CALLS } = declaredCalls(repoPath);
          assert.deepEqual(
            CALLS.sites
              .filter((site) => site.file === file && site.start.startsWith('8:'))
              .map((site) => [site.start, site.end, site.target]),
            [
              ['8:9', '8:16', 'user.js#1:20'],
              ['8:17', '8:23', 'user.js#1:20'],
              ['8:24', '8:32', 'user.js#1:20'],
            ],
          );
        }
        const sites = Array.from(graph.iterRelationshipsByType('CALLS'))
          .filter(
            (edge) => edge.sourceId === caller + 'ordered' && !edge.targetId.startsWith('Class:'),
          )
          .map((edge) => [
            edge.targetId,
            edge.id.slice(edge.id.lastIndexOf(edge.targetId) + edge.targetId.length),
          ])
          .sort();
        assert.deepEqual(sites, [
          ['Function:user.js:next', ':8:24:8:32'],
          ['Function:user.js:replacement', ':8:17:8:23'],
          ['Method:user.js:User.save#0', ':8:9:8:16'],
        ]);
      },
    );
  });
}

test('field assignments preserve the callable at each read and check the declared arguments', async () => {
  await assertCachedCalls(
    {
      'service.ts': `export class Item { save(){} }
export class Store {
  optional?: (key: string) => Item[] = () => [];
  plain: (key: string) => Item[] = () => [];
  ready?: () => Item[] = () => [];
}
export class Peer {
  optional: (key: string) => Item[] = () => [];
  number: (key: number) => Item[] = () => [];
  send: (key: string) => Item[] = () => [];
  ready: () => Item[] = () => [];
}`,
      'app.ts': `import {Store, Peer} from './service.js';
class Decoy {save(){}}
export function assigned(s:Store){s.optional=s.plain;return s.optional('a')[0].save()}
export function sameName(s:Store,p:Peer){s.optional=p.optional;return s.optional('a')[0].save()}
export function before(s:Store){const read=s.optional;s.optional=s.plain;return read?.('a')}
export function change(s:Store,p:Peer){s.optional=s.plain;s.optional=p.send;return s.optional('a')[0].save()}
export function after(s:Store,p:Peer){s.optional=s.plain;const read=s.optional;s.optional=p.send;return read('a')}
export function zero(s:Store,p:Peer){s.ready=p.ready;return s.ready()[0].save()}
export function shadow(s:Store,p:Peer){s.optional=s.plain;{const s=p;return s.optional('a')}}
export function reset(s:Store){s.optional=s.plain;s=new Store();return s.optional?.('a')[0].save()}
export function clear(s:Store){s.optional=s.plain;delete s.optional;return s.optional?.('a')[0].save()}
export function anonymous(s:Store){s.optional=()=>[];return s.optional('a')}
export function wrong(s:Store){s.optional=s.plain;return s.optional(1)[0].save()}
export function missing(s:Store,p:Peer){s.optional=p.send;return s.optional()[0].save()}
export function extra(s:Store,p:Peer){s.ready=p.ready;return s.ready('a')[0].save()}
export function ignores(s:Store,p:Peer){s.optional=p.ready;return s.optional('a')[0].save()}
export function incompatible(s:Store,p:Peer){s.optional=p.number;return s.optional?.('a')[0].save()}
export function earlier(s:Store,p:Peer,flag:boolean){
  s.optional=s.plain;
  const result=s.optional('a')[0].save();
  if(flag) s.optional=p.send;
  return result;
}
export function ambiguous(s:Store,p:Peer,flag:boolean){
  s.optional=s.plain;
  if(flag) s.optional=p.send;
  return s.optional('a')[0].save();
}
export function grouped(s:Store){s.optional=(()=>[]);const read=s.optional;return read('a')}
export function opaque(s:Store, fn=(key:string)=>[]){s.optional=fn;return s.optional('a')}
export function choice(s:Store,p:Peer,flag:boolean){
  s.optional=flag?s.plain:p.send;
  return s.optional('a');
}`,
    },
    [
      'Function:app.ts:assigned -> Method:service.ts:Store.plain',
      'Function:app.ts:assigned -> Method:service.ts:Item.save#0',
      'Function:app.ts:sameName -> Method:service.ts:Peer.optional',
      'Function:app.ts:sameName -> Method:service.ts:Item.save#0',
      'Function:app.ts:before -> Method:service.ts:Store.optional',
      'Function:app.ts:change -> Method:service.ts:Peer.send',
      'Function:app.ts:change -> Method:service.ts:Item.save#0',
      'Function:app.ts:after -> Method:service.ts:Store.plain',
      'Function:app.ts:zero -> Method:service.ts:Peer.ready',
      'Function:app.ts:zero -> Method:service.ts:Item.save#0',
      'Function:app.ts:shadow -> Method:service.ts:Peer.optional',
      'Function:app.ts:reset -> Method:service.ts:Store.optional',
      'Function:app.ts:reset -> Method:service.ts:Item.save#0',
      'Function:app.ts:reset -> Class:service.ts:Store',
      'Function:app.ts:ignores -> Method:service.ts:Peer.ready',
      'Function:app.ts:ignores -> Method:service.ts:Item.save#0',
      'Function:app.ts:earlier -> Method:service.ts:Store.plain',
      'Function:app.ts:earlier -> Method:service.ts:Item.save#0',
      'Function:app.ts:choice -> Method:service.ts:Store.plain',
      'Function:app.ts:choice -> Method:service.ts:Peer.send',
    ],
    ({ repoPath, graph, usedWorkerPool }) => {
      for (const edge of graph.iterRelationshipsByType('CALLS')) {
        if (edge.sourceId === 'Function:app.ts:choice')
          assert.equal(edge.reason, 'callable-value-flow');
      }
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'app.ts:11:77 TS2349',
        'app.ts:13:68 TS2345',
        'app.ts:14:67 TS2554',
        'app.ts:15:69 TS2554',
        'app.ts:17:45 TS2322',
      ]);
      // The compiler checks Store.optional's signature. The assignment
      // supplies the callable Store.plain at that same invocation.
      assert.equal(CALLS.sites.find((site) => site.end === '3:75')?.target, 'service.ts#3:39');
    },
  );
});

test('a property registration cannot restore a rejected named callback', async () => {
  await assertCachedCalls(
    {
      'service.ts': `export class Item { save(){} }
export class Other { save(){} }
export class Store {
  optional?: (key: string) => Item[] = () => [];
  plain: (key: string) => Item[] = () => [];
  other: (key: string) => Item[] = () => [];
  ready?: () => Item[] = () => [];
}
export class Peer {
  optional: (key: string) => Item[] = () => [];
  send: (key: string) => Item[] = () => [];
  ready: () => Item[] = () => [];
}
export function imported(key:string): Item[] { return [] }
export function invalid(key:number): Item[] { return [] }
export function missing(): Item[] { return [] }`,
      'app.ts': `import { Store, Item, Other, Peer, imported, invalid, missing } from './service.js';
class Decoy { save(){} }
export function named(key:string): Item[] { return [] }
export function wrong(key:number): Item[] { return [] }
export function direct(s:Store){s.optional=named;return s.optional('a')[0].save()}
export function remote(s:Store){s.optional=imported;return s.optional('a')[0].save()}
export function noArgs(s:Store){s.optional=missing;return s.optional('a')[0].save()}
export function bad(s:Store){s.optional=wrong;return s.optional('a')[0].save()}
export function badGuard(s:Store){s.optional=wrong;return s.optional?.('a')[0].save()}
export function badRemote(s:Store){s.optional=invalid;return s.optional?.('a')[0].save()}
export function badArity(s:Store){s.ready=named;return s.ready?.()[0].save()}
export function missingArg(s:Store){s.optional=named;return s.optional()[0].save()}
export function wrongArg(s:Store){s.optional=named;return s.optional(1)[0].save()}
export function extraArg(s:Store){s.optional=named;return s.optional('a','b')[0].save()}`,
    },
    [
      'Function:app.ts:direct -> Function:app.ts:named',
      'Function:app.ts:direct -> Method:service.ts:Item.save#0',
      'Function:app.ts:remote -> Function:service.ts:imported',
      'Function:app.ts:remote -> Method:service.ts:Item.save#0',
      'Function:app.ts:noArgs -> Function:service.ts:missing',
      'Function:app.ts:noArgs -> Method:service.ts:Item.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const { CALLS } = compilerReport(repoPath, [
        'app.ts:8:29 TS2322',
        'app.ts:8:53 TS2722',
        'app.ts:9:34 TS2322',
        'app.ts:10:35 TS2322',
        'app.ts:11:34 TS2322',
        'app.ts:12:62 TS2554',
        'app.ts:13:69 TS2345',
        'app.ts:14:73 TS2554',
      ]);
      assert.equal(CALLS.sites.find((site) => site.end === '5:71')?.target, 'service.ts#4:39');
    },
  );
});
