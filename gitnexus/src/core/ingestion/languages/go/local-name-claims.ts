import type { NameClaim, Range } from 'gitnexus-shared';
import { walkNamedTree, type SyntaxNode } from '../../utils/ast-helpers.js';
import { goSelectReceiveStatement } from './select-receive.js';

/**
 * The nodes `query.ts` captures as function and block scopes. Kept in step
 * with its `@scope.function` / `@scope.block` patterns: a claim is keyed by
 * the node of the scope that holds the declaration.
 */
const GO_LOCAL_SCOPE_TYPES = new Set([
  'function_declaration',
  'method_declaration',
  'func_literal',
  'block',
  'if_statement',
  'for_statement',
  'select_statement',
  'expression_switch_statement',
  'type_switch_statement',
  'expression_case',
  'default_case',
  'type_case',
  'communication_case',
]);

const GO_DECLARED_FUNCTION_TYPES = new Set([
  'function_declaration',
  'method_declaration',
  'func_literal',
]);

function rangeOf(node: SyntaxNode): Range {
  return {
    startLine: node.startPosition.row + 1,
    startCol: node.startPosition.column,
    endLine: node.endPosition.row + 1,
    endCol: node.endPosition.column,
  };
}

/** The innermost scope node holding `node`, or `null` at package level. */
function localScopeOf(node: SyntaxNode): SyntaxNode | null {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (GO_LOCAL_SCOPE_TYPES.has(current.type) || goSelectReceiveStatement(current)) return current;
    if (current.type === 'source_file') return null;
  }
  return null;
}

/** Names a range clause of `for k, v := range xs` declares, when `body` is its loop's body. */
function rangeVariablesOfBody(body: SyntaxNode): ReadonlySet<string> | undefined {
  const loop = body.parent;
  if (body.type !== 'block' || loop?.type !== 'for_statement') return undefined;
  if (loop.childForFieldName('body')?.id !== body.id) return undefined;
  const clause = loop.namedChildren.find((child) => child.type === 'range_clause');
  if (clause === undefined || !clause.children.some((child) => child.type === ':=')) {
    return undefined;
  }
  const left = clause.childForFieldName('left');
  return new Set(left?.namedChildren.map((child) => child.text) ?? []);
}

/**
 * Names the receiver, parameters (a variadic one included) and named results
 * of a function or method declaration or a func literal declare, when `body`
 * is its body. Their type facts sit on the function's scope.
 */
function parameterNamesOfBody(body: SyntaxNode): ReadonlySet<string> | undefined {
  const fn = body.parent;
  if (body.type !== 'block' || fn === null || !GO_DECLARED_FUNCTION_TYPES.has(fn.type)) {
    return undefined;
  }
  if (fn.childForFieldName('body')?.id !== body.id) return undefined;
  const names = new Set<string>();
  for (const field of ['receiver', 'parameters', 'result']) {
    for (const declaration of fn.childForFieldName(field)?.namedChildren ?? []) {
      if (
        declaration.type !== 'parameter_declaration' &&
        declaration.type !== 'variadic_parameter_declaration'
      )
        continue;
      for (const name of declaration.childrenForFieldName('name')) names.add(name.text);
    }
  }
  return names;
}

/**
 * Name claims for the variables and constants a Go function declares in its
 * blocks (#4483).
 *
 * "The scope of a constant or variable identifier declared inside a function
 * begins at the end of the ConstSpec or VarSpec (ShortVarDecl for short
 * variable declarations) and ends at the end of the innermost containing
 * block" (Go spec, Declarations and scope). A block's binding and type fact
 * for a name used to cover the whole block, so in
 * `if ok { l.After(); l := l.Arg(); l.After() }` the first call and the
 * initializer both read the block's `l` instead of the parameter. Each claim
 * makes the declaration own its name only from the end of its spec, and sends
 * a lookup before that point to the enclosing scopes (`inactive: 'outer'`).
 *
 * The claim's range is the whole declaration statement, which holds the
 * bindings and type facts the declaration produced (a `var` declaration's
 * defs are anchored on the `var_declaration`, even when it groups several
 * specs); its `availableFrom` is the end of the spec that declares the name,
 * so in `var ( l = l.Arg(); m = l.Arg() )` the second spec reads the new `l`.
 * An if, for or switch header declaration lands on that statement's scope and
 * is visible through every branch or case, but not in its own initializer.
 *
 * Only the first declaration of a name in a block claims it: a later short
 * declaration that lists it again reuses the variable. Likewise a short
 * declaration in a function's body that lists the function's receiver, one
 * of its parameters or a named result reuses that variable (Go spec, Short
 * variable declarations), so `x, y := f(), 1` declares only `y`. Its claim
 * sends every lookup of the name in the body to the function's scope
 * (`redirect: 'enclosing-function'`), where the name keeps its declared type
 * before and after the declaration. Package-level
 * declarations are visible throughout the package and get no claim. A range
 * variable that the loop body redeclares keeps the body's own handling
 * (`yieldToBodyDeclaration` in `range-binding.ts`): it owns the name in the
 * body until the redeclaration, which a claim on the body would cut off.
 */
export function collectGoLocalNameClaims(
  root: SyntaxNode,
): ReadonlyMap<number, readonly NameClaim[]> {
  const byScope = new Map<number, NameClaim[]>();
  const bindingsByScope = new Map<
    number,
    {
      seen: Set<string>;
      headerVariables?: ReadonlySet<string>;
      parameters?: ReadonlySet<string>;
    }
  >();

  const add = (
    scope: SyntaxNode | null,
    names: readonly SyntaxNode[],
    declaration: SyntaxNode,
    spec: SyntaxNode,
  ): void => {
    if (scope === null) return;
    let claims = byScope.get(scope.id);
    let bindings = bindingsByScope.get(scope.id);
    if (!bindings) {
      const receive = goSelectReceiveStatement(scope)?.childForFieldName('left');
      bindings = {
        seen: new Set<string>(),
        headerVariables: receive
          ? new Set(receive.namedChildren.map((child) => child.text))
          : rangeVariablesOfBody(scope),
        parameters: parameterNamesOfBody(scope),
      };
      bindingsByScope.set(scope.id, bindings);
    }
    for (const nameNode of names) {
      const name = nameNode.text;
      if (nameNode.type !== 'identifier' || name === '_') continue;
      if (bindings.headerVariables?.has(name) || bindings.seen.has(name)) continue;
      bindings.seen.add(name);
      if (claims === undefined) {
        claims = [];
        byScope.set(scope.id, claims);
      }
      claims.push(
        bindings.parameters?.has(name)
          ? {
              name,
              range: rangeOf(scope),
              kind: 'blocked',
              purpose: 'value',
              redirect: 'enclosing-function',
            }
          : {
              name,
              range: rangeOf(declaration),
              kind: 'binding',
              purpose: 'value',
              availableFrom: {
                startLine: spec.endPosition.row + 1,
                startCol: spec.endPosition.column,
              },
              inactive: 'outer',
            },
      );
    }
  };

  walkNamedTree(root, (node) => {
    // The range's declarations live on the loop scope. Its operand is
    // evaluated before they become visible, even for the same spelling.
    if (
      node.type === 'short_var_declaration' ||
      (node.type === 'range_clause' && node.children.some((child) => child.type === ':='))
    ) {
      const left = node.childForFieldName('left');
      if (left !== null) add(localScopeOf(node), left.namedChildren, node, node);
    } else if (node.type === 'var_spec' || node.type === 'const_spec') {
      let declaration: SyntaxNode | null = node.parent;
      while (declaration !== null && declaration.type === 'var_spec_list') {
        declaration = declaration.parent;
      }
      if (declaration === null) return;
      add(localScopeOf(declaration), node.childrenForFieldName('name'), declaration, node);
    }
  });
  return byScope;
}
