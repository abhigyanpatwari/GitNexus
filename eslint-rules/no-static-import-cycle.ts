import { importRule } from './import-rule-report.ts';

const rule = importRule('cycles', 'Forbid static import cycles beyond the baseline.', {
  cycle:
    'Static import cycle: {{cycle}}. Break {{cut}} by importing directly or extracting shared code.',
});

export default rule;
