import { describe, expect, it } from 'vitest';
import { requestsOfWrapperCall } from '../../src/core/ingestion/pipeline-phases/routes.js';

const BASE = 'API=/api';

function requests(
  written: { url: string; flow: string }[],
  underBase: { url: string; flow: string }[],
) {
  let site = 0;
  return requestsOfWrapperCall(written, underBase, () => site++, BASE);
}

describe('the requests of one wrapper call, by the send that makes each', () => {
  it('names the base on the reading under it, whatever another send writes', () => {
    // Send 0 reads the argument as written and under the base; send 1 writes the very URL
    // send 0 reads under the base. Send 0's second reading is still the one under the base.
    expect(
      requests(
        [
          { url: '${API}/x', flow: '0' },
          { url: '/api/x', flow: '1' },
        ],
        [
          { url: '/api/x', flow: '0' },
          { url: '/api/x', flow: '1' },
        ],
      ),
    ).toEqual([
      { fetchURL: '${API}/x', site: 0 },
      { fetchURL: '/api/x', site: 0, underBase: BASE },
      { fetchURL: '/api/x' },
    ]);
  });

  it('names the base on a reading under it that has no counterpart as written', () => {
    // Send 1 writes the URL that send 0 reads under the base; send 0 has no written reading.
    expect(requests([{ url: '/api/x', flow: '1' }], [{ url: '/api/x', flow: '0' }])).toEqual([
      { fetchURL: '/api/x' },
      { fetchURL: '/api/x', site: 0, underBase: BASE },
    ]);
  });

  it('keeps one plain request where the base changes nothing, and none for a call without a base', () => {
    expect(requests([{ url: '/api/x', flow: '0' }], [{ url: '/api/x', flow: '0' }])).toEqual([
      { fetchURL: '/api/x' },
    ]);
    expect(requests([{ url: '/api/x', flow: '0' }], [])).toEqual([{ fetchURL: '/api/x' }]);
  });

  it('pairs the two readings of one send under one site, the base on the second', () => {
    expect(requests([{ url: '${API}/x', flow: '0' }], [{ url: '/api/x', flow: '0' }])).toEqual([
      { fetchURL: '${API}/x', site: 0 },
      { fetchURL: '/api/x', site: 0, underBase: BASE },
    ]);
  });
});
