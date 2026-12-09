import { describe, expect, it } from 'vitest';
import { usePersistedMethodCalls } from '../../helpers/persisted-method-calls.js';

const source = `using static Lib.Types;
namespace Lib {
    public class Types {
        public class Mode(int x) {
            public string Tag = x == 0 ? "" : "value";
            public Mode(in int x) : this(x) { Tag = "in"; }
        }
        public class Many {
            public string Tag;
            public Many(params int[] values) { Tag = "ints"; }
            public Many(params string[] values) { Tag = "strings"; }
        }
        public class Both {
            public string Tag;
            static Both() {}
            public Both() { Tag = "instance"; }
        }
    }
}
namespace Client {
    public class Calls {
        public Mode Value(int n) => new Mode(n);
        public Mode In(int n) => new Mode(in n);
        public Many Ints() => new Many(1, 2);
        public Many Strings() => new Many("a", "b");
        public Both Instance() => new Both();
    }
}`;

describe('C# overloaded constructor endpoints', () => {
  const calls = usePersistedMethodCalls({ 'Endpoint.cs': source });
  it.each([
    ['Value#1', 'Mode.Mode#1~int'],
    ['In#1', 'Mode.Mode#1~in int'],
    ['Ints#0', 'Many.Many#1~int[]'],
    ['Strings#0', 'Many.Many#1~string[]'],
    ['Instance#0', 'Both.Both#0'],
  ])('links %s to its declared overload', (method, constructor) => {
    expect(calls.targetsOf('Method:Endpoint.cs:Calls.' + method)).toEqual([
      'Constructor:Endpoint.cs:' + constructor,
    ]);
  });
  it('retains the static constructor alongside its instance constructor', () => {
    expect(calls.declarations).toContain('Constructor:Endpoint.cs:Both.Both#0~static');
  });
});
