import { importRule } from './import-rule-report.ts';

const rule = importRule('cycles', 'Forbid static import cycles.', {
  cycle:
    'Static import cycle: {{cycle}}. Break {{cut}} by importing directly or extracting shared code.',
});

export default rule;
