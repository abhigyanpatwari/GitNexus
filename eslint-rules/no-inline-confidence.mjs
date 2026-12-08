function propertyName(node, computed = false) {
  if (!computed && (node.type === 'Identifier' || node.type === 'PrivateIdentifier')) {
    return node.name;
  }
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return node.value;
  }
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
}

const comparisonOperators = new Set([
  '===',
  '!==',
  '==',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'in',
  'instanceof',
]);

const positionalConfidence = new Map([
  ['tryEmitEdge', 7],
  ['tryEmitEdgeWithExplicitTargetId', 7],
  ['emitInterfaceDispatchFor', 4],
  ['addRelationship', 5],
]);

function confidenceValueKeys(node, visitorKeys, trackCallback) {
  if (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') {
    if (node.body.type !== 'BlockStatement') return ['body'];
    // ESLint visits each return separately and knows which function owns it.
    trackCallback(node);
    return [];
  }
  // Conditions and member keys select a value without contributing to its confidence.
  if (node.type === 'ConditionalExpression') return ['consequent', 'alternate'];
  if (node.type === 'MemberExpression') return ['object'];
  if (node.type === 'BinaryExpression' && comparisonOperators.has(node.operator)) return [];
  return visitorKeys[node.type] ?? [];
}

function* inlineConfidenceLiterals(node, valueKeys) {
  if (!node) return;
  if (node.type === 'Literal' && typeof node.value === 'number') {
    yield node;
    return;
  }

  for (const key of valueKeys(node)) {
    const child = node[key];
    if (Array.isArray(child)) {
      for (const entry of child) yield* inlineConfidenceLiterals(entry, valueKeys);
    } else {
      yield* inlineConfidenceLiterals(child, valueKeys);
    }
  }
}

export default {
  meta: {
    type: 'problem',
    docs: {
      description: 'Require shared EdgeConfidence values instead of inline confidence numbers',
    },
    schema: [],
    messages: {
      useEdgeConfidence: 'Use a named EdgeConfidence value for {{name}}.',
    },
  },
  create(context) {
    const { visitorKeys } = context.sourceCode;
    const reportedLiterals = new WeakSet();
    const callbackNames = new Map();

    function check(name, value) {
      if (name !== 'confidence' && !name?.endsWith('CONFIDENCE')) return;
      const trackCallback = (callback) => callbackNames.set(callback, name);
      const valueKeys = (node) => confidenceValueKeys(node, visitorKeys, trackCallback);
      for (const node of inlineConfidenceLiterals(value, valueKeys)) {
        // A destructuring default or nested assignment can reach the same literal twice.
        if (reportedLiterals.has(node)) continue;
        reportedLiterals.add(node);
        context.report({ node, messageId: 'useEdgeConfidence', data: { name } });
      }
    }

    return {
      'Property, PropertyDefinition, MethodDefinition[kind="get"]'(node) {
        check(propertyName(node.key, node.computed), node.value);
      },
      AssignmentPattern(node) {
        check(propertyName(node.left), node.right);
      },
      VariableDeclarator(node) {
        check(propertyName(node.id), node.init);
      },
      ReturnStatement(node) {
        if (callbackNames.size === 0) return;
        const owner = context.sourceCode.getScope(node).variableScope.block;
        check(callbackNames.get(owner), node.argument);
      },
      AssignmentExpression(node) {
        const target = node.left;
        const name =
          target.type === 'MemberExpression'
            ? propertyName(target.property, target.computed)
            : propertyName(target);
        check(name, node.right);
      },
      CallExpression(node) {
        if (node.callee.type !== 'Identifier') return;
        const index = positionalConfidence.get(node.callee.name);
        if (index !== undefined) check('confidence', node.arguments[index]);
      },
    };
  },
};
