export interface Cell { text: string; }
export interface Heading extends Cell { key: string; }
export type Row<T extends Cell = Cell> = readonly [Heading, ...T[]];

export interface Display { format(text: string): string; }
export abstract class Formatter implements Display {
  protected prefix = '#';
  abstract format(text: string): string;
}

export class Label extends Formatter {
  #suffix = ':';
  override format(text: string) { return `${this.prefix}${text}${this.#suffix}`; }
}

export class Plain extends Formatter {
  override format(text: string) { return text; }
}
