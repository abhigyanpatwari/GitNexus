// A real `Wrapped` behind a barrel that also re-exports modules whose
// default is an alias named `Wrapped`: `export *` skips defaults, so the
// barrel's `Wrapped` is this function (#4382 review).
export function Wrapped(): string {
  return 'real';
}
