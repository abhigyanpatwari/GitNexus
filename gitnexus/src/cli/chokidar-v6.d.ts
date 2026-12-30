// The optional backend may be absent at build time. Both versions implement
// the watcher's public operations but use different private class fields.
declare module 'chokidar-v6' {
  export const watch: import('./watch-backend.js').Watch;
}
