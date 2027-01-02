export async function assertThisMethodCallSources(
  file: string,
  assertCalls: (files: Record<string, string>, expected: string[]) => Promise<void>,
): Promise<void> {
  const nestedLayout = `Function:${file}:Widget.layout@3:2`;
  await assertCalls(
    {
      [file]: `function setup() {}
function Widget() {
  setup();
  function layout() { return []; }
  this.layout = function () { return layout(); };
  this.arrow =
    () => layout();
  this.generator = function* () { yield layout(); };
  layout();
}
function OtherWidget() { this.layout = () => setup(); }
`,
    },
    [
      `Function:${file}:Widget -> ${nestedLayout}`,
      `Function:${file}:Widget -> Function:${file}:setup`,
      `Method:${file}:OtherWidget.layout@10:25 -> Function:${file}:setup`,
      `Method:${file}:Widget.arrow@5:2 -> ${nestedLayout}`,
      `Method:${file}:Widget.generator@7:2 -> ${nestedLayout}`,
      `Method:${file}:Widget.layout@4:2 -> ${nestedLayout}`,
    ],
  );
}
