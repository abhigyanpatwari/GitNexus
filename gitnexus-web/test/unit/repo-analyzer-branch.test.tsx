import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { RepoAnalyzer } from '../../src/components/RepoAnalyzer';
import { i18nReady } from '../../src/i18n';
import {
  startAnalyze,
  streamAnalyzeProgress,
  BackendError,
} from '../../src/services/backend-client';

vi.mock('../../src/services/backend-client', () => ({
  BackendError: class BackendError extends Error {
    constructor(
      message: string,
      public readonly status: number,
      public readonly code: string,
      public readonly retryAfterMs?: number,
    ) {
      super(message);
      this.name = 'BackendError';
    }
  },
  startAnalyze: vi.fn(),
  cancelAnalyze: vi.fn(),
  fetchRepos: vi.fn(),
  streamAnalyzeProgress: vi.fn(),
  uploadFolder: vi.fn(),
}));

const JOB = { jobId: 'job-branch-test', status: 'queued' };

beforeEach(async () => {
  await i18nReady;
  vi.clearAllMocks();
  vi.mocked(startAnalyze).mockResolvedValue(JOB);
  vi.mocked(streamAnalyzeProgress).mockReturnValue(new AbortController());
});

afterEach(() => {
  vi.useRealTimers();
});

describe('RepoAnalyzer branch selector', () => {
  it('passes trimmed branch when a branch name is typed', async () => {
    render(<RepoAnalyzer variant="onboarding" onComplete={vi.fn()} />);

    const urlInput = screen.getByPlaceholderText('https://github.com/owner/repo');
    const branchInput = screen.getByPlaceholderText('main');

    fireEvent.change(urlInput, { target: { value: 'https://github.com/owner/repo' } });
    fireEvent.change(branchInput, { target: { value: '  feature/cool-feature  ' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Analyze Repository/i }));
    });

    expect(startAnalyze).toHaveBeenCalledWith({
      url: 'https://github.com/owner/repo',
      branch: 'feature/cool-feature',
    });
  });

  it('omits branch when input is left empty or whitespace-only', async () => {
    render(<RepoAnalyzer variant="onboarding" onComplete={vi.fn()} />);

    const urlInput = screen.getByPlaceholderText('https://github.com/owner/repo');
    const branchInput = screen.getByPlaceholderText('main');

    fireEvent.change(urlInput, { target: { value: 'https://github.com/owner/repo' } });
    fireEvent.change(branchInput, { target: { value: '   ' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Analyze Repository/i }));
    });

    expect(startAnalyze).toHaveBeenCalledWith({
      url: 'https://github.com/owner/repo',
    });
  });

  it('resets branch field when switching tabs', () => {
    render(<RepoAnalyzer variant="onboarding" onComplete={vi.fn()} />);

    const branchInput = screen.getByPlaceholderText('main') as HTMLInputElement;
    fireEvent.change(branchInput, { target: { value: 'release/v1.0' } });
    expect(branchInput.value).toBe('release/v1.0');

    // Switch to GitLab tab then back to GitHub
    fireEvent.click(screen.getByRole('tab', { name: /GitLab/i }));
    fireEvent.click(screen.getByRole('tab', { name: /GitHub/i }));

    const updatedBranchInput = screen.getByPlaceholderText('main') as HTMLInputElement;
    expect(updatedBranchInput.value).toBe('');
  });

  it('surfaces backend 400 validation error when startAnalyze rejects', async () => {
    vi.mocked(startAnalyze).mockRejectedValueOnce(
      new BackendError('branch name contains control characters', 400, 'client'),
    );

    render(<RepoAnalyzer variant="onboarding" onComplete={vi.fn()} />);

    const urlInput = screen.getByPlaceholderText('https://github.com/owner/repo');
    const branchInput = screen.getByPlaceholderText('main');

    fireEvent.change(urlInput, { target: { value: 'https://github.com/owner/repo' } });
    fireEvent.change(branchInput, { target: { value: 'bad\u0000branch' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Analyze Repository/i }));
    });

    const errorMessage = await screen.findByText(/branch name contains control characters/i);
    expect(errorMessage).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try again/i })).toBeInTheDocument();
  });
});
