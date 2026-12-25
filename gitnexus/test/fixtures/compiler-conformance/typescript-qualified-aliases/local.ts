namespace Tools {
  export function open() { return 1; }
}
import call = Tools.open;
export function use(){ return call() + Tools.open(); }
