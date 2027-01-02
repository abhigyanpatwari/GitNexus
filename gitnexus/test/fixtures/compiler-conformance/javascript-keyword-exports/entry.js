import { 'class' as api, 'if' as select, 'import' as branch, export as direct } from './barrel.js';
import * as barrel from './barrel.js';

export function execute() {
  api.run();
  select();
  branch();
  direct();
  barrel.run();
  barrel.select();
  barrel.branch();
}
