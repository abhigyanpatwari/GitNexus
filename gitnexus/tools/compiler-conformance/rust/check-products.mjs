import { productFiles, runTestFiles } from '../test-runner.mjs';

runTestFiles(productFiles(import.meta.dirname));
