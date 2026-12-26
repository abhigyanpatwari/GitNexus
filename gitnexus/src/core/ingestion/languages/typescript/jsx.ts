import type { SyntaxNode } from '../../utils/ast-helpers.js';

// TypeScript treats an unqualified tag as intrinsic when it starts with
// a lowercase ASCII letter or contains a hyphen. Member tags use values.
export const jsxComponentName = /^[^a-z-][^-]*$/;

// The normal reference pass handles direct calls and member tags. Let the
// callable flow pass also see bare aliases, once per element.
export const jsxCallableSites = {
  callNodeTypes: new Set(['call_expression', 'jsx_self_closing_element', 'jsx_opening_element']),
  isCallNode(node: SyntaxNode) {
    if (node.type === 'call_expression') return true;
    const name = node.childForFieldName('name');
    return name?.type === 'identifier' && jsxComponentName.test(name.text);
  },
};

// Append only when the grammar includes JSX nodes. Capture the opening
// element of a pair so the renderer's component use has a single site.
export const TSX_JSX_QUERY_SUFFIX = `
;; <Foo />
((jsx_self_closing_element
  name: (identifier) @reference.name) @reference.call.free
  (#match? @reference.name "${jsxComponentName.source}"))

;; <Foo> ... </Foo>  (paired form — match the opening tag only)
((jsx_opening_element
  name: (identifier) @reference.name) @reference.call.free
  (#match? @reference.name "${jsxComponentName.source}"))

;; <Foo.Bar />  /  <Container.Section.Title />  — namespaced JSX
(jsx_self_closing_element
  name: (member_expression
    object: (_) @reference.receiver
    property: (property_identifier) @reference.name)) @reference.call.member

(jsx_opening_element
  name: (member_expression
    object: (_) @reference.receiver
    property: (property_identifier) @reference.name)) @reference.call.member
`;
