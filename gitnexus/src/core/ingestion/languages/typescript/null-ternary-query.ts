/**
 * Null ternary type bindings (`const u = c ? new User() : null`), shared by the
 * JavaScript and TypeScript scope queries.
 *
 * Six patterns: the value arm is a constructor, a call or an identifier, and
 * the other arm is `null`, in either position. `null` adds no receiver type, so
 * the value arm's binding holds. Two value arms do not establish one receiver
 * type, so they are not matched.
 *
 * A call arm binds only in a `const`: the returned type belongs to the selected
 * overload, and the overload-aware call-result capture covers only a constant.
 * A `let` or `var` call arm is not matched, so it cannot fall back to the first
 * overload.
 *
 * Only `null`, never `undefined`: `null` is a reserved literal, while
 * `undefined` is an ordinary name that a parameter, declaration, import or
 * class can bind, and then the arm may hold another receiver.
 */
export function nullTernaryQuery(language: 'typescript' | 'javascript'): string {
  const nullArm = '(null)';
  const arms = [
    [
      `(new_expression
      constructor: [(identifier) (member_expression)] @type-binding.type)`,
      'constructor',
      false,
    ],
    [
      `(call_expression
      function: [(identifier) (member_expression)] @type-binding.type)`,
      'alias',
      true,
    ],
    ['(identifier) @type-binding.type', 'alias', false],
  ] as const;
  return arms
    .flatMap(([value, anchor, constOnly]) =>
      [
        [value, nullArm],
        [nullArm, value],
      ].map(([consequence, alternative]) => {
        // Annotated TypeScript locals already skip overload-aware call capture.
        // Skip the generic alias too, or it can select the first overload.
        const annotationGuard = constOnly && language === 'typescript' ? '\n  !type' : '';
        const declarator = `(variable_declarator
  name: (identifier) @type-binding.name${annotationGuard}
  value: (ternary_expression
    consequence: ${consequence}
    alternative: ${alternative})) @type-binding.${anchor}`;
        return constOnly
          ? `\n(lexical_declaration\n  kind: "const"\n  ${declarator})\n`
          : `\n${declarator}\n`;
      }),
    )
    .join('');
}
