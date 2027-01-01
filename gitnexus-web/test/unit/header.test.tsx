import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Header } from '../../src/components/Header';
import {
  BackendError,
  deleteRepo,
  fetchRepos,
  startAnalyze,
  streamAnalyzeProgress,
} from '../../src/services/backend-client';
import type { BackendRepo } from '../../src/services/backend-client';

let installedRepo: BackendRepo | undefined;
let viewMode: 'exploring' | 'loading' = 'exploring';

vi.mock('../../src/hooks/useAppState', () => ({
  useAppState: () => ({
    viewMode,
    projectName: 'reels',
    currentRepo: installedRepo?.path ?? '/workspace/group-b/reels',
    isCurrentRepo: (repo: string) => repo === (installedRepo?.path ?? '/workspace/group-b/reels'),
    getInstalledRepo: () => installedRepo,
    graph: installedRepo ? { nodes: [], relationships: [] } : null,
    graphMode: 'full',
    openChatPanel: vi.fn(),
    isRightPanelOpen: false,
    rightPanelTab: 'chat',
    setSettingsPanelOpen: vi.fn(),
    setHelpDialogBoxOpen: vi.fn(),
  }),
}));

vi.mock('../../src/components/EmbeddingStatus', () => ({
  EmbeddingStatus: () => <div data-testid="embedding-status" />,
}));

vi.mock('../../src/components/LanguageSwitcher', () => ({
  LanguageSwitcher: () => <div data-testid="language-switcher" />,
}));

vi.mock('../../src/components/RepoAnalyzer', () => ({
  RepoAnalyzer: () => <div data-testid="repo-analyzer" />,
}));

vi.mock('../../src/services/backend-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/backend-client')>();
  return {
    ...actual,
    deleteRepo: vi.fn(),
    fetchRepos: vi.fn(),
    startAnalyze: vi.fn(),
    streamAnalyzeProgress: vi.fn(),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key === 'header:repositories') return 'Repositories';
      if (key === 'header:active') return 'Active';
      if (key === 'header:reanalyzeRepo') return `Re-analyze ${options?.repoName ?? ''}`;
      if (key === 'header:reanalyzingRepo')
        return `Re-analyzing ${options?.repoName ?? ''}: ${options?.message ?? ''}`;
      if (key === 'header:deleteRepo') return `Delete ${options?.repoName ?? ''}`;
      if (key === 'errors:backend.client') return `Request failed: ${options?.message}`;
      if (key === 'header:analyzeNew') return 'Analyze new';
      if (key === 'header:searchRepositories') return 'Search repositories...';
      if (key === 'header:noRepositoriesFound')
        return `No repositories found for ${options?.query}`;
      return key;
    },
  }),
}));

function makeRepo(index: number): BackendRepo {
  return {
    name: index === 0 ? 'reels' : `repo-${index}`,
    path: `/tmp/repo-${index}`,
    stats: {
      files: 1,
      nodes: 1,
      edges: 0,
      communities: 0,
      processes: 0,
    },
  };
}

describe('Header', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    installedRepo = undefined;
    viewMode = 'exploring';
    vi.unstubAllGlobals();
    // Reset the URL mutated by the delete handler's hygiene pass.
    window.history.replaceState(null, '', '/');
  });

  it('keeps a large repository menu scrollable inside the viewport', () => {
    render(<Header availableRepos={Array.from({ length: 30 }, (_, index) => makeRepo(index))} />);

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));

    const menu = screen.getByText('Repositories').closest('.absolute');
    expect(menu).not.toBeNull();
    expect(menu).toHaveClass('max-h-[calc(100vh-4.5rem)]');
    expect(menu).toHaveClass('overflow-hidden');

    const scrollableRepoList = screen.getByText('repo-29').closest('.scrollbar-thin');
    expect(scrollableRepoList).not.toBeNull();
    expect(scrollableRepoList).toHaveClass('overflow-y-auto');
    expect(scrollableRepoList).toHaveClass('flex-1');
  });

  it('filters repositories locally by displayed name', async () => {
    const user = userEvent.setup();
    render(
      <Header
        availableRepos={[
          { ...makeRepo(0), name: 'reels', path: '/workspace/apps/reels' },
          { ...makeRepo(1), name: 'gitnexus-web', path: '/workspace/GitNexus/gitnexus-web' },
          { ...makeRepo(2), name: 'api-server', path: '/workspace/gitnexus/api' },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));

    const input = screen.getByRole('textbox', { name: 'Search repositories...' });
    await user.type(input, 'gitnexus');

    expect(screen.getByText('gitnexus-web')).toBeInTheDocument();
    expect(screen.queryByText('api-server')).not.toBeInTheDocument();

    await user.clear(input);
    await user.type(input, 'api');

    expect(screen.getByText('api-server')).toBeInTheDocument();
    expect(screen.queryByText('gitnexus-web')).not.toBeInTheDocument();
  });

  it('shows an empty state when no repositories match the local search', async () => {
    const user = userEvent.setup();
    render(<Header availableRepos={Array.from({ length: 3 }, (_, index) => makeRepo(index))} />);

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));

    await user.type(screen.getByRole('textbox', { name: 'Search repositories...' }), 'missing');

    expect(screen.getByText('No repositories found for missing')).toBeInTheDocument();
    expect(screen.queryByText('repo-1')).not.toBeInTheDocument();
  });

  it('does not leave stale rows when duplicate repository names are filtered', async () => {
    const user = userEvent.setup();
    render(
      <Header
        availableRepos={[
          { ...makeRepo(0), name: 'search_sync', path: '/workspace/group-a/search_sync' },
          { ...makeRepo(1), name: 'tab_server', path: '/workspace/group-a/tab_server' },
          { ...makeRepo(2), name: 'feed_sync', path: '/workspace/group-a/feed_sync' },
          { ...makeRepo(3), name: 'search_sync', path: '/workspace/group-b/search_sync' },
          { ...makeRepo(4), name: 'tab_server', path: '/workspace/group-b/tab_server' },
          { ...makeRepo(5), name: 'reels', path: '/workspace/group-b/reels' },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));

    await user.type(screen.getByRole('textbox', { name: 'Search repositories...' }), 'tab');

    const repoList = screen.getAllByText('tab_server')[0].closest('.scrollbar-thin');
    expect(repoList).not.toBeNull();
    expect(repoList).toHaveTextContent('tab_server');
    expect(repoList).not.toHaveTextContent('search_sync');
    expect(repoList).not.toHaveTextContent('feed_sync');
    expect(repoList).not.toHaveTextContent('reels');
  });

  it('uses repository path identity when duplicate display names are present', async () => {
    const onSwitchRepo = vi.fn();
    render(
      <Header
        onSwitchRepo={onSwitchRepo}
        availableRepos={[
          { ...makeRepo(0), name: 'reels', path: '/workspace/group-a/reels' },
          { ...makeRepo(1), name: 'reels', path: '/workspace/group-b/reels' },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));

    expect(screen.getAllByText('Active')).toHaveLength(1);
    await userEvent.click(screen.getAllByText('reels')[1]);

    expect(onSwitchRepo).toHaveBeenCalledWith('/workspace/group-a/reels');
  });

  it('deletes and falls back using repository path identity', async () => {
    const onSwitchRepo = vi.fn();
    const updatedRepos = [{ ...makeRepo(2), name: 'reels', path: '/workspace/group-a/reels' }];
    vi.mocked(fetchRepos).mockResolvedValue(updatedRepos);

    render(
      <Header
        onSwitchRepo={onSwitchRepo}
        availableRepos={[
          { ...makeRepo(0), name: 'reels', path: '/workspace/group-a/reels' },
          { ...makeRepo(1), name: 'reels', path: '/workspace/group-b/reels' },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));
    await userEvent.click(screen.getAllByTitle('Delete reels')[1]);

    expect(deleteRepo).toHaveBeenCalledWith('/workspace/group-b/reels');
    expect(onSwitchRepo).toHaveBeenCalledWith('/workspace/group-a/reels', { afterDeletion: true });
  });

  it('strips repo, project and skipGraph from the URL before reloading after the last repo is deleted', async () => {
    window.history.replaceState(
      null,
      '',
      '/?repo=%2Fworkspace%2Fgroup-b%2Freels&project=reels&skipGraph=1',
    );
    // jsdom's location.reload is own+non-configurable — replace the whole
    // `location` accessor with a stub that delegates URL reads to the real
    // Location (kept live by history.replaceState) and mocks reload.
    const realLocation = window.location;
    const reloadMock = vi.fn();
    vi.stubGlobal('location', {
      get href() {
        return realLocation.href;
      },
      get search() {
        return realLocation.search;
      },
      reload: reloadMock,
    });
    vi.mocked(fetchRepos).mockResolvedValue([]);

    render(
      <Header
        availableRepos={[{ ...makeRepo(0), name: 'reels', path: '/workspace/group-b/reels' }]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));
    await userEvent.click(screen.getByTitle('Delete reels'));

    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(window.location.search).not.toContain('repo=');
    expect(window.location.search).not.toContain('project=');
    expect(window.location.search).not.toContain('skipGraph');
  });

  it('strips repo and project from the URL before falling back after deleting the active repo', async () => {
    window.history.replaceState(null, '', '/?repo=%2Fworkspace%2Fgroup-b%2Freels&project=reels');
    // Capture the URL at the moment of the fallback switch — the stale
    // identity must already be gone so a failed switch leaves nothing that
    // restores the deleted repo on refresh (#2419).
    const searchAtSwitch: string[] = [];
    const onSwitchRepo = vi.fn(() => {
      searchAtSwitch.push(window.location.search);
    });
    vi.mocked(fetchRepos).mockResolvedValue([
      { ...makeRepo(2), name: 'reels', path: '/workspace/group-a/reels' },
    ]);

    render(
      <Header
        onSwitchRepo={onSwitchRepo}
        availableRepos={[
          { ...makeRepo(0), name: 'reels', path: '/workspace/group-a/reels' },
          { ...makeRepo(1), name: 'reels', path: '/workspace/group-b/reels' },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));
    await userEvent.click(screen.getAllByTitle('Delete reels')[1]);

    expect(deleteRepo).toHaveBeenCalledWith('/workspace/group-b/reels');
    expect(onSwitchRepo).toHaveBeenCalledWith('/workspace/group-a/reels', { afterDeletion: true });
    expect(searchAtSwitch).toEqual(['']);
  });

  it.each([
    ['submission', 'repo-1'],
    ['terminal', 'repo-1'],
    ['submission', 'no-matches'],
    ['terminal', 'no-matches'],
  ])('keeps a re-analysis %s failure visible with filter %s', async (mode, query) => {
    const user = userEvent.setup();
    const start = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze)
      .mockReturnValueOnce(start.promise)
      .mockResolvedValue({ jobId: 'retry', status: 'running' });
    const stream = vi.mocked(streamAnalyzeProgress).mockImplementation(() => new AbortController());
    render(<Header availableRepos={[makeRepo(0), makeRepo(1)]} />);
    await user.click(screen.getByTestId('repo-switcher-trigger'));
    await user.click(screen.getByTitle('Re-analyze reels'));
    if (mode === 'terminal')
      await act(async () => start.resolve({ jobId: 'first', status: 'running' }));
    const input = screen.getByRole('textbox', { name: 'Search repositories...' });
    await user.type(input, query);
    expect(screen.queryAllByTestId('repo-switcher-row')).toHaveLength(query === 'repo-1' ? 1 : 0);
    if (mode === 'terminal') act(() => stream.mock.calls[0][3]('Analysis rejected'));
    else await act(async () => start.reject(new Error('Analysis rejected')));

    const alert = screen.getByRole('alert');
    expect(alert).toBeVisible();
    expect(within(alert).getByText('reels')).toBeVisible();
    expect(alert).toHaveTextContent('Analysis rejected');
    expect(input).toHaveValue(query);
    await user.clear(input);
    expect(screen.getByRole('alert')).toBe(alert);
    await user.tab();
    await user.tab();
    const retry = screen.getByTitle('Re-analyze reels');
    expect(retry).toHaveFocus();
    expect(retry).toHaveClass('focus-visible:!text-accent');
    expect(retry).toHaveAccessibleDescription(/Analysis rejected/);
    await user.tab();
    const deletion = screen.getByTitle('Delete reels');
    expect(deletion).toHaveFocus();
    expect(deletion).toHaveClass('focus-visible:!text-red-400');
    await user.tab({ shift: true });
    await user.keyboard('{Enter}');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(startAnalyze).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'identifies the failed duplicate through sorting and deletion (filtered %s)',
    async (filtered) => {
      const user = userEvent.setup();
      const first = { ...makeRepo(0), path: '/workspace/group-a/reels', id: 'opaque-a' };
      const second = { ...makeRepo(0), path: '/workspace/group-c/reels', id: 'opaque-c' };
      const diagnostic = 'Server failed to reload after analysis. Try again.';
      vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'first', status: 'running' });
      const stream = vi.mocked(streamAnalyzeProgress).mockReturnValue(new AbortController());
      const { rerender } = render(<Header availableRepos={[first, second]} />);
      await user.click(screen.getByTestId('repo-switcher-trigger'));
      await user.click(screen.getAllByTitle('Re-analyze reels')[1]);
      const input = screen.getByRole('textbox', { name: 'Search repositories...' });
      if (filtered) {
        await user.type(input, 'missing');
        expect(screen.queryByTestId('repo-switcher-row')).toBeNull();
      }
      act(() => stream.mock.calls[0][3](diagnostic));

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent('reels (2/2)');
      expect(alert).toHaveTextContent(diagnostic);
      expect(alert).not.toHaveTextContent(/workspace|group-c|opaque/);
      if (filtered) await user.clear(input);
      rerender(<Header availableRepos={[first, { ...second, name: 'renamed' }]} />);
      expect(within(alert).getByText('renamed')).toBeVisible();
      expect(screen.getByTitle('Re-analyze renamed')).toHaveAccessibleDescription(/renamed/);
      expect(screen.getByTitle('Re-analyze reels')).not.toHaveAttribute('aria-describedby');
      rerender(<Header availableRepos={[first]} />);
      expect(screen.getByRole('alert')).toHaveTextContent(diagnostic);
      expect(alert).not.toHaveTextContent(/reels|renamed/);
      expect(screen.getByTitle('Re-analyze reels')).not.toHaveAttribute('aria-describedby');

      rerender(<Header availableRepos={[first, second]} />);
      const [other, row] = screen.getAllByTestId('repo-switcher-row');
      expect(row).toHaveTextContent('(2/2)');
      expect(other).not.toHaveTextContent('(2/2)');
      rerender(<Header availableRepos={[{ ...second }, first]} />);
      expect(row).toHaveTextContent('(1/2)');
      expect(alert).toHaveTextContent('reels (1/2)');

      vi.mocked(deleteRepo).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
      vi.mocked(fetchRepos).mockResolvedValueOnce([second]).mockResolvedValueOnce([]);
      await user.click(within(other).getByTitle('Delete reels'));
      expect(deleteRepo).toHaveBeenLastCalledWith(first.path);
      rerender(<Header availableRepos={[second]} />);
      expect(screen.getByRole('alert')).toHaveTextContent(diagnostic);
      expect(within(alert).getByText('reels')).toBeVisible();
      await user.click(within(row).getByTitle('Delete reels'));
      expect(deleteRepo).toHaveBeenLastCalledWith(second.path);
      expect(screen.queryByRole('alert')).toBeNull();
    },
  );

  it.each(['submission', 'terminal'])(
    'links a re-analysis %s failure to its row and clears it on retry',
    async (mode) => {
      const repo = { ...makeRepo(0), path: '/workspace/group-b/reels' };
      const onAnalyzeComplete = vi.fn();
      const onSwitchRepo = vi.fn();
      const diagnostic = 'Could not complete analysis';
      const start = vi
        .mocked(startAnalyze)
        .mockResolvedValue({ jobId: 'retry', status: 'running' });
      const stream = vi
        .mocked(streamAnalyzeProgress)
        .mockImplementation(() => new AbortController());
      if (mode === 'submission')
        start.mockRejectedValueOnce(new BackendError(diagnostic, 400, 'client'));
      else start.mockResolvedValueOnce({ jobId: 'first', status: 'running' });
      render(
        <Header
          availableRepos={[makeRepo(0), repo]}
          onAnalyzeComplete={onAnalyzeComplete}
          onSwitchRepo={onSwitchRepo}
        />,
      );
      fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
      const [other, row] = screen.getAllByTestId('repo-switcher-row');
      const button = within(row).getByTitle('Re-analyze reels');
      await userEvent.click(button);
      if (mode === 'terminal') act(() => stream.mock.calls[0][3](diagnostic));

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(
        mode === 'submission' ? 'errors:startAnalysisFailed' : 'errors:analysisFailed',
      );
      expect(alert).toHaveTextContent(
        mode === 'submission' ? `Request failed: ${diagnostic}` : diagnostic,
      );
      expect(button).toHaveAttribute('aria-describedby', alert.id);
      expect(within(other).getByTitle('Re-analyze reels')).not.toHaveAttribute('aria-describedby');
      expect(button).toBeEnabled();
      expect(onAnalyzeComplete).not.toHaveBeenCalled();
      expect(onSwitchRepo).not.toHaveBeenCalled();

      vi.mocked(deleteRepo).mockRejectedValueOnce(new Error('Delete refused'));
      await userEvent.click(within(row).getByTitle('Delete reels'));
      await userEvent.click(button);
      if (mode === 'terminal') act(() => stream.mock.calls[0][3]('Obsolete failure'));
      expect(screen.getByRole('alert')).toHaveTextContent('Delete refused');
      expect(button).toBeDisabled();
      expect(start).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['failed', 'successful', 'during switch', 'reinstalled', 'unverified', 'inactive'])(
    'scopes a pending re-analysis error to the original installation after a switch (%s)',
    async (outcome) => {
      const active = { ...makeRepo(0), path: '/workspace/group-b/reels' };
      const other = makeRepo(1);
      const repos = [active, other];
      installedRepo = outcome === 'inactive' ? other : active;
      if (outcome === 'unverified') installedRepo = undefined;
      vi.mocked(startAnalyze).mockResolvedValueOnce({ jobId: 'pending', status: 'running' });
      const stream = vi.mocked(streamAnalyzeProgress).mockReturnValue(new AbortController());
      const { rerender } = render(<Header availableRepos={repos} repoSession={1} />);
      await userEvent.click(screen.getByTestId('repo-switcher-trigger'));
      await userEvent.click(screen.getByTitle('Re-analyze reels'));

      // Every picker attempt advances the request session. Only a successful read
      // replaces the installation, including a later return to the same path.
      if (outcome === 'successful' || outcome === 'reinstalled') installedRepo = other;
      if (outcome === 'during switch') viewMode = 'loading';
      rerender(<Header availableRepos={repos} repoSession={2} />);
      if (outcome === 'during switch') expect(screen.queryByRole('banner')).toBeNull();
      if (outcome === 'reinstalled') {
        installedRepo = { ...active };
        rerender(<Header availableRepos={repos} repoSession={3} />);
      }
      act(() => stream.mock.calls[0][3]('Refresh failed'));
      if (outcome === 'during switch') {
        // The error arrived while the original graph was still hidden behind the loader.
        expect(screen.queryByRole('alert')).toBeNull();
        installedRepo = other;
        viewMode = 'exploring';
        rerender(<Header availableRepos={repos} repoSession={2} />);
      }
      const retry = screen.getByTitle('Re-analyze reels');
      expect(retry).toBeEnabled();
      if (outcome === 'failed') {
        expect(screen.getByRole('alert')).toHaveTextContent('Refresh failed');
        expect(retry).toHaveAccessibleDescription(/Refresh failed/);
      } else expect(screen.queryByRole('alert')).toBeNull();
    },
  );

  it.each([
    ['submission', 'deletion'],
    ['terminal', 'deletion'],
    ['submission', 'session change'],
    ['terminal', 'session change'],
  ])('ignores a late re-analysis %s failure after %s', async (failureMode, mode) => {
    const repo = makeRepo(0);
    const start = Promise.withResolvers<Awaited<ReturnType<typeof startAnalyze>>>();
    vi.mocked(startAnalyze).mockReturnValueOnce(start.promise);
    const stream = vi.mocked(streamAnalyzeProgress).mockReturnValue(new AbortController());
    const { rerender } = render(<Header availableRepos={[repo]} repoSession={1} />);
    fireEvent.click(screen.getByTestId('repo-switcher-trigger'));
    await userEvent.click(screen.getByTitle('Re-analyze reels'));
    if (failureMode === 'terminal')
      await act(async () => start.resolve({ jobId: 'old', status: 'running' }));
    if (mode === 'deletion') {
      vi.mocked(deleteRepo).mockResolvedValueOnce(undefined);
      vi.mocked(fetchRepos).mockResolvedValueOnce([]);
      await userEvent.click(screen.getByTitle('Delete reels'));
    } else rerender(<Header availableRepos={[repo]} repoSession={2} />);
    if (failureMode === 'terminal') act(() => stream.mock.calls[0][3]('Late failure'));
    else await act(async () => start.reject(new Error('Late failure')));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTitle('Re-analyze reels')).toBeEnabled();
  });

  it('shows the display name, not the path identity, in the re-analyze progress label', async () => {
    vi.mocked(startAnalyze).mockResolvedValue({ jobId: 'job-1', status: 'running' });
    vi.mocked(streamAnalyzeProgress).mockReturnValue(new AbortController());

    render(
      <Header
        availableRepos={[
          { ...makeRepo(0), name: 'reels', path: '/ws/a/reels' },
          { ...makeRepo(1), name: 'reels', path: '/ws/b/reels' },
        ]}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));
    // Re-analyze the second duplicate-name row — `reanalyzing` becomes the
    // path identity '/ws/b/reels', but the label must render the name.
    await userEvent.click(screen.getAllByTitle('Re-analyze reels')[1]);

    const label = screen.getByText(/^Re-analyzing /);
    expect(label.textContent).toMatch(/^Re-analyzing reels:/);
    expect(label.textContent).not.toContain('/ws/b/reels');
  });

  it('falls back to the path basename when the re-analyzing identity is no longer listed', async () => {
    vi.mocked(startAnalyze).mockResolvedValue({ jobId: 'job-2', status: 'running' });
    vi.mocked(streamAnalyzeProgress).mockReturnValue(new AbortController());

    const { rerender } = render(
      <Header availableRepos={[{ ...makeRepo(0), name: 'reels', path: '/ws/b/reels' }]} />,
    );

    fireEvent.click(screen.getByRole('button', { name: /reels/i }));
    await userEvent.click(screen.getByTitle('Re-analyze reels'));

    // The repo list refreshes while the re-analysis is still in flight and the
    // identity disappears from it — the label degrades to the path basename.
    rerender(<Header availableRepos={[{ ...makeRepo(1), name: 'other', path: '/ws/x/other' }]} />);

    const label = screen.getByText(/^Re-analyzing /);
    expect(label.textContent).toMatch(/^Re-analyzing reels:/);
    expect(label.textContent).not.toContain('/ws/b/reels');
  });
});
