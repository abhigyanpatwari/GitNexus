export function pick(value: string): void;
export function pick(value: number | null | undefined): void;
export function pick(value: unknown) {}

export class Service {
  pick(value: never): void;
  pick(value: string): void;
  pick(value: number | null | undefined): void;
  pick(value: unknown) {}
}

export function primitive(value: string): void;
export function primitive(value: number): void;
export function primitive(value: unknown) {}

export function literal(value: string): void;
export function literal(value: null): void;
export function literal(value: unknown) {}

export function field(value: { text: string }): void;
export function field(value: unknown): void;
export function field(value: unknown) {}

class WithText { read() {} }
class WithoutText { read() {} }
export function optionalField(value: { text?: string }): WithText;
export function optionalField(value: unknown): WithoutText;
export function optionalField(value: unknown): WithText | WithoutText { return new WithText(); }

export function admitsUndefined(value: { text?: undefined | string }): void;
export function admitsUndefined(value: unknown): void;
export function admitsUndefined(value: unknown) {}

export function literalToken(value: "x|y" | "z" | ''): void;
export function literalToken(value: string): void;
export function literalToken(value: unknown): void;
export function literalToken(value: unknown) {}

export function literalCount(value: -1 | 0 | 1): void;
export function literalCount(value: number): void;
export function literalCount(value: unknown): void;
export function literalCount(value: unknown) {}

export function optionalCode(value?: 1n | 2n | boolean): void;
export function optionalCode(value?: unknown): void;
export function optionalCode(value?: unknown) {}

export function optionalToken(value: "ok" | undefined): void;
export function optionalToken(value: unknown): void;
export function optionalToken(value: unknown) {}

export function grouped(value: | ('x|y' /* | */ | 'z') | 'end'): void;
export function grouped(value: string): void;
export function grouped(value: string) {}

export function disabled(value: false | undefined): void;
export function disabled(value: unknown): void;
export function disabled(value: unknown) {}

export function enabled(value: true | 'ok'): void;
export function enabled(value: unknown): void;
export function enabled(value: unknown) {}
