// The rustc fixture checks target identities. These assertions also pin the
// resolution reason and distinguish the closure call from tools::dispatch.
import {
  describe,
  it,
  expect,
  before,
  after,
  FIXTURES,
  getRelationships,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../support/fixtures.js';
import path from 'node:path';

const prevWorkerTimeout = process.env.GITNEXUS_WORKER_READY_TIMEOUT_MS;
before(() => {
  process.env.GITNEXUS_WORKER_READY_TIMEOUT_MS = '60000';
});
after(() => {
  if (prevWorkerTimeout === undefined) delete process.env.GITNEXUS_WORKER_READY_TIMEOUT_MS;
  else process.env.GITNEXUS_WORKER_READY_TIMEOUT_MS = prevWorkerTimeout;
});

let result: PipelineResult;
before(
  async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'qualified-over-local-rust'), () => {});
  },
  { timeout: 60000 },
);

const edgesFrom = (source: string, file = 'src/main.rs') =>
  getRelationships(result, 'CALLS').filter((e) => e.source === source && e.sourceFilePath === file);

describe('Rust qualified call beside a same-named local binding', () => {
  for (const [file, callers] of [
    ['src/main.rs', ['plain', 'with_parameter', 'with_let']],
    ['src/shadowed.rs', ['with_let_value', 'with_for', 'with_match', 'with_if_let']],
    ['src/constant.rs', ['with_const']],
  ] as const) {
    it.each(callers)('%s resolves tools::dispatch in its module', (caller) => {
      const edges = edgesFrom(caller, file);
      const qualified = edges.filter((edge) => edge.targetFilePath === 'src/tools.rs');
      expect(qualified).toHaveLength(1);
      expect(qualified[0].target).toBe('dispatch');
      expect(qualified[0].rel.reason).toBe('import-resolved');
      expect(edges).toHaveLength(caller === 'with_let' ? 2 : 1);
    });
  }

  it('only the bare dispatch call invokes the local closure', () => {
    const calls = edgesFrom('with_let').filter((edge) => edge.rel.reason === 'callable-value-flow');
    expect(calls).toHaveLength(1);
    expect(calls[0].targetFilePath).toBe('src/main.rs');
  });
});
