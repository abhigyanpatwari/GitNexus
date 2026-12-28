import { enclosingFunction } from './callback-publication.mjs';
import assert from 'node:assert/strict';
import { SyntaxKind as K } from 'typescript/ast';
import { sourceRange } from '../native/typescript.mjs';
import { lookupNameClaim } from '../../../dist/core/ingestion/scope-resolution/scope/walkers.js';

const key = (site) => JSON.stringify([site.file, site.start, site.end]);
const id = (site) => site.file + '#' + site.start;

// Only declarations without an implementation qualify. Every path starts at
// a parameter and must end at the exact function type selected by the checker.
export function declaredCallback(root, project, call, callee, selected) {
  const at = (node) => sourceRange(root, node);
  const member = callee.kind === K.PropertyAccessExpression;
  const returned = callee.kind === K.CallExpression;
  const base = member || returned ? callee.expression : callee;
  if (base.kind !== K.Identifier) return;
  const checker = project.checker;
  const param = checker.getSymbolAtLocation(base)?.valueDeclaration?.resolve(project);
  if (param?.kind !== K.Parameter || param.name.kind !== K.Identifier) return;
  const owner = param.parent;
  const name = base.getText();
  const common = { site: at(call), signature: at(selected), name, scope: at(owner) };
  if (member) {
    if (
      selected.parent.kind !== K.PropertySignature ||
      selected.parent.parent.kind !== K.TypeLiteral ||
      selected.parent.name.kind !== K.Identifier ||
      !param.type ||
      key(at(selected.parent.parent)) !== key(at(param.type))
    )
      return;
    return {
      ...common,
      property: selected.parent.name.text,
      formal: at(param.name),
      type: param.type.getText(),
    };
  }

  // A returned function and a contextual argument reach a type alias
  // through different declarations. Check that the parameter's annotation
  // names the selected alias in either case.
  return aliasSignature(common, selected, callee, param, project, at);
}

function aliasSignature(common, selected, callee, param, project, at) {
  const owner = param.parent;
  const checker = project.checker;
  const returned = callee.kind === K.CallExpression;
  const slot = returned ? selected : selected.parent.parent;
  if (slot?.kind !== K.FunctionType || slot.parent.kind !== K.TypeAliasDeclaration) return;
  const alias = slot.parent;
  const parent = returned ? callee : owner.parent;
  if (parent.kind !== K.CallExpression) return;
  const producer = checker.getResolvedSignature(parent)?.declaration?.resolve(project);
  const index = returned
    ? undefined
    : parent.arguments.findIndex((arg) => key(at(arg)) === key(at(owner)));
  const annotation = returned ? param.type?.type : producer?.parameters?.[index]?.type;
  if (annotation?.kind !== K.TypeReference || annotation.typeName.kind !== K.Identifier) return;
  const target = checker.getSymbolAtLocation(annotation.typeName)?.declarations;
  if (target?.length !== 1 || key(at(target[0].resolve(project))) !== key(at(alias))) return;
  const use = at(annotation.typeName);
  if (returned) {
    if (
      param.type?.kind !== K.FunctionType ||
      !producer ||
      key(at(producer)) !== key(at(param.type))
    )
      return;
    return {
      ...common,
      inner: at(parent),
      formal: at(param.name),
      type: param.type.getText(),
      use,
      alias: at(alias),
    };
  }
  if (
    selected.parent.kind !== K.Parameter ||
    owner.parameters?.length !== 1 ||
    slot.parameters.length !== 1 ||
    param.type ||
    param.initializer ||
    param.dotDotDotToken ||
    param.questionToken
  )
    return;
  const formal = producer.parameters[index].name;
  if (formal.kind !== K.Identifier) return;
  return {
    ...common,
    argument: at(parent),
    index,
    formal: at(formal),
    producer: at(producer),
    parameterName: formal.getText(),
    type: annotation.typeName.getText(),
    use,
    alias: at(alias),
    slot: at(slot),
  };
}

// Observe only indexed data. The compiler does not supply names, scopes,
// slots, selected declarations or types to this side of the comparison.
export function observeCallbackTypes(file, indexes, bindingRange, out) {
  if (!out) return;
  const at = (range) => bindingRange(file.filePath, range);
  const scopeAt = (scopeId) => {
    const scope = indexes.scopeTree.getScope(scopeId);
    return scope && at(scope.range);
  };
  const facts = file.captureSideChannel;
  for (const scope of file.scopes) {
    if (scope.kind === 'Function' && scope.parent && !scope.ownedDefs.length)
      out.functions.push({ parent: scopeAt(scope.parent), range: at(scope.range) });
  }
  return {
    flow(flow) {
      if (flow.kind === 'argument' && flow.source?.expressionKind === 'anonymous-callable') {
        const site = at(flow.callSite);
        const args = facts?.callArguments?.[site.start + '-' + site.end];
        if (args?.[flow.parameterIndex]?.parameters === 1)
          out.arguments.push({ site, index: flow.parameterIndex, body: at(flow.source.atRange) });
      }
      if (flow.kind === 'formal') {
        out.parameters.push({
          scope: at(flow.ownerRange),
          name: flow.binding.name,
          position: at(flow.binding.atRange),
          index: flow.parameterIndex,
        });
      }
    },
    call(ref) {
      if (ref.kind !== 'call') return;
      const member = ref.callForm === 'member';
      const name = member ? ref.explicitReceiver?.name : ref.name;
      if (!name) return;
      const claim = lookupNameClaim(ref.inScope, name, indexes, {
        purpose: 'value',
        position: ref.nameRange,
      });
      if (!claim.scope || claim.claims.length !== 1 || !claim.claims[0].isParameter) return;
      const site = at(ref.atRange);
      const outer = facts?.returnedCallables?.calls?.[site.start + '-' + site.end];
      const caller = enclosingFunction(indexes.scopeTree, ref);
      if (!caller) return;
      out.calls.push({
        site,
        name,
        property: member ? ref.name : undefined,
        scope: at(claim.scope.range),
        caller: at(caller),
        returned: outer && at(outer),
      });
    },
  };
}

export function callbackTypeFacts(reference) {
  if (reference.declaredCallbacks)
    return { calls: [], functions: [], arguments: [], parameters: [], owners: new Map() };
}

function oneAt(values, range, select, label) {
  const expected = key(range);
  const hits = values.filter((entry) => key(select(entry)) === expected);
  assert.equal(hits.length, 1, 'Expected one ' + label + ' at ' + expected);
  return hits[0];
}

function exactUse(sites, range, expected, label) {
  const use = oneAt(sites, range, (site) => site, label);
  assert.equal(use.status, 'resolved', label);
  assert.equal(use.target, expected, label + ' target');
  return use;
}

function checkContextualArgument(proof, observed, facts, parameter) {
  const { argument, producer, alias, slot, scope, index } = proof;
  const fn = oneAt(facts.functions, slot, (fn) => fn.range, 'callable alias');
  assert.deepEqual(fn.parent, alias, 'Callable alias parent');
  assert.equal(parameter.index, index, 'Formal index');
  assert.deepEqual(parameter.scope, producer, 'Callback producer');
  assert.equal(parameter.name, proof.parameterName, 'Producer parameter');
  const args = facts.arguments.filter((arg) => arg.index === index);
  const callback = oneAt(args, argument, (arg) => arg.site, 'callback argument');
  assert.deepEqual(callback.body, scope, 'Callback argument range');
  exactUse(observed.CALLS.sites, argument, id(producer), 'Typed callee');
}

// A function type supplies a signature, never an implementation. Check
// the complete path to its declaration before comparing executable edges.
export function checkSignature(proof, observed, facts) {
  const { site, scope, signature, alias, slot, inner, argument, formal, use, name, property } =
    proof;
  const call = oneAt(facts.calls, inner ?? site, (c) => c.site, 'parameter invocation');
  assert.equal(call.name, name, 'Parameter name');
  assert.equal(call.property, property, 'Callback property');
  assert.deepEqual(call.scope, scope, 'Parameter scope');
  if (inner) assert.deepEqual(call.returned, site, 'Returned invocation');

  const selected = oneAt(facts.functions, signature, (fn) => fn.range, 'selected function type');
  assert.deepEqual(selected.parent, slot ?? alias ?? scope, 'Function type parent');
  if (use) {
    const ref = exactUse(observed.USES.sites, use, id(alias), 'Alias reference');
    assert.equal(ref.owner, id(proof.producer ?? scope), 'Annotation owner');
  }
  const parameter = oneAt(facts.parameters, formal, (f) => f.position, 'formal declaration');
  if (argument) checkContextualArgument(proof, observed, facts, parameter);
  else {
    assert.deepEqual(parameter.scope, scope, 'Formal scope');
    assert.equal(parameter.name, name, 'Formal name');
    if (inner)
      exactUse(
        observed.PARAMETER_CALLS.sites,
        inner,
        JSON.stringify([id(formal), proof.type]),
        'Factory parameter',
      );
  }
  const annotation = facts.owners.get(id(parameter.scope))?.[parameter.index];
  assert.equal(annotation, proof.type, 'Published annotation');
  return { caller: id(call.caller), target: id(signature) };
}
