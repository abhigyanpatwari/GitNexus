import assert from 'node:assert/strict';
import { SyntaxKind as K } from 'typescript/ast';
import { compareCodeUnits } from '../compare.mjs';
import { isConstVariable, sourceRange } from '../native/typescript.mjs';

const literal = (node) => node?.kind === K.ArrowFunction || node?.kind === K.FunctionExpression;
const key = (at) => at.file + '@' + at.start + '-' + at.end;
const declaration = (at) => at.file + '#' + at.start;

function returnedExpression(fn) {
  const body = fn?.body;
  if (!body || fn.asteriskToken || fn.modifiers?.some((m) => m.kind === K.AsyncKeyword)) return;
  if (body.kind !== K.Block) return body;
  if (body.statements.length !== 1) return;
  const [statement] = body.statements;
  if (statement.kind === K.ReturnStatement) return statement.expression;
}

// Only direct calls of every input prove that the returned closure invokes
// all the siblings. A partial, conditional or unrelated body stays unchecked.
function invokesInputs(expression, parameters, declares) {
  // A generator defers its body until iteration. Defaults can replace a captured input.
  if (expression.asteriskToken || expression.parameters.some((p) => p.initializer)) return false;
  const statements = expression.body.statements;
  if (statements?.length !== parameters.length) return false;
  return statements.every((statement, index) => {
    const call = statement.expression;
    return (
      statement.kind === K.ExpressionStatement &&
      call?.kind === K.CallExpression &&
      !call.arguments.length &&
      declares(call.expression, parameters[index])
    );
  });
}

function wrappedInput(variable, selected, project, at, declares) {
  if (!isConstVariable(variable) || variable.type) return;
  const init = variable.initializer;
  if (init?.kind !== K.CallExpression || !init.arguments.length || !init.arguments.every(literal))
    return;
  const fn = project.checker.getResolvedSignature(init)?.declaration?.resolve(project);
  const expression = returnedExpression(fn);
  if (
    !expression ||
    fn.parameters.length !== init.arguments.length ||
    fn.parameters.some((p) => p.dotDotDotToken || p.initializer)
  )
    return;
  const binding = at(variable.name);
  const bodies = init.arguments.map(at);
  const signature = at(selected);
  if (bodies.length === 1) {
    const [parameter] = fn.parameters;
    if (
      parameter.type?.kind === K.FunctionType &&
      key(at(parameter.type)) === key(signature) &&
      declares(expression, parameter)
    )
      return { binding, bodies, signature };
  } else if (
    literal(expression) &&
    key(at(expression)) === key(signature) &&
    invokesInputs(expression, fn.parameters, declares)
  )
    return { binding, bodies, signature };
}

function unboundCallback(caller, project, declares) {
  if (!literal(caller) || caller.name) return;
  const call = caller.parent;
  if (!call.arguments?.includes(caller)) return;
  const fn = project.checker.getResolvedSignature(call)?.declaration?.resolve(project);
  if (!fn) return;
  if (project.program.isSourceFileDefaultLibrary(fn.getSourceFile())) {
    const owner = fn.parent?.name?.text;
    if (call.kind === K.NewExpression && owner === 'PromiseConstructor') return true;
    return (
      call.kind === K.CallExpression &&
      (owner === 'Array' || owner === 'ReadonlyArray') &&
      (isConstVariable(call.parent) || call.parent.arguments?.includes(call))
    );
  }
  // A wrapper passed immediately to another call has no declaration of its own.
  return (
    call.parent.kind === K.CallExpression &&
    call.parent.arguments.includes(call) &&
    fn.parameters.length === 1 &&
    declares(returnedExpression(fn), fn.parameters[0])
  );
}

// Compiler evidence is independent of GitNexus. Retain every signature and
// lexical caller in the original report even when one named value owns several bodies.
export function callbackEvidence(root, project, outerOwner) {
  const at = (node) => sourceRange(root, node);
  function declares(identifier, parameter) {
    if (identifier?.kind !== K.Identifier) return false;
    const declaration = project.checker
      .getSymbolAtLocation(identifier)
      ?.valueDeclaration?.resolve(project);
    return declaration && key(at(declaration)) === key(at(parameter));
  }
  return (node, caller, variable, selected, member) => {
    const lexical = unboundCallback(caller, project, declares)
      ? { body: at(caller), owner: outerOwner(caller) }
      : undefined;
    const result = wrappedInput(variable, selected, project, at, declares);
    const property =
      member?.kind === K.PropertyAssignment &&
      literal(member.initializer) &&
      key(at(member.initializer)) === key(at(selected))
        ? { name: at(member.name), body: at(selected), field: at(member) }
        : undefined;
    if (lexical || result || property) return { site: at(node), lexical, result, property };
  };
}

export function enclosingFunction(tree, site) {
  let scope = tree.getScope(site.inScope);
  while (scope?.parent && scope.kind !== 'Function') scope = tree.getScope(scope.parent);
  if (scope?.kind === 'Function') return scope.range;
}

// Observe lexical declarations even for callbacks without a standalone graph
// node. Scope and body ranges include their ends so adjacent arrows cannot alias.
export function callbackObserver(reference, bindingRange) {
  if (!reference.callbacks) return;
  const bodies = new Set();
  const files = new Set();
  for (const { lexical, result, property } of reference.callbacks) {
    for (const body of [
      lexical?.body,
      ...(result?.bodies ?? []),
      property?.body,
      property?.field,
    ]) {
      if (body) {
        bodies.add(key(body));
        files.add(body.file);
      }
    }
  }
  const definitions = [];
  const callers = [];
  return {
    evidence: { definitions, callers },
    observe(file, tree) {
      const path = file.filePath;
      if (!files.has(path)) return;
      for (const def of file.localDefs) {
        if (!def.declarationRange) continue;
        const body = bindingRange(path, def.declarationRange);
        if (bodies.has(key(body)))
          definitions.push({
            kind: def.type,
            body,
            name: def.nameRange && bindingRange(path, def.nameRange),
          });
      }
      for (const site of file.referenceSites) {
        if (site.kind !== 'call') continue;
        const scope = enclosingFunction(tree, site);
        if (!scope) continue;
        const body = bindingRange(path, scope);
        if (bodies.has(key(body))) callers.push({ site: bindingRange(path, site.atRange), body });
      }
    },
  };
}

// A callable literal can own its object key and implementation in one graph
// Function. Recover the key from the independently observed Property definition,
// and use the located member edge for both the invocation and its actual owner.
function inlineProperty(site, property, observed, definitions) {
  const id = key(site);
  const matching = observed.CALLS.edges.filter((edge) => edge.site && key(edge.site) === id);
  assert.equal(matching.length, 1, 'Expected one inline member call at ' + id);
  const [edge] = matching;
  assert.equal(edge.to, declaration(property.body));
  assert.equal(edge.declaration, edge.to);
  const field = definitions.find(
    (def) => def.kind === 'Property' && key(def.body) === key(property.field),
  );
  assert.ok(field, 'Missing property declaration at ' + id);
  assert.ok(
    !observed.CALLABLE_PROPERTIES.sites.some((entry) => key(entry) === id) &&
      !observed.CALLABLE_PROPERTIES.edges.some((entry) => entry.to === declaration(field.body)),
    'Duplicate inline member at ' + id,
  );
  return { ...edge.site, status: 'resolved', owner: edge.from, target: declaration(field.body) };
}

function verifyDefinitions(expected, observed) {
  const rows = (defs) =>
    defs.map(({ body, name, kind }) => [key(body), name && key(name), kind].join(' ')).sort();
  assert.deepEqual(rows(observed), [...new Set(rows(expected))], 'Callback declaration identities');
}

// Compare scope, stored binding, selected signature and published endpoints
// separately. A grouped invocation has one binding and two graph destinations.
export function callbackReports(reference, observed, evidence) {
  if (!reference.callbacks) return { expected: reference, actual: observed };
  const expectedDefinitions = [];
  const owners = new Map();
  const results = new Map();
  const properties = [];
  for (const { site, lexical, result, property } of reference.callbacks) {
    if (lexical) owners.set(declaration(lexical.body), lexical);
    if (result) {
      results.set(key(site), result);
      for (const body of result.bodies) {
        const owner = declaration(result.bodies[0]);
        owners.set(declaration(body), { body, owner });
        expectedDefinitions.push({ kind: 'Function', name: result.binding, body });
      }
    }
    if (property) {
      expectedDefinitions.push(
        { kind: 'Function', name: property.name, body: property.body },
        { kind: 'Property', name: property.name, body: property.field },
      );
      properties.push(inlineProperty(site, property, observed, evidence.definitions));
    }
  }
  verifyDefinitions(expectedDefinitions, evidence.definitions);
  const expected = executableCallbacks(reference, owners, results, evidence.callers);
  if (!properties.length) return { expected, actual: observed };
  const raw = observed.CALLABLE_PROPERTIES;
  const CALLABLE_PROPERTIES = {
    sites: [...raw.sites, ...properties],
    edges: [...raw.edges, ...properties.map(({ owner, target }) => ({ from: owner, to: target }))],
  };
  return { expected, actual: { ...observed, CALLABLE_PROPERTIES } };
}

function executableCallbacks(reference, owners, results, callers) {
  const CALLS = { sites: [], edges: [] };
  const publishedCalls = [];
  const lexical = [];
  assert.equal(reference.CALLS.sites.length, reference.publishedCalls.length);
  assert.equal(reference.CALLS.edges.length, reference.publishedCalls.length);
  for (const [index, call] of reference.publishedCalls.entries()) {
    const site = reference.CALLS.sites[index];
    const edge = reference.CALLS.edges[index];
    const owner = owners.get(call.caller);
    const result = results.get(key(call));
    const caller = owner?.owner ?? call.caller;
    if (owner) lexical.push(key(call) + ' ' + key(owner.body));
    assert.equal(key(site), key(call));
    assert.equal(edge.from, call.caller);
    assert.equal(edge.to, call.target);
    if (result) {
      assert.equal(site.target, declaration(result.signature));
      assert.equal(call.target, site.target);
      assert.equal(edge.to, site.target);
      results.delete(key(call));
    }
    // Project the callback from the invocation span. Member and alias
    // evidence belongs to the callee selected by the checker alone.
    const target = result && declaration(result.bodies[0]);
    if (target && result.bodies.length === 1) {
      CALLS.sites.push({ ...site, target });
      CALLS.edges.push({ from: caller, to: target });
      publishedCalls.push({ ...site, caller, target });
    } else {
      CALLS.sites.push(site);
      CALLS.edges.push({ ...edge, from: caller });
      publishedCalls.push({ ...call, caller });
      if (target) {
        CALLS.edges.push({ from: caller, to: target });
        publishedCalls.push({ ...site, caller, target });
      }
    }
  }
  assert.equal(results.size, 0, 'Unverified wrapper calls');
  // External signatures, such as a Promise executor's resolve, are outside
  // the project-local CALLS relation. Check every selected local span.
  const selected = new Set(reference.publishedCalls.map(key));
  const actual = callers
    .filter(({ site, body }) => selected.has(key(site)) && owners.has(declaration(body)))
    .map(({ site, body }) => key(site) + ' ' + key(body));
  assert.deepEqual(
    actual.sort(compareCodeUnits),
    [...new Set(lexical)].sort(compareCodeUnits),
    'Callback lexical callers',
  );
  return { ...reference, CALLS, publishedCalls };
}
