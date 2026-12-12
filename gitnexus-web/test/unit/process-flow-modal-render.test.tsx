import { act, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProcessFlowModal } from '../../src/components/ProcessFlowModal';
import type { ProcessData } from '../../src/lib/mermaid-generator';

const { renderMermaid, translate } = vi.hoisted(() => ({
  renderMermaid: vi.fn<(id: string, source: string) => Promise<{ svg: string }>>(),
  translate: (key: string) => key,
}));

vi.mock('mermaid', () => ({
  default: { initialize: vi.fn(), render: renderMermaid },
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));

function deferredRender() {
  let resolve!: (result: { svg: string }) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<{ svg: string }>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function diagram(id: string): ProcessData {
  return {
    id,
    label: id,
    processType: 'intra_community',
    steps: [],
    rawMermaid: `flowchart TD\n  A[${id}]`,
  };
}

function svg(label: string) {
  return { svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${label}</text></svg>` };
}

describe('ProcessFlowModal render lifecycle', () => {
  beforeEach(() => renderMermaid.mockReset());

  it('does not show a diagram that resolved after it was replaced', async () => {
    const earlier = deferredRender();
    const current = deferredRender();
    renderMermaid.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(current.promise);

    const onClose = vi.fn();
    const { rerender } = render(<ProcessFlowModal process={diagram('first')} onClose={onClose} />);
    rerender(<ProcessFlowModal process={diagram('second')} onClose={onClose} />);

    await act(async () => earlier.resolve(svg('Old render')));
    expect(screen.queryByText('Old render')).not.toBeInTheDocument();

    await act(async () => current.resolve(svg('Current render')));
    expect(screen.getByText('Current render')).toBeInTheDocument();
  });

  it('does not replace a newer diagram with an error from an obsolete render', async () => {
    const earlier = deferredRender();
    renderMermaid.mockReturnValueOnce(earlier.promise).mockResolvedValueOnce(svg('Current render'));

    const onClose = vi.fn();
    const { rerender } = render(<ProcessFlowModal process={diagram('first')} onClose={onClose} />);
    rerender(<ProcessFlowModal process={diagram('second')} onClose={onClose} />);
    expect(await screen.findByText('Current render')).toBeInTheDocument();

    await act(async () => earlier.reject(new Error('Outdated parse error')));
    expect(screen.getByText('Current render')).toBeInTheDocument();
    expect(screen.queryByText('graph:processFlow.renderError')).not.toBeInTheDocument();
  });

  it('ignores a render failure after the modal closes', async () => {
    const pending = deferredRender();
    renderMermaid.mockReturnValueOnce(pending.promise);
    const { unmount } = render(<ProcessFlowModal process={diagram('closing')} onClose={vi.fn()} />);
    expect(renderMermaid).toHaveBeenCalledTimes(1);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      unmount();
      await act(async () => pending.reject(new Error('Late parse error')));
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it('still reports a render failure for the current diagram', async () => {
    const failure = new Error('Current parse error');
    renderMermaid.mockRejectedValueOnce(failure);
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      render(<ProcessFlowModal process={diagram('invalid')} onClose={vi.fn()} />);
      expect(await screen.findByText('graph:processFlow.renderError')).toBeInTheDocument();
      expect(log).toHaveBeenCalledWith('Mermaid render error:', failure);
    } finally {
      log.mockRestore();
    }
  });
});
