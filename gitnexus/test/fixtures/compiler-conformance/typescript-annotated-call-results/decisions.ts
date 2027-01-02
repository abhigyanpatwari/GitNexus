import { select } from './factory.js';

export function changed(flag: boolean) {
  let enabled = true;
  if (flag) enabled = false;
  return select(enabled).run();
}

export function retained(flag: boolean) {
  let enabled = true;
  if (flag) enabled = true;
  return select(enabled).run();
}

export function completed(enabled: boolean) {
  if (enabled === false) enabled = true;
  return select(enabled).run();
}

export function assigned(enabled: boolean | undefined) {
  enabled ||= true;
  return select(enabled).run();
}

export function possible(name: 'home' | 'away', flag: boolean) {
  if (flag) name = 'home';
  return select(name).run();
}

export function definite(name: 'home' | 'away') {
  if (name !== 'home') name = 'home';
  return select(name).run();
}

export function terminated(name: 'home' | 'away', flag: boolean) {
  if (flag) name = 'home';
  else { name = 'away'; throw new Error(); }
  return select(name).run();
}

export function repeated(flags: boolean[]) {
  let enabled = true;
  for (const flag of flags) {
    if (flag) enabled = true;
    select(enabled).run();
    enabled = false;
  }
}

export function overwritten(flags: boolean[]) {
  let enabled = true;
  for (const flag of flags) {
    enabled = true;
    select(enabled).run();
    enabled = false;
  }
}

const key = 'home';
export function shadowed(name: 'home' | 'away', flag: boolean) {
  { const key = 'away'; name = flag ? key : 'home'; }
  return select(name).run();
}

export function constant(name: 'home' | 'away', flag: boolean) {
  name = flag ? key : 'home';
  return select(name).run();
}

export function previous(flag: boolean) {
  let enabled = true;
  enabled = false;
  flag && (enabled = true);
  return select(enabled).run();
}

export function differentSpelling(value: 'home' | undefined, size: number) {
  {
    const \u0073ize = undefined;
    if (value?.length === size || value?.length === 4) return select(value).run();
  }
}

export function trueBranch(value: boolean) {
  if (value || value) return select(value).run();
}

export function nestedChoice(outer: boolean, inner: boolean) {
  let enabled = true;
  if (outer) {
    if (inner) enabled = true;
    else enabled = false;
  } else enabled = true;
  return select(enabled).run();
}

export function guardedChoice(flag: boolean) {
  let enabled = true;
  if (enabled) {
    if (flag) enabled = true;
  }
  return select(enabled).run();
}

export function previousChoice(flag: boolean) {
  let enabled = true;
  enabled = false;
  if (flag) {
    if (true) enabled = false;
  }
  return select(enabled).run();
}
