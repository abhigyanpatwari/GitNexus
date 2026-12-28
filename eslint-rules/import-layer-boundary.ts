import { importRule } from './import-rule-report.ts';

const rule = importRule(
  'layer',
  'Keep core from importing cli, mcp or server beyond the baseline.',
  {
    layer: '{{edge}}: core must not reach cli, mcp or server. Move the shared code into core.',
    unresolved:
      'Import boundaries cannot follow {{specifier}}. Use a literal package specifier or a relative path to an existing file, e.g. ./x.js.',
    unparsed:
      '{{file}} does not parse, so import boundaries cannot check paths through it. Fix its syntax.',
  },
);

export default rule;
