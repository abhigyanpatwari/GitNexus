namespace Tools { export function run() { return 1; } }
import handle = Tools.run;
export function main() { return handle(); }
export function local() { function handle(){ return 2; } return handle(); }
export function same(){ return Tools.run() + handle(); }
