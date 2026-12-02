// A class whose name is also a local callable in grouped.ts. Importing it with
// `import type` must not make `(Factory)()` look like a cast to it.
export class Factory {
  save(): boolean {
    return true;
  }
}
