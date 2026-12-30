import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

// Build Invalid separately so its expected diagnostics can be checked against
// the successfully compiled Positive, Legacy and Modern projects.
function sdkProject(itemGroup = '') {
  return `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net11.0</TargetFramework>
    <LangVersion>14.0</LangVersion>
  </PropertyGroup>
${itemGroup}
</Project>`;
}

const regressionSources = {
  'Legacy/Legacy.csproj': sdkProject(),
  'Modern/Modern.csproj': sdkProject(),
  'Positive/Positive.csproj': sdkProject(`  <ItemGroup>
    <ProjectReference Include="../Legacy/Legacy.csproj" Aliases="Old" />
    <ProjectReference Include="../Modern/Modern.csproj"><Aliases>New</Aliases></ProjectReference>
  </ItemGroup>`),
  'Invalid/Invalid.csproj': sdkProject(`  <ItemGroup>
    <ProjectReference Include="../Positive/Positive.csproj" />
    <ProjectReference Include="../Legacy/Legacy.csproj" />
    <ProjectReference Include="../Modern/Modern.csproj" />
  </ItemGroup>`),
  'Legacy/Ticket.cs': `namespace Versions { public class Ticket { public Ticket(int id) {} } }`,
  'Modern/Ticket.cs': `namespace Versions { public class Ticket { public Ticket(int id) {} } }`,
  'Positive/Extern.cs': `extern alias Old;
extern alias New;
public class ExternCalls {
  public void Legacy() { _ = new Old::Versions.Ticket(1); }
  public void Modern() { _ = new New::Versions.Ticket(1); }
}`,
  'Positive/Root.cs': `public class Tile { public Tile(int id) {} }`,
  'Positive/Paint.cs': `namespace Paint { public class Tile { public Tile(int id) {} } }`,
  'Positive/Alias.cs': `using @global = Paint;
using Tint = Paint;
public class AliasCalls {
  public void EscapedRoot() { _ = new @global::Tile(1); }
  public void GlobalRoot() { _ = new global::Tile(1); }
  public void NamedAlias() { _ = new Tint::Tile(1); }
}`,
  'Positive/Globals.cs': `global using SharedKit = Kit.Real;
global using Kit.Real;`,
  'Positive/Kit.cs': `namespace Kit.Real {
  public class Crayon { public Crayon(int id) {} }
  public class Stencil { public class Mark { public Mark(int id) {} } }
}`,
  'Positive/Spare.cs': `namespace Spare {
  public class Crayon { public Crayon(int id) {} }
  public class Part { public Part(int id) {} }
  public class Mark { public Mark(int id) {} }
}`,
  'Positive/ProjectAlias.cs': `using Spare;
public class ProjectCalls {
  public void SameProject() { _ = new SharedKit.Crayon(1); }
  public void SameProjectImport() { _ = new Stencil.Mark(1); }
}`,
  'Positive/Far.cs': `namespace Shelves.Side {
  public class Cup { public Cup(int id) {} }
  public class FarOnly { public FarOnly(int id) {} }
}`,
  'Positive/Near.cs': `namespace Shelves.Room.Side { public class Cup { public Cup(int id) {} } }`,
  'Positive/Relative.cs': `namespace Shelves.Room.Client {
  public class RelativeCalls {
    public void Nearest() { _ = new Side.Cup(1); }
    public void Absolute() { _ = new global::Shelves.Side.Cup(1); }
  }
}`,
  'Positive/Nest.cs': `namespace Arbor {
  public class Nest {
    public class Branch { public class Bud { public Bud(int id) {} } }
    public void NestedType() { _ = new Branch.Bud(1); }
    public void Namespace() { _ = new global::Arbor.Branch.Bud(1); }
  }
}`,
  'Positive/NamespaceBud.cs': `namespace Arbor.Branch { public class Bud { public Bud(int id) {} } }`,
  'Positive/Ink.cs': `namespace Pigments { public class Ink { public Ink(int id) {} } }`,
  'Positive/ShadowInk.cs': `namespace Palette.Pigments { public class Ink { public Ink(int id) {} } }`,
  'Positive/Blocks.cs': `using Swatch = Pigments;
namespace Palette {
  public class BlockCalls {
    public void FileAlias() { _ = new Swatch.Ink(1); }
    public void FileType() { _ = new global::After(1); }
  }
  namespace Gallery {
    using Swatch = Pigments;
    public class GalleryCalls { public void InnerAlias() { _ = new Swatch.Ink(1); } }
  }
  namespace Studio {
    public class StudioCalls { public void SiblingAlias() { _ = new Swatch.Ink(1); } }
  }
}
namespace Palette {
  namespace Gallery {
    public class ReopenedCalls { public void OuterAlias() { _ = new Swatch.Ink(1); } }
  }
}
public class After { public After(int id) {} }`,
  'Positive/ShadowAfter.cs': `namespace Palette { public class After { public After(int id) {} } }`,
  'Positive/FileScope.cs': `using OuterInk = Pigments;
namespace Palette;
using InnerInk = Pigments;
public class FileScopeCalls {
  public void BeforeNamespace() { _ = new OuterInk.Ink(1); }
  public void AfterNamespace() { _ = new InnerInk.Ink(1); }
}`,
  'Positive/Tools.cs': `namespace Factory {
  public static class Tools { public class Tray { public class Part { public Part(int id) {} } } }
}`,
  'Positive/Frame.cs': `namespace Frames {
  public class Frame<T> { public class Insert { public Insert(int id) {} } }
}`,
  'Positive/SpareFrame.cs': `namespace Spare {
  public class SpareFrame<T> { public class Insert { public Insert(int id) {} } }
}`,
  'Positive/Imports.cs': `using static Factory.Tools;
using Closed = Frames.Frame<int>;
using Spare;
public class ImportCalls {
  public void StaticImport() { _ = new Tray.Part(1); }
  public void ClosedGenericAlias() { _ = new Closed.Insert(1); }
}`,
  'Positive/PartialA.cs': `using Spare;
namespace Split {
  public partial class Widget {
    public int Value;
    public void OtherPart() { _ = new global::Split.Widget(1); }
  }
}`,
  'Positive/PartialZ.cs': `namespace Split {
  public partial class Widget { public Widget(int value) { Value = value; } }
}`,
  'Positive/OtherWidget.cs': `namespace Spare { public class Widget { public Widget(int id) {} } }`,

  // Invalid references both copies of Versions.Ticket without extern aliases.
  'Invalid/References.cs': `public class InvalidReferences {
  public void Ambiguous() { _ = new Versions.Ticket(1); }
}`,
  // A project reference exposes public types, but does not export a global using.
  'Invalid/ProjectAlias.cs': `using Kit.Real;
public class InvalidProject {
  public void ForeignAlias() { _ = new SharedKit.Crayon(1); }
}`,
  'Invalid/ProjectNamespace.cs': `using Spare;
public class InvalidNamespace {
  public void ForeignNamespace() { _ = new Stencil.Mark(1); }
}`,
  'Invalid/Qualifiers.cs': `using Spare;
using Tint = Paint;
public class InvalidQualifiers {
  public void MissingAliasMember() { _ = new Tint::Crayon(1); }
  public void UndeclaredAlias() { _ = new Absent::Tile(1); }
}`,
  'Invalid/TypeAlias.cs': `using static Frames.Frame<int>;
using Closed = Frames.Frame<int>;
public class InvalidTypeAlias {
  public class Insert { public Insert(int id) {} }
  public void TypeAfterColon() { _ = new Closed::Insert(1); }
}`,
  'Invalid/Nearest.cs': `namespace Shelves.Room.Client {
  public class InvalidRelative { public void NearbyLacksMember() { _ = new Side.FarOnly(1); } }
}
namespace Arbor {
  public class InvalidNested {
    public class Branch {}
    public void NearbyTypeLacksMember() { _ = new Branch.Bud(1); }
  }
}`,
};

const endpoints = {
  rootTile: 'Constructor:Positive/Root.cs:Tile.Tile#1',
  paintTile: 'Constructor:Positive/Paint.cs:Tile.Tile#1',
  realCrayon: 'Constructor:Positive/Kit.cs:Crayon.Crayon#1',
  spareCrayon: 'Constructor:Positive/Spare.cs:Crayon.Crayon#1',
  stencilMark: 'Constructor:Positive/Kit.cs:Mark.Mark#1',
  spareMark: 'Constructor:Positive/Spare.cs:Mark.Mark#1',
  nearCup: 'Constructor:Positive/Near.cs:Cup.Cup#1',
  farCup: 'Constructor:Positive/Far.cs:Cup.Cup#1',
  farOnly: 'Constructor:Positive/Far.cs:FarOnly.FarOnly#1',
  nestedBud: 'Constructor:Positive/Nest.cs:Bud.Bud#1',
  namespaceBud: 'Constructor:Positive/NamespaceBud.cs:Bud.Bud#1',
  ink: 'Constructor:Positive/Ink.cs:Ink.Ink#1',
  shadowInk: 'Constructor:Positive/ShadowInk.cs:Ink.Ink#1',
  globalAfter: 'Constructor:Positive/Blocks.cs:After.After#1',
  shadowAfter: 'Constructor:Positive/ShadowAfter.cs:After.After#1',
  importedPart: 'Constructor:Positive/Tools.cs:Part.Part#1',
  sparePart: 'Constructor:Positive/Spare.cs:Part.Part#1',
  insert: 'Constructor:Positive/Frame.cs:Insert.Insert#1',
  spareInsert: 'Constructor:Positive/SpareFrame.cs:Insert.Insert#1',
  localInsert: 'Constructor:Invalid/TypeAlias.cs:Insert.Insert#1',
  partialWidget: 'Constructor:Positive/PartialZ.cs:Widget.Widget#1',
  spareWidget: 'Constructor:Positive/OtherWidget.cs:Widget.Widget#1',
  partialClass: 'Class:Positive/PartialA.cs:Widget',
  emptyBranch: 'Class:Invalid/Nearest.cs:Branch',
  legacyTicket: 'Constructor:Legacy/Ticket.cs:Ticket.Ticket#1',
  modernTicket: 'Constructor:Modern/Ticket.cs:Ticket.Ticket#1',
} as const;

// Each caller contains exactly one construction. All alternate declarations
// must exist even when the compiler rejects the site and emits no target.
type Endpoint = (typeof endpoints)[keyof typeof endpoints];
const qualifiedConstructorCases: [
  caller: string,
  expected: Endpoint | null,
  ...alternatives: Endpoint[],
][] = [
  ['Method:Positive/Alias.cs:AliasCalls.EscapedRoot#0', endpoints.paintTile, endpoints.rootTile],
  ['Method:Positive/Alias.cs:AliasCalls.GlobalRoot#0', endpoints.rootTile, endpoints.paintTile],
  ['Method:Positive/Alias.cs:AliasCalls.NamedAlias#0', endpoints.paintTile, endpoints.rootTile],
  [
    'Method:Positive/ProjectAlias.cs:ProjectCalls.SameProject#0',
    endpoints.realCrayon,
    endpoints.spareCrayon,
  ],
  [
    'Method:Positive/ProjectAlias.cs:ProjectCalls.SameProjectImport#0',
    endpoints.stencilMark,
    endpoints.spareMark,
  ],
  ['Method:Positive/Relative.cs:RelativeCalls.Nearest#0', endpoints.nearCup, endpoints.farCup],
  ['Method:Positive/Relative.cs:RelativeCalls.Absolute#0', endpoints.farCup, endpoints.nearCup],
  ['Method:Positive/Nest.cs:Nest.NestedType#0', endpoints.nestedBud, endpoints.namespaceBud],
  ['Method:Positive/Nest.cs:Nest.Namespace#0', endpoints.namespaceBud, endpoints.nestedBud],
  ['Method:Positive/Blocks.cs:BlockCalls.FileAlias#0', endpoints.ink, endpoints.shadowInk],
  ['Method:Positive/Blocks.cs:BlockCalls.FileType#0', endpoints.globalAfter, endpoints.shadowAfter],
  ['Method:Positive/Blocks.cs:GalleryCalls.InnerAlias#0', endpoints.shadowInk, endpoints.ink],
  ['Method:Positive/Blocks.cs:StudioCalls.SiblingAlias#0', endpoints.ink, endpoints.shadowInk],
  ['Method:Positive/Blocks.cs:ReopenedCalls.OuterAlias#0', endpoints.ink, endpoints.shadowInk],
  [
    'Method:Positive/FileScope.cs:FileScopeCalls.BeforeNamespace#0',
    endpoints.ink,
    endpoints.shadowInk,
  ],
  [
    'Method:Positive/FileScope.cs:FileScopeCalls.AfterNamespace#0',
    endpoints.shadowInk,
    endpoints.ink,
  ],
  [
    'Method:Positive/Imports.cs:ImportCalls.StaticImport#0',
    endpoints.importedPart,
    endpoints.sparePart,
  ],
  [
    'Method:Positive/Imports.cs:ImportCalls.ClosedGenericAlias#0',
    endpoints.insert,
    endpoints.spareInsert,
  ],
  [
    'Method:Positive/PartialA.cs:Widget.OtherPart#0',
    endpoints.partialWidget,
    endpoints.partialClass,
    endpoints.spareWidget,
  ],
  [
    'Method:Positive/Extern.cs:ExternCalls.Legacy#0',
    endpoints.legacyTicket,
    endpoints.modernTicket,
  ],
  [
    'Method:Positive/Extern.cs:ExternCalls.Modern#0',
    endpoints.modernTicket,
    endpoints.legacyTicket,
  ],

  // Invalid was compiled independently. Roslyn reports, in row order,
  // CS0433, CS0246, CS0246, CS0234, CS0432, CS0431, CS0234 and CS0426.
  [
    'Method:Invalid/References.cs:InvalidReferences.Ambiguous#0',
    null,
    endpoints.legacyTicket,
    endpoints.modernTicket,
  ],
  [
    'Method:Invalid/ProjectAlias.cs:InvalidProject.ForeignAlias#0',
    null,
    endpoints.realCrayon,
    endpoints.spareCrayon,
  ],
  [
    'Method:Invalid/ProjectNamespace.cs:InvalidNamespace.ForeignNamespace#0',
    null,
    endpoints.stencilMark,
    endpoints.spareMark,
  ],
  [
    'Method:Invalid/Qualifiers.cs:InvalidQualifiers.MissingAliasMember#0',
    null,
    endpoints.realCrayon,
    endpoints.spareCrayon,
  ],
  [
    'Method:Invalid/Qualifiers.cs:InvalidQualifiers.UndeclaredAlias#0',
    null,
    endpoints.paintTile,
    endpoints.rootTile,
  ],
  [
    'Method:Invalid/TypeAlias.cs:InvalidTypeAlias.TypeAfterColon#0',
    null,
    endpoints.insert,
    endpoints.spareInsert,
    endpoints.localInsert,
  ],
  [
    'Method:Invalid/Nearest.cs:InvalidRelative.NearbyLacksMember#0',
    null,
    endpoints.farOnly,
    endpoints.nearCup,
  ],
  [
    'Method:Invalid/Nearest.cs:InvalidNested.NearbyTypeLacksMember#0',
    null,
    endpoints.namespaceBud,
    endpoints.emptyBranch,
  ],
];

describe('C# qualified constructors across lexical scopes and project references', () => {
  const calls = usePersistedMethodCalls(regressionSources);

  it.each(qualifiedConstructorCases)('%s', (caller, expected, ...alternatives) => {
    const targets = expected === null ? [] : [expected];
    for (const id of [caller, ...targets, ...alternatives]) {
      expect(calls.declarations.has(id), `missing persisted declaration ${id}`).toBe(true);
    }
    expect(calls.targetsOf(caller)).toEqual(targets);
  });
});
