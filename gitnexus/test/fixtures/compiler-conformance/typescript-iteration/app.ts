export function 数据() {return 'ok';}
export function fallback(){return 0;}
export async function* asyncRun() {yield await 数据();}
export function* syncRun() {yield* 数据();}
export async function call(){
  const promise = asyncRun().next();
  const payload = (await promise).value ?? fallback();
  for await (const item of asyncRun()) {
    if (item.length) 数据();
  }
  return payload;
}
await call();
