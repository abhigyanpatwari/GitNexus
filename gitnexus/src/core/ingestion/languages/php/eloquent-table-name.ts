/**
 * Laravel Eloquent conventional table names: snake_case plural of the short
 * class name (Str::snake(Str::pluralStudly(class_basename($model)))).
 */

import pluralize from 'pluralize';

/** Split StudlyCase / PascalCase matching Laravel's `Str::snake(Str::pluralStudly(...))`. */
export function studlyCaseWords(studly: string): string[] {
  const spaced = studly.replace(/(.)(?=[A-Z])/gu, '$1 ').trim();
  return spaced.length === 0 ? [] : spaced.split(/\s+/);
}

export function laravelConventionTableName(shortClassName: string): string {
  const words = studlyCaseWords(shortClassName);
  if (words.length === 0) return '';
  words[words.length - 1] = pluralize(words[words.length - 1]);
  return words.map((w) => w.toLowerCase()).join('_');
}
