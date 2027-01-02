#!/usr/bin/env node
function check(x: number) { return x > 0; }
function warn() {}
function cleanup() {}
export function visit(items: { id?: number }[]) {
  const pattern = /start/iu;
  scan: for (let i = 0; i < items.length; ++i) {
    const { id = 0 } = items[i];
    if (!check(id)) continue scan;
    let budget = id;
    try {
      do { if (check(--budget)) break; } while (budget);
      if (pattern.test(String(id))) throw id;
    } catch (error) {
      debugger;
      warn();
    } finally {
      cleanup();
    }
  }
  ;
}
