export function left(){ interface Same{ kind: 'left' } const x: Same = {kind:'left'}; return x; } export function right(){ interface Same{ kind:'right' } const y: Same = {kind:'right'}; return y; }
export function first(){ type Flag = 'first'; const a: Flag = 'first'; return a; } export function second(){ type Flag = 'second'; const b: Flag = 'second'; return b; }
export function red(){ enum Choice { Red } const r: Choice = Choice.Red; return r; } export function blue(){ enum Choice { Blue } const b: Choice = Choice.Blue; return b; }
