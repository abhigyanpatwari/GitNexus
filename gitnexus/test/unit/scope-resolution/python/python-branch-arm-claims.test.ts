/**
 * Name claims of a parameter's rebinding inside branch arms (#4483). The claim
 * is hidden from later arms that never run after its own, and visible again
 * after the branch joins. `except*` handlers are not such arms: every handler
 * that matches part of an exception group runs, in order.
 */
import { describe, expect, it } from 'vitest';
import { selectClaimsAtScope, type Scope } from 'gitnexus-shared';
import { pythonProvider } from '../../../../src/core/ingestion/languages/python.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

/** The rebinding's claim, or the hoisted parameter's, selected at `line`:`col`. */
function claimAt(source: string, line: number, col: number): 'rebinding' | 'parameter' {
  const parsed = extractParsedFile(pythonProvider, source, 'arms.py');
  expect(parsed).toBeDefined();
  const fn = parsed!.scopes.find((scope) => scope.kind === 'Function') as Scope;
  const selected = selectClaimsAtScope(fn, 'l', { position: { startLine: line, startCol: col } });
  expect(selected.claims).toHaveLength(1);
  return selected.claims[0]!.hoisted === true ? 'parameter' : 'rebinding';
}

describe('Python branch-arm name claims (#4483)', () => {
  it('keeps an except* handler rebinding visible in a later except* handler', () => {
    const source = `def f(l):
    try:
        pass
    except* ValueError:
        l = 1
    except* KeyError:
        l.m()
`;
    expect(claimAt(source, 7, 8)).toBe('rebinding');
  });

  it('hides an except* handler rebinding from the else, which runs after no handler', () => {
    const source = `def f(l):
    try:
        pass
    except* ValueError:
        l = 1
    except* KeyError:
        l.m()
    else:
        l.m()
    l.m()
`;
    expect(claimAt(source, 7, 8)).toBe('rebinding');
    expect(claimAt(source, 9, 8)).toBe('parameter');
    expect(claimAt(source, 10, 4)).toBe('rebinding');
  });

  it('hides an except handler rebinding from a later except handler', () => {
    const source = `def f(l):
    try:
        pass
    except ValueError:
        l = 1
    except KeyError:
        l.m()
    l.m()
`;
    expect(claimAt(source, 7, 8)).toBe('parameter');
    expect(claimAt(source, 8, 4)).toBe('rebinding');
  });

  it('shows a returning try body rebinding in its finally, and hides it past the try', () => {
    const source = `def f(l, c):
    if c:
        try:
            l = 1
            return
        finally:
            l.m()
    l.m()
`;
    expect(claimAt(source, 7, 12)).toBe('rebinding');
    expect(claimAt(source, 8, 4)).toBe('parameter');
  });

  it('shows a returning handler rebinding in the finally, and hides it past the try', () => {
    const source = `def f(l):
    try:
        pass
    except ValueError:
        l = 1
        return
    except KeyError:
        l.m()
    finally:
        l.m()
    l.m()
`;
    expect(claimAt(source, 8, 8)).toBe('parameter');
    expect(claimAt(source, 10, 8)).toBe('rebinding');
    expect(claimAt(source, 11, 4)).toBe('parameter');
  });

  it('shows a returning else rebinding in the finally, and hides it past the try', () => {
    const source = `def f(l):
    try:
        pass
    except ValueError:
        pass
    else:
        l = 1
        return
    finally:
        l.m()
    l.m()
`;
    expect(claimAt(source, 10, 8)).toBe('rebinding');
    expect(claimAt(source, 11, 4)).toBe('parameter');
  });

  it('carries a returning handler rebinding past the loop when the finally breaks', () => {
    const source = `def f(l, xs):
    for x in xs:
        try:
            pass
        except ValueError:
            l = 1
            return
        finally:
            break
        l.m()
    l.m()
`;
    expect(claimAt(source, 10, 8)).toBe('parameter');
    expect(claimAt(source, 11, 4)).toBe('rebinding');
  });

  it('shows an except* handler raising rebinding in the later handler and finally only', () => {
    const source = `def f(l, c):
    try:
        pass
    except* ValueError:
        if c:
            l = 1
            raise
    except* KeyError:
        l.m()
    finally:
        l.m()
    l.m()
`;
    expect(claimAt(source, 9, 8)).toBe('rebinding');
    expect(claimAt(source, 11, 8)).toBe('rebinding');
    expect(claimAt(source, 12, 4)).toBe('parameter');
  });

  it('orders nested arms: hidden in each later arm, visible after each join', () => {
    const source = `def f(l, c, d):
    if c:
        if d:
            l = 1
        else:
            l.m()
        l.m()
    else:
        l.m()
    l.m()
`;
    expect(claimAt(source, 6, 12)).toBe('parameter');
    expect(claimAt(source, 7, 8)).toBe('rebinding');
    expect(claimAt(source, 9, 8)).toBe('parameter');
    expect(claimAt(source, 10, 4)).toBe('rebinding');
  });
});
