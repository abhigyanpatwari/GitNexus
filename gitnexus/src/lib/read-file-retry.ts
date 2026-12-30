import fs from 'node:fs/promises';

// A file saved just before an analyze run can be briefly locked by a scanner,
// sync client or editor on Windows. Retry those transient errors before giving
// up, so one locked file does not silently drop its graph node or its hash.
const TRANSIENT_READ_ERROR_CODES = new Set(['EBUSY', 'EMFILE', 'ENFILE', 'ETXTBSY']);
// On Windows a briefly locked file often reports EACCES/EPERM. On Unix those
// are permanent permission denials, so retrying them would stall every wave.
const WINDOWS_TRANSIENT_READ_ERROR_CODES = new Set(['EACCES', 'EPERM']);
const READ_RETRY_ATTEMPTS = 20;
// EACCES/EPERM on Windows also cover permanent ACL denials, so retry those
// only twice instead of waiting the full lock-retry window on every file.
const WINDOWS_PERMISSION_RETRY_ATTEMPTS = 3;
const READ_RETRY_DELAY_MS = 100;

const errorCode = (err: unknown): string | undefined =>
  (err as NodeJS.ErrnoException | undefined)?.code;

const isWindowsPermissionError = (err: unknown): boolean => {
  const code = errorCode(err);
  return process.platform === 'win32' && !!code && WINDOWS_TRANSIENT_READ_ERROR_CODES.has(code);
};

export const isTransientReadError = (err: unknown): boolean => {
  const code = errorCode(err);
  if (!code) return false;
  return TRANSIENT_READ_ERROR_CODES.has(code) || isWindowsPermissionError(err);
};

const readAttemptsFor = (err: unknown): number =>
  isWindowsPermissionError(err) ? WINDOWS_PERMISSION_RETRY_ATTEMPTS : READ_RETRY_ATTEMPTS;

/**
 * Read a file, retrying briefly while the OS reports a transient lock or
 * handle shortage. Missing paths and Unix permission denials fail at once;
 * Windows permission errors get a shorter retry budget than locks.
 */
export const readFileBufferWithRetry = async (fullPath: string): Promise<Buffer> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fs.readFile(fullPath);
    } catch (err) {
      if (!isTransientReadError(err) || attempt >= readAttemptsFor(err) - 1) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, READ_RETRY_DELAY_MS));
    }
  }
};
