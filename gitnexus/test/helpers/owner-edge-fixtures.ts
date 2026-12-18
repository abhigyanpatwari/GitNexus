export const CHAINED_CONST = `import { z } from 'zod';

const KEY = 'BRANCH';
const Branch = z.string();

const Context = z
  .object({
    REF: z.string(),
    [KEY]: Branch,
    REPO: z.string().refine((value) => value.split('/').every((p) => p !== '..')),
  })
  .refine((context) => context.REF === \`refs/heads/\${context[KEY]}\`, {
    message: 'REF must be the branch head',
  });

export function run(env) {
  const context = Context.parse(env);
  return context;
}
`;
