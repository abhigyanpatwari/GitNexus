import {
  describe,
  expect,
  it,
  findDanglingEdges,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import type { PipelineResult } from '../../../support/fixtures.js';

const idsIn = (result: PipelineResult, file: string) => {
  const ids: string[] = [];
  result.graph.forEachNode((node) => {
    if (node.properties.filePath === file && node.label !== 'File') ids.push(node.id);
  });
  return ids.sort();
};

describe('C#: partial declarations are one type, not a name collision', () => {
  const single = useFixture('csharp-partial-one', {
    'W.cs': 'namespace App;\npublic partial class Widget { public void Paint() {} }\n',
  });
  const split = useFixture('csharp-partial-two', {
    'W.cs':
      'namespace App;\npublic partial class Widget { public void Paint() {} }\n' +
      'public partial class Widget { public void Resize() {} }\n',
  });
  const clash = useFixture('csharp-partial-clash', {
    'W.cs':
      'namespace App;\npublic partial class Widget { public void Paint() {} }\n' +
      'public partial class Widget { public void Resize() {} }\n' +
      'public class Box { public class Widget { public void Fold() {} } }\n',
  });

  it('keeps the class and member ids when a second partial is added', () => {
    expect(idsIn(single(), 'W.cs')).toEqual([
      'Class:W.cs:Widget',
      'Method:W.cs:Widget.Paint#0',
      'Namespace:W.cs:App',
    ]);
    expect(idsIn(split(), 'W.cs')).toEqual([
      'Class:W.cs:Widget',
      'Method:W.cs:Widget.Paint#0',
      'Method:W.cs:Widget.Resize#0',
      'Namespace:W.cs:App',
    ]);
  });

  it('still qualifies a partial type when another type shares its name', () => {
    const owners = getRelationships(clash(), 'HAS_METHOD')
      .map((edge) => `${edge.rel.sourceId} -> ${edge.rel.targetId}`)
      .sort();
    expect(owners).toEqual([
      'Class:W.cs:App.Box.Widget -> Method:W.cs:App.Box.Widget.Fold#0',
      'Class:W.cs:App.Widget -> Method:W.cs:App.Widget.Paint#0',
      'Class:W.cs:App.Widget -> Method:W.cs:App.Widget.Resize#0',
    ]);
    expect(findDanglingEdges(clash())).toEqual([]);
  });
});
