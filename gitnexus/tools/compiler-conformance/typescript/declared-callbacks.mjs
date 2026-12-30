import { enclosingFunction } from './callback-publication.mjs';
import assert from 'node:assert/strict';
import { NodeFlags, SyntaxKind as K } from 'typescript/ast';
import { SymbolFlags, TypeFlags } from 'typescript/sync';
import {
  isConstVariable,
  position,
  sourceRange,
  startOfDeclaration,
  unwrapExpression,
} from '../native/typescript.mjs';
import { lookupNameClaim } from '../../../dist/core/ingestion/scope-resolution/scope/walkers.js';

const key = (site) => JSON.stringify([site.file, site.start, site.end]);
const id = (site) => site.file + '#' + site.start;
const span = (site) => site.start + '-' + site.end;

function declaration(at, node) {
  return { ...at(node), start: position(node.getSourceFile(), startOfDeclaration(node)) };
}

export function selectedAliasType(root, selected) {
  if (selected.kind !== K.FunctionType) return;
  const at = (node) => sourceRange(root, node);
  return { range: at(selected), parent: declaration(at, selected.parent) };
}

function declarationOf(project, identifier) {
  if (identifier?.kind === K.Identifier)
    return project.checker.getSymbolAtLocation(identifier)?.valueDeclaration?.resolve(project);
}

// A single local binding can supply an object or an alternative callback.
// Require adjacent statements, so intervening writes and escapes are excluded.
function localInputs(project, call, value) {
  if (call.arguments.length !== 1 || call.parent.expression !== call) return;
  const variable = declarationOf(project, value);
  if (
    variable?.kind !== K.VariableDeclaration ||
    !variable.initializer ||
    variable.parent.declarations?.length !== 1
  )
    return;
  const statements = call.parent.parent.statements;
  const at = statements?.findIndex((s) => s.pos === call.parent.pos);
  if (!at || at < 0) return;
  const previous = statements[at - 1];
  const declared = variable.parent.parent;
  if (declared.getSourceFile().fileName !== call.getSourceFile().fileName) return;
  if (isConstVariable(variable) && declared.pos === previous.pos) {
    const initial = unwrapExpression(variable.initializer);
    if (initial.kind === K.Identifier || initial.kind === K.ObjectLiteralExpression)
      return [initial];
  }
  if (
    previous.kind !== K.IfStatement ||
    previous.elseStatement ||
    previous.thenStatement.kind !== K.ExpressionStatement ||
    declared.pos !== statements[at - 2]?.pos ||
    previous.expression.kind !== K.Identifier ||
    !(project.checker.getTypeAtLocation(previous.expression)?.flags & TypeFlags.Boolean)
  )
    return;
  const write = previous.thenStatement.expression;
  if (
    write?.operatorToken?.kind !== K.EqualsToken ||
    declarationOf(project, write.left)?.pos !== variable.pos
  )
    return;
  return [variable.initializer, write.right];
}

function propertyArgument(object, name) {
  if (
    object?.kind !== K.ObjectLiteralExpression ||
    !object.properties.every(
      (p) =>
        (p.kind === K.PropertyAssignment || p.kind === K.MethodDeclaration) &&
        p.name.kind === K.Identifier,
    )
  )
    return;
  const entries = object.properties.filter((p) => p.name.text === name);
  if (entries.length === 1) return unwrapExpression(entries[0].initializer ?? entries[0]);
}

function directInvocation(body) {
  if (body.kind !== K.Block) return { invocation: body };
  const statements = body.statements;
  if (!statements.length || statements.length > 2) return;
  const last = statements.at(-1);
  if (last.kind !== K.ReturnStatement && last.kind !== K.ExpressionStatement) return;
  const write = statements.length === 2 ? statements[0].expression : undefined;
  if (statements.length === 2 && write?.operatorToken?.kind !== K.QuestionQuestionEqualsToken)
    return;
  return { invocation: last.expression, write };
}

function suppliedTargets(project, call, value, property, branchFunction, at) {
  const local = localInputs(project, call, value) ?? [value];
  if (!property) {
    const targets = local.map((item) => branchFunction(item, true));
    if (targets.every(Boolean)) return { source: at(value), targets };
    return;
  }
  const source = local.length === 1 && propertyArgument(local[0], property);
  if (!source) return;
  const literal = [K.ArrowFunction, K.FunctionExpression, K.MethodDeclaration].includes(
    source.kind,
  );
  const target = literal ? id(at(source)) : branchFunction(source, true);
  if (target) return { source: at(source), targets: [target] };
}

/** A selected signature identifies the formal, never an executable body.
 * Retain a separate receipt for a statically supplied function at that slot. */
export function callbackArgument(root, project, call, selected, branchFunction) {
  if (
    call.kind !== K.CallExpression ||
    call.expression.kind !== K.Identifier ||
    call.arguments.some((arg) => arg.kind === K.SpreadElement) ||
    !selected.body ||
    !selected.parameters ||
    selected.asteriskToken ||
    selected.parameters.some(
      (p) => p.initializer || p.dotDotDotToken || p.name.kind !== K.Identifier,
    )
  )
    return;
  const { invocation, write } = directInvocation(selected.body) ?? {};
  if (invocation?.kind !== K.CallExpression) return;
  const access = invocation.expression;
  const property = access.kind === K.PropertyAccessExpression ? access.name.text : undefined;
  const parameter = declarationOf(project, property ? access.expression : access);
  if (parameter?.kind !== K.Parameter || !parameter.type) return;
  const signature = project.checker.getResolvedSignature(invocation)?.declaration?.resolve(project);
  if (signature?.kind !== K.FunctionType) return;
  const at = (node) => sourceRange(root, node);
  const parameters = selected.parameters.filter((p) => p.name.text !== 'this');
  const index = parameters.findIndex((p) => key(at(p)) === key(at(parameter)));
  if (index < 0 || (write && declarationOf(project, write.left)?.pos !== parameter.pos)) return;
  const value = unwrapExpression(call.arguments[index] ?? write?.right);
  if (!value) return;
  const inputs = suppliedTargets(project, call, value, property, branchFunction, at);
  if (!inputs) return;
  return {
    invocation: at(invocation),
    call: at(call),
    index,
    ...inputs,
    supplied: !!call.arguments[index],
    property,
    scope: declaration(at, selected),
    formal: at(parameter.name),
    name: parameter.name.text,
    signature: at(signature),
    type: parameter.type.getText(),
  };
}

// Only declarations without an implementation qualify. Every path starts at
// a parameter and must end at the exact function type selected by the checker.
export function declaredCallback(root, project, call, callee, selected, caller) {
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
  const common = {
    site: at(call),
    signature: at(selected),
    name,
    scope: at(owner),
    caller: declaration(at, caller),
  };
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
      scope: declaration(at, owner),
      property: selected.parent.name.text,
      formal: at(param.name),
      type: param.type.getText(),
    };
  }

  if (callee.kind === K.Identifier && param.type?.kind === K.TypeReference)
    return directAlias(common, selected, param, project, at);

  // A returned function and a contextual argument reach a type alias
  // through different declarations. Check that the parameter's annotation
  // names the selected alias in either case.
  return aliasSignature(common, selected, callee, param, project, at);
}

function directAlias(common, selected, param, project, at) {
  const { checker } = project;
  const alias = selected.parent;
  if (alias.kind !== K.TypeAliasDeclaration && alias.kind !== K.JSTypeAliasDeclaration) return;
  const name = param.type.typeName;
  if (name.kind !== K.Identifier) return;
  const symbol = checker.getSymbolAtLocation(name);
  if (!symbol) return;
  const declarations = (
    symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  )?.declarations;
  if (declarations?.length !== 1 || key(at(declarations[0].resolve(project))) !== key(at(alias)))
    return;
  return {
    ...common,
    scope: declaration(at, param.parent),
    formal: at(param.name),
    type: param.type.getText(),
    // JavaScript publishes the documented spelling. Typed signatures also
    // need a separate check for the name published after type erasure.
    publishedType:
      param.getSourceFile().flags & NodeFlags.JavaScriptFile
        ? param.type.getText()
        : name.getText(),
    use: at(name),
    alias: declaration(at, alias),
  };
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
  for (const [call, args] of Object.entries(facts?.returnedCallables?.callbackArguments ?? {})) {
    for (const { index, name, source } of args) {
      if (index !== undefined)
        out.inputs.push({ file: file.filePath, source, call, index, property: name });
    }
  }
  for (const scope of file.scopes) {
    if (scope.kind === 'Function' && scope.parent && !scope.ownedDefs.length)
      out.functions.push({ parent: scopeAt(scope.parent), range: at(scope.range) });
  }
  return {
    flow(flow) {
      if (
        flow.kind === 'argument' &&
        ['binding', 'callable-designator'].includes(flow.source?.expressionKind)
      )
        out.inputs.push({
          file: file.filePath,
          source: span(at(flow.source.atRange)),
          call: span(at(flow.callSite)),
          index: flow.parameterIndex,
        });
      if (flow.kind === 'seed' && flow.targetRange)
        out.inputs.push({ file: file.filePath, source: span(at(flow.targetRange)) });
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
  if (
    reference.declaredCallbacks ||
    reference.callbackInputs ||
    reference.callableChoices?.some((choice) => choice.uses.length)
  )
    return {
      calls: [],
      functions: [],
      arguments: [],
      parameters: [],
      inputs: [],
      owners: new Map(),
    };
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

function checkFunctionType(facts, signature, parent) {
  const selected = oneAt(facts.functions, signature, (fn) => fn.range, 'selected function type');
  assert.deepEqual(selected.parent, parent, 'Function type parent');
}

// An optional override selects a function type without proving a body.
export function checkChoiceSignature(choice, observed, facts) {
  if (!choice.uses.length) return;
  assert.ok(choice.annotation && facts, 'Missing callable signature evidence');
  const { range, parent } = choice.annotation;
  assert.equal(id(range), choice.signature, 'Callable signature');
  checkFunctionType(facts, range, parent);
  for (const use of choice.uses) {
    assert.equal(use.target, id(parent), 'Callable signature parent');
    exactUse(observed.USES.sites, use, use.target, 'Callable signature');
  }
}

// A function type supplies a signature, never an implementation. Check
// the complete path to its declaration before comparing executable edges.
export function checkSignature(proof, observed, facts) {
  const { site, scope, signature, alias, slot, inner, argument, formal, use, name, property } =
    proof;
  const call = oneAt(
    facts.calls,
    inner ?? site ?? proof.invocation,
    (c) => c.site,
    'parameter invocation',
  );
  assert.equal(call.name, name, 'Parameter name');
  assert.equal(call.property, property, 'Callback property');
  assert.deepEqual(call.scope, scope, 'Parameter scope');
  assert.deepEqual(call.caller, proof.invocation ? scope : proof.caller, 'Callback caller');
  if (inner) assert.deepEqual(call.returned, site, 'Returned invocation');

  checkFunctionType(facts, signature, slot ?? alias ?? scope);
  if (use) {
    const ref = exactUse(observed.USES.sites, use, id(alias), 'Alias reference');
    assert.equal(ref.owner, id(proof.producer ?? scope), 'Annotation owner');
  }
  const parameter = oneAt(facts.parameters, formal, (f) => f.position, 'formal declaration');
  if (argument) checkContextualArgument(proof, observed, facts, parameter);
  else {
    assert.deepEqual(parameter.scope, scope, 'Formal scope');
    assert.equal(parameter.name, name, 'Formal name');
    if (inner || proof.publishedType)
      exactUse(
        observed.PARAMETER_CALLS.sites,
        inner ?? site,
        JSON.stringify([id(formal), proof.type]),
        inner ? 'Factory parameter' : 'Callback parameter',
      );
  }
  const annotation = facts.owners.get(id(parameter.scope))?.[parameter.index];
  assert.equal(annotation, proof.publishedType ?? proof.type, 'Published annotation');
  return { caller: id(call.caller), target: id(signature) };
}

function checkInput(facts, input) {
  const call = input.supplied ? span(input.call) : undefined;
  const index = input.supplied ? input.index : undefined;
  const source = span(input.source);
  // A supplied argument has one source per slot, even when that expression
  // has several possible targets. Independent seeds have no call or slot.
  const matched = facts.inputs.filter(
    (arg) =>
      arg.file === input.source.file &&
      (input.supplied || arg.source === source) &&
      arg.call === call &&
      arg.index === index &&
      arg.property === input.property,
  );
  assert.equal(matched.length, 1, 'Callback input at ' + id(input.source));
  assert.equal(matched[0].source, source, 'Callback input source');
  assert.ok(input.targets.length, 'Callback input targets');
}

/** Verify every call supplying a concrete input before deduplicating its
 * executable target. A signature alone cannot satisfy this relation. */
export function suppliedCallbacks(reference, observed, facts) {
  const calls = new Map();
  for (const input of reference.callbackInputs ?? []) {
    const { scope, invocation, formal, index, type, property } = input;
    const parameter = oneAt(facts.parameters, formal, (f) => f.position, 'formal declaration');
    assert.equal(index, parameter.index, 'Callback argument index');
    assert.deepEqual(parameter.scope, scope, 'Callback consumer scope');
    exactUse(observed.CALLS.sites, input.call, id(scope), 'Callback consumer');
    checkInput(facts, input);
    // Alias and property signatures were already checked at their unique
    // declaration-only sites. Inline signatures have only a parameter call.
    const proof = reference.declaredCallbacks?.find((p) => key(p.site) === key(invocation));
    if (proof) {
      assert.deepEqual(proof.formal, formal, 'Callback formal');
      assert.equal(proof.property, property, 'Callback property');
      assert.deepEqual(proof.signature, input.signature, 'Callback signature');
    } else {
      assert.ok(!property, 'Missing property invocation');
      checkSignature(input, observed, facts);
    }
    if (!property) {
      const identity = JSON.stringify([id(formal), type]);
      exactUse(reference.PARAMETER_CALLS.sites, invocation, identity, 'Selected callback');
      exactUse(observed.PARAMETER_CALLS.sites, invocation, identity, 'Callback parameter');
    }
    for (const target of input.targets) {
      const site = { ...invocation, status: 'resolved', target };
      calls.set(JSON.stringify([key(site), target]), {
        site,
        caller: id(scope),
        form: property ? { member: true } : { alias: true },
      });
    }
  }
  return calls.values();
}
