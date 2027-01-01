import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { backendCooldownKey, getGraphRetryAt } from '../services/backend-client';

function watchRetryFocus(restored: HTMLElement | null, signal: AbortSignal) {
  let editing = false;
  // A new focus choice during Retry takes precedence, even on returning
  // to the same control. Disabling a control can blur it without a focusin.
  const keepEditingFocus = () => {
    editing = true;
  };
  // A collapsed caret can move without input or select. Compare the range
  // even if the response beats the browser's queued selectionchange event.
  const editor =
    restored instanceof HTMLTextAreaElement || restored instanceof HTMLInputElement
      ? restored
      : null;
  const start = editor?.selectionStart;
  const end = editor?.selectionEnd;
  const moved = () => editor?.selectionStart !== start || editor?.selectionEnd !== end;
  editor?.addEventListener(
    'selectionchange',
    () => {
      if (moved()) keepEditingFocus();
    },
    { signal },
  );
  restored?.addEventListener('input', keepEditingFocus, { once: true, signal });
  restored?.addEventListener('select', keepEditingFocus, { once: true, signal });
  if (restored) document.addEventListener('focusin', keepEditingFocus, { once: true, signal });

  return () =>
    !editing &&
    restored !== null &&
    !moved() &&
    (document.activeElement === restored ||
      (document.activeElement === document.body && restored.matches(':disabled')));
}

// An early heartbeat interruption or a slow response body must not restart
// Retry-After. Count down to the time we observed at the response headers.
export function useRetryDeadline(deadline = 0) {
  const [seconds, setSeconds] = useState(0);
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const remaining = Math.max(0, deadline - Date.now());
      const next = Math.ceil(remaining / 1000);
      setSeconds(next);
      // Wake on the next whole-second boundary, including a partial first second.
      if (next > 0) timer = setTimeout(tick, remaining - (next - 1) * 1000);
    };
    tick();
    return () => clearTimeout(timer);
  }, [deadline]);
  return seconds;
}

export function useAnalysisRetry(focusDismiss = false) {
  const repoRetryAt = useRef(new Map<string, number>());
  const retryFocus = useRef<HTMLElement | null>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const dismissButton = useRef<HTMLButtonElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (focusDismiss) dismissButton.current?.focus();
  }, [focusDismiss]);
  const restoreRetryFocus = () => {
    const target = retryFocus.current;
    if (target?.isConnected) {
      target.focus();
      if (document.activeElement === target) return target;
    }
    // An attached control can have become disabled during the cooldown.
    mainRef.current?.focus();
    return mainRef.current;
  };

  const beginRetryFocus = (signal: AbortSignal, retry: boolean, restore: boolean) => {
    if (!retry) {
      const active = document.activeElement;
      // A new analysis can replace a focused banner before its cooldown ends.
      // Return to the original trigger before removing either button.
      if (active === dismissButton.current || active === retryButton.current) {
        restoreRetryFocus();
      } else {
        retryFocus.current =
          active instanceof HTMLElement && active !== document.body ? active : null;
      }
    }

    return watchRetryFocus(retry && restore ? restoreRetryFocus() : null, signal);
  };
  const repoCooldown = useCallback((url: string) => {
    const key = backendCooldownKey(url);
    const retryDeadline = () => Math.max(getGraphRetryAt(url), repoRetryAt.current.get(key) ?? 0);
    const onRetryAt = (deadline: number) => {
      repoRetryAt.current.set(key, Math.max(repoRetryAt.current.get(key) ?? 0, deadline));
    };
    if (retryDeadline() <= Date.now()) repoRetryAt.current.delete(key);
    return { retryDeadline, onRetryAt };
  }, []);
  return { retryButton, dismissButton, mainRef, restoreRetryFocus, beginRetryFocus, repoCooldown };
}
