import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const createServerMock = vi.fn();

vi.mock('../../src/server/api.js', () => ({ createServer: createServerMock }));

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super(`process.exit(${code})`);
  }
}

describe('serve --port validation', () => {
  beforeEach(() => {
    createServerMock.mockReset().mockResolvedValue(undefined);
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitCalled(code);
    }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['abc', '0', '', '  ', '-1', '1.5', '80a', '0x50', '1e3', '65536'])(
    'rejects --port %j before starting the server',
    async (port) => {
      const { serveCommand } = await import('../../src/cli/serve.js');

      await expect(serveCommand({ port })).rejects.toMatchObject({ code: 1 });
      expect(createServerMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['1', 1],
    ['4747', 4747],
    [' 8080 ', 8080],
    ['65535', 65535],
  ])('starts the server on --port %j', async (port, expected) => {
    const { serveCommand } = await import('../../src/cli/serve.js');

    await serveCommand({ port, host: '127.0.0.1' });

    expect(createServerMock).toHaveBeenCalledWith(expected, '127.0.0.1');
  });

  it('defaults to port 4747 on localhost', async () => {
    const { serveCommand } = await import('../../src/cli/serve.js');

    await serveCommand();

    expect(createServerMock).toHaveBeenCalledWith(4747, 'localhost');
  });
});
