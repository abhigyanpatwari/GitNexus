import { readFileSync } from 'node:fs';
import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';

type Binding = readonly [caller: string, member: string, target: string, declaration?: string];
type Refusal = readonly [caller: string, member: string, reason: string, detail?: string];

function checkInvocations(
  directory: string,
  filenames: readonly string[],
  bindings: readonly Binding[],
  refusals: readonly Refusal[] = [],
  family = 'csharp-extension-invocation',
): void {
  describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp))(directory, () => {
    const files = Object.fromEntries(
      filenames.map((file) => [
        file,
        readFileSync(
          new URL(`../../../../../test/fixtures/${family}/${directory}/${file}`, import.meta.url),
          'utf8',
        ),
      ]),
    );
    const result = useFixture(directory, files);
    function targets(caller: string, member: string) {
      return getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === caller && edge.target === member)
        .map((edge) => edge.rel.targetId);
    }
    it.each(bindings)(
      '%s calls %s on its declaring type',
      (caller, member, target, declaration) => {
        expect(targets(caller, member)).toEqual([target]);
        if (declaration) {
          const node = result().graph.getNode(target)?.properties;
          const line =
            node?.filePath && node.startLine !== undefined
              ? files[node.filePath]?.split('\n')[node.startLine]
              : undefined;
          expect(line).toContain(declaration);
        }
      },
    );
    it.each(refusals)('%s refuses %s', (caller, member, reason, detail) => {
      const outcome = result().resolutionOutcomes?.find((entry) => {
        if (entry.kind !== 'suppressed' || entry.siteKind !== 'call' || entry.name !== member)
          return false;
        if (entry.callerId) return entry.callerId.includes('.' + caller + '#');
        const line = files[entry.filePath]?.split('\n').at(entry.range.startLine - 1);
        return line?.includes(caller + '(');
      });
      expect({ targets: targets(caller, member), outcome }).toEqual({
        targets: [],
        outcome: expect.objectContaining(detail ? { reason, detail } : { reason }),
      });
    });
  });
}

checkInvocations(
  'conversion-arguments',
  ['Program.cs', 'StaticExtensions.cs'],
  [
    ['FromNamed', 'Select', 'Method:Program.cs:Ext.Select#3~R,int,string'],
    ['NamedText', 'Pack', 'Method:Program.cs:Ext.Pack#2'],
    ['NamedElement', 'Pack', 'Method:Program.cs:R.Pack'],
    ['NamedNull', 'Pack', 'Method:Program.cs:R.Pack'],
    ['NamedArray', 'Pack', 'Method:Program.cs:R.Pack'],
    ['ScalarForArray', 'Only', 'Method:Program.cs:Ext.Only#2'],
    ['NullForArray', 'Only', 'Method:Program.cs:R.Only#1'],
    ['FromFileScoped', 'Visible', 'Method:StaticExtensions.cs:StaticExtensions.Visible'],
    ['FromNull', 'Take', 'Method:Program.cs:Ext.Take#2'],
    ['FromDelegate', 'Boxed', 'Method:Program.cs:Ext.Boxed#2'],
    ['FromVariable', 'Narrow', 'Method:Program.cs:Ext.Narrow#2'],
    ['FromLocal', 'Narrow', 'Method:Program.cs:Ext.Narrow#2'],
    ['FromConstant', 'Narrow', 'Method:Program.cs:R.Narrow#1'],
  ],
);

checkInvocations(
  'arrays',
  ['Program.cs', 'Rejected.cs'],
  [
    ['QualifiedArray', 'Qualified', 'Method:Program.cs:Ext.Qualified#2'],
    ['ArrayReceiver', 'Kind', 'Method:Program.cs:Ext.Kind#1'],
    ['LocalArrayReceiver', 'Kind', 'Method:Program.cs:Ext.Kind#1'],
    ['CovariantReceiver', 'Names', 'Method:Program.cs:Ext.Names#1'],
    ['SpecificReceiver', 'Narrow', 'Method:Program.cs:Ext.Narrow#1'],
    ['MatrixReceiver', 'Grid', 'Method:Program.cs:Ext.Grid#1'],
    ['ObjectReceiver', 'Kind', 'Method:Program.cs:Fallback.Kind#1'],
    ['NullableArray', 'NullableElements', 'Method:Program.cs:Ext.NullableElements#2'],
    ['DelegateArray', 'NullableElements', 'Method:Program.cs:Ext.NullableElements#2'],
    ['RedundantInterfaces', 'Specific', 'Method:Program.cs:InterfaceExtensions.Specific#1~IChild'],
    ['NullableStrings', 'NullableElements', 'Method:Program.cs:Ext.NullableElements#2'],
    ['OutForward', 'Forward', 'Method:Program.cs:Ext.Forward#2'],
    ['NullableRef', 'RefText', 'Method:Program.cs:Ext.RefText#2'],
    ['NullableArrayRef', 'RefTexts', 'Method:Program.cs:Ext.RefTexts#2'],
    ['ExactArray', 'Exact', 'Method:Program.cs:Ext.Exact#2'],
    ['NormalParams', 'Covariant', 'Method:Program.cs:Ext.Covariant'],
    ['ExpandedParams', 'Covariant', 'Method:Program.cs:Ext.Covariant'],
    ['BestArray', 'Ranked', 'Method:Program.cs:Ext.Ranked#2~Receiver,Child[,]'],
  ],
  [
    ['WrongReceiverRank', 'Grid', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
    ['NoArrayBoxing', 'Names', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
    ['ShadowedArray', 'Shadowed', 'overload-unknown', 'csharp-extension-method-unknown'],
    ['ShadowedBase', 'LocalBase', 'overload-unknown', 'csharp-extension-method-unknown'],
    [
      'NullableValueRef',
      'RefValues',
      'overload-inapplicable',
      'csharp-extension-method-inapplicable',
    ],
    [
      'NullableValueArray',
      'NullableElements',
      'overload-inapplicable',
      'csharp-extension-method-inapplicable',
    ],
    ['ReadonlyForward', 'Forward', 'overload-inapplicable'],
    ['WrongRank', 'Exact', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
    ['WrongElement', 'Exact', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
  ],
);

checkInvocations(
  'boxing',
  ['Program.cs', 'Rejected.cs'],
  [
    ['StructBox', 'Box', 'Method:Program.cs:Ext.Box#2'],
    ['RecordStructBox', 'Box', 'Method:Program.cs:Ext.Box#2'],
    ['RecordClassObject', 'Box', 'Method:Program.cs:Ext.Box#2'],
  ],
  [['RefStructBox', 'Box', 'overload-inapplicable', 'csharp-extension-method-inapplicable']],
);

checkInvocations(
  'review-nullable',
  ['Types.cs', 'Calls.cs', 'Rejected.cs'],
  [
    ['Record', 'Read', 'Method:Types.cs:Methods.Read#2'],
    ['RecordClass', 'Print', 'Method:Types.cs:Methods.Print#2'],
    ['NullableStruct', 'Maybe', 'Method:Types.cs:Methods.Maybe#2'],
    ['Narrower', 'Pick', 'Method:Types.cs:Methods.Pick#2~Ticket,Label'],
    ...[
      'Reference',
      'Interface',
      'Boxed',
      'Root',
      'Null',
      'NullableReference',
      'NullableValue',
      'NullableInt',
    ].map((caller): Binding => [caller, 'Box', 'Method:Types.cs:Methods.Box#2']),
  ],
  [
    ['ValueNull', 'Value', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
    ['RefLike', 'Box', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
  ],
);

// Every spelling of the root class ends the base chain; a source type named Object does not.
checkInvocations(
  'object-bases',
  ['Program.cs'],
  [
    ['FromLower', 'Pick', 'Method:Program.cs:Ext.Pick#1~Lower'],
    ['FromQualified', 'Pick', 'Method:Program.cs:Ext.Pick#1~Qualified'],
    ['FromGlobal', 'Pick', 'Method:Program.cs:Ext.Pick#1~Global'],
    ['FromImported', 'Pick', 'Method:Program.cs:Ext.Pick#1~Imported'],
    ['FromMixed', 'Pick', 'Method:Program.cs:Ext.Pick#1~Mixed'],
    ['FromDeep', 'Pick', 'Method:Program.cs:Ext.Pick#1~Qualified'],
    ['Run', 'Pick', 'Method:Program.cs:ShadowExt.Pick#1'],
  ],
  [['Wrong', 'Plain', 'overload-inapplicable', 'csharp-extension-method-inapplicable']],
);

// A method with a native integer formal is inapplicable when another argument cannot convert,
// so the extension method of the same name runs (Roslyn binds Ext.A, Ext.D and Ext.E).
checkInvocations(
  'native-multi',
  ['Program.cs', 'Shadow.cs'],
  [
    ['InOrder', 'Choose', 'Method:Shadow.cs:NativeExtensions.Choose#3'],
    ['Reordered', 'Choose', 'Method:Shadow.cs:NativeExtensions.Choose#3'],
    ['Mixed', 'Choose', 'Method:Shadow.cs:NativeExtensions.Choose#3'],
    ['BInst', 'B', 'Method:Program.cs:R.B#1'],
    ['AInst', 'A', 'Method:Program.cs:R.A#2'],
    ['CInst', 'C', 'Method:Program.cs:R.C#2'],
    ['EInst', 'E', 'Method:Program.cs:R.E#2'],
    ['AExt', 'A', 'Method:Program.cs:Ext.A#3'],
    ['DExt', 'D', 'Method:Program.cs:Ext.D#4'],
    ['EExt', 'E', 'Method:Program.cs:Ext.E#3'],
  ],
  [
    ['CBad', 'C', 'overload-inapplicable', 'incompatible-argument'],
    ['AArity', 'A', 'overload-inapplicable', 'incompatible-argument'],
  ],
);

checkInvocations(
  'out-declarations',
  ['Program.cs'],
  [
    ['Typed', 'Writing', 'Method:Program.cs:Ext.Writing#2~Ticket,out int'],
    ['Inferred', 'Writing', 'Method:Program.cs:Ext.Writing#2~Ticket,out int'],
    ['Text', 'Mixed', 'Method:Program.cs:Ext.Mixed#2~Ticket,out string'],
  ],
  [
    ['Wide', 'Writing', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
    ['WrongMode', 'Mixed', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
  ],
);

checkInvocations(
  'review-array-members',
  ['Program.cs'],
  [
    ['Named', 'Pick', 'Method:Program.cs:Extensions.Pick#2'],
    ['Zero', 'Empty', 'Method:Program.cs:Service.Empty#0'],
    ['Overloaded', 'F', 'Method:Program.cs:Service.F#1~int'],
    ['Small', 'Pick', 'Method:Program.cs:Service.Pick#1'],
    ['Reordered', 'Swap', 'Method:Program.cs:Service.Swap#2'],
    ['TooLarge', 'Swap', 'Method:Program.cs:Extensions.Swap#3'],
    ['ShowOther', 'ToString', 'Method:Program.cs:Extensions.ToString#2'],
    ['Vector', 'Kind', 'Method:Program.cs:Extensions.Kind#1'],
    ['Matrix', 'Kind', 'Method:Program.cs:Extensions.Kind#1'],
    ['Imported', 'BaseArray', 'Method:Program.cs:Extensions.BaseArray#1'],
    ['Nullable', 'Maybe', 'Method:Program.cs:Extensions.Maybe#2'],
    ['NullableRecord', 'Distance', 'Method:Program.cs:Extensions.Distance#2'],
    ['PositiveLong', 'Wide', 'Method:Program.cs:Extensions.Wide#2'],
  ],
  [
    ['Show', 'ToString', 'overload-unknown', 'csharp-array-instance-member'],
    ['Dimension', 'GetLength', 'overload-unknown', 'csharp-array-instance-member'],
    ['NativeShadow', 'GetLength', 'overload-unknown', 'csharp-array-instance-member'],
    ['ConvertedIndex', 'GetLength', 'overload-unknown', 'csharp-array-instance-member'],
    ['QualifiedIndices', 'GetValue', 'overload-unknown', 'csharp-array-instance-member'],
    ['GlobalIndices', 'GetValue', 'overload-unknown', 'csharp-array-instance-member'],
    ['Equal', 'Equals', 'overload-unknown', 'csharp-array-instance-member'],
  ],
);

checkInvocations(
  'review-array-interfaces',
  ['Program.cs', 'Rejected.cs', 'Copy.cs', 'Collections.cs', 'Ambiguity.cs', 'ZeroIndices.cs'],
  [
    ['Vector', 'Enumerate', 'Method:Collections.cs:CollectionExtensions.Enumerate#1'],
    ['Rectangular', 'Collect', 'Method:Collections.cs:CollectionExtensions.Collect#1'],
    ['Explicit', 'View', 'Method:Collections.cs:CollectionExtensions.View#1'],
    ['BestList', 'Pick', 'Method:Collections.cs:CollectionExtensions.Pick#1'],
    ['BestArray', 'Rank', 'Method:Collections.cs:CollectionExtensions.Rank#1'],
    ['Second', 'Accept', 'Method:Collections.cs:CollectionExtensions.Accept#2'],
    ['NamedElements', 'Select', 'Method:Collections.cs:OtherCollections.Select#1'],
    ['Integers', 'Select', 'Method:Collections.cs:CollectionExtensions.Select#1'],
    ['KnownClass', 'Place', 'Method:Ambiguity.cs:Parts.Place#2'],
    ['KnownDelegate', 'Invoke', 'Method:Ambiguity.cs:Parts.Invoke#2'],
    ['ToObject', 'CopyTo', 'Method:Copy.cs:CopyExtensions.CopyTo#3'],
    ['ToUnrelated', 'CopyTo', 'Method:Copy.cs:CopyExtensions.CopyTo#3'],
    ['Covariant', 'Sequence', 'Method:Program.cs:Extensions.Sequence#1'],
    ['ValueArray', 'Sequence', 'Method:Program.cs:Fallback.Sequence#1'],
    ['PrimitiveArray', 'SelectArray', 'Method:Program.cs:Fallback.SelectArray#1'],
    ['NullableArray', 'SelectArray', 'Method:Program.cs:Fallback.SelectArray#1'],
    ['CustomArray', 'SelectArray', 'Method:Program.cs:Extensions.SelectArray#1'],
    ['StringArray', 'SelectArray', 'Method:Program.cs:Fallback.SelectArray#1'],
    ['ObjectArray', 'SelectArray', 'Method:Program.cs:Fallback.SelectArray#1'],
    ['NullableIdentity', 'Maybe', 'Method:Program.cs:Extensions.Maybe#1'],
    ['NullableLocal', 'Maybe', 'Method:Program.cs:Extensions.Maybe#1'],
    ['AnnotatedReference', 'SelectArray', 'Method:Program.cs:Extensions.SelectArray#1'],
    ['NoLift', 'Maybe', 'Method:Program.cs:Fallback.Maybe#1'],
    ['NoUnwrap', 'Plain', 'Method:Program.cs:Fallback.Plain#1'],
    ['OtherStruct', 'Maybe', 'Method:Program.cs:Fallback.Maybe#1'],
    ['NoBox', 'Reference', 'Method:Program.cs:Fallback.Reference#1'],
    ['ReferenceArray', 'Reference', 'Method:Program.cs:Extensions.Reference#1'],
    ['Matrix', 'Sequence', 'Method:Program.cs:Fallback.Sequence#1'],
    ['SameElement', 'Same', 'Method:Program.cs:Extensions.Same#1'],
    ['MutableArray', 'Mutable', 'Method:Program.cs:Extensions.Mutable#1'],
    ['Vectors', 'Nested', 'Method:Program.cs:Extensions.Nested#1'],
    ['Values', 'Nested', 'Method:Program.cs:Fallback.Nested#1'],
    ['Matrices', 'Nested', 'Method:Program.cs:Fallback.Nested#1'],
    ['Label', 'GetValue', 'Method:Program.cs:Extensions.GetValue#2~int[],string'],
  ],
  [
    ['Index', 'GetValue', 'overload-unknown', 'csharp-array-instance-member'],
    ['ReadEmpty', 'GetValue', 'overload-unknown', 'csharp-array-instance-member'],
    ['WriteEmpty', 'SetValue', 'overload-unknown', 'csharp-array-instance-member'],
    ['TwoIndices', 'GetValue', 'overload-unknown', 'csharp-array-instance-member'],
    ['Assign', 'SetValue', 'overload-unknown', 'csharp-array-instance-member'],
    ['EscapedAssign', 'SetValue', 'overload-unknown', 'csharp-array-instance-member'],
    ['EscapedRead', 'GetValue', 'overload-unknown', 'csharp-array-instance-member'],
    ['Copy', 'CopyTo', 'overload-unknown', 'csharp-array-instance-member'],
    ['ToArray', 'CopyTo', 'overload-unknown', 'csharp-array-instance-member'],
    ['ToLong', 'CopyTo', 'overload-unknown', 'csharp-array-instance-member'],
    ['ToConvertible', 'CopyTo', 'overload-unknown', 'csharp-array-instance-member'],
    ['Shadow', 'LocalOnly', 'overload-unknown', 'csharp-extension-method-unknown'],
    ['Collision', 'Shadowed', 'overload-unknown', 'csharp-extension-method-unknown'],
    ['Ambiguous', 'Place', 'overload-unknown', 'csharp-extension-method-unknown'],
  ],
);

checkInvocations(
  'review-lookup',
  ['Program.cs'],
  [
    ['Outside', 'Go', 'Method:Program.cs:Base.Go#1'],
    ['Own', 'Go', 'Method:Program.cs:Derived.Go#1'],
    ['OnlyExtension', 'Mark', 'Method:Program.cs:Extensions.Mark#1'],
  ],
);

checkInvocations(
  'members',
  ['Bases.cs', 'Parts.cs', 'Calls.cs', 'Overloads.cs', 'Rejected.cs'],
  [
    ['StaticGroup', 'Choose', 'Method:Overloads.cs:OverloadExtensions.Choose#2'],
    ['NoArgs', 'Empty', 'Method:Overloads.cs:OverloadExtensions.Empty#1'],
    ['MixedGroup', 'Mixed', 'Method:Overloads.cs:Overloads.Mixed#1~long'],
    ['InstanceOnly', 'Mixed', 'Method:Overloads.cs:Overloads.Mixed#1~long'],
    ['FirstBase', 'Stay', 'Property:Bases.cs:Base.Stay'],
    // Invocation considers invocable members. A new scalar property or field still leaves Base.Go callable.
    ['HiddenProperty', 'Go', 'Property:Bases.cs:Base.Go'],
    ['HiddenField', 'Go', 'Property:Bases.cs:Base.Go'],
    ['HiddenConstant', 'Go', 'Property:Bases.cs:Base.Go'],
    ['HiddenNested', 'Go', 'Property:Bases.cs:Base.Go'],
    ['InNested', 'Go', 'Property:Bases.cs:Base.Go'],
    ['StructInterface', 'Mark', 'Method:Parts.cs:Ext.Mark#1'],
    ['ViaStruct', 'Explicit', 'Method:Parts.cs:Ext.Explicit#1'],
    ['ViaInterface', 'Explicit', 'Method:Bases.cs:IItem.Explicit#0'],
    ['GoodMethod', 'Method', 'Method:Bases.cs:Base.Method#1'],
    ['GoodVariable', 'Method', 'Method:Bases.cs:Base.Method#1'],
    ['OtherVariable', 'Method', 'Method:Parts.cs:Ext.Method#2'],
    ['OtherArgs', 'Method', 'Method:Parts.cs:Ext.Method#2'],
    ['PrivateBase', 'Secret', 'Method:Parts.cs:Ext.Secret#1'],
    ['ProtectedBase', 'Family', 'Method:Parts.cs:Ext.Family#1'],
    ['InFamily', 'Family', 'Property:Bases.cs:Base.Family'],
    ['Raise', 'Signal', 'Property:Bases.cs:Base.Signal'],
  ],
  [
    ['OutsideEvent', 'Signal', 'overload-inapplicable', 'csharp-event-invocation'],
    [
      'WithoutOverloadImport',
      'Choose',
      'overload-inapplicable',
      'csharp-extension-method-out-of-scope',
    ],
    ['StaticInstance', 'Shared', 'overload-inapplicable', 'csharp-static-member-through-instance'],
    ['WrongDelegate', 'Stay', 'overload-inapplicable', 'csharp-delegate-arguments'],
  ],
);

for (const fixture of ['external-base', 'missing-base']) {
  checkInvocations(
    fixture,
    ['Program.cs'],
    [],
    [['UnknownBase', 'Tag', 'overload-unknown', 'csharp-incomplete-base-types']],
  );
}

checkInvocations(
  'external-base',
  ['Imported.cs'],
  [],
  [['ExternalObject', 'Pick', 'overload-unknown', 'csharp-incomplete-base-types']],
);

checkInvocations(
  'events',
  ['Program.cs'],
  [['Run', 'Fire', 'Property:Program.cs:Base.Fire']],
  [['InCustom', 'Custom', 'overload-inapplicable', 'csharp-event-invocation']],
);

checkInvocations(
  'accessors',
  ['Program.cs'],
  [['OwnRead', 'Restricted', 'Property:Program.cs:Base.Restricted']],
  [
    ['PrivateGetter', 'Restricted', 'overload-inapplicable', 'csharp-property-getter'],
    ['MissingGetter', 'WriteOnly', 'overload-inapplicable', 'csharp-property-getter'],
  ],
);

checkInvocations(
  'same-file',
  ['Program.cs'],
  [
    ['PartialHides', 'Go', 'Property:Program.cs:Base.Go'],
    ['BaseDelegateKept', 'Stay', 'Property:Program.cs:Base.Stay'],
  ],
);

checkInvocations(
  'part-forms',
  ['Program.cs', 'Rejected.cs'],
  [
    ['ActionName', 'Put', 'Property:Program.cs:Named.Put'],
    ['FuncName', 'Get', 'Property:Program.cs:Named.Get'],
    // The nested type, scalar property and fields below all leave the inherited delegate invocable.
    ['FromGeneric', 'F', 'Property:Program.cs:Base.F'],
    ['FromNested', 'F', 'Property:Program.cs:Base.F'],
    ['LateBase', 'F', 'Property:Program.cs:Base.F'],
    ['RepeatedBase', 'F', 'Property:Program.cs:Base.F'],
  ],
  [
    ['WrongActionName', 'Put', 'overload-inapplicable', 'csharp-delegate-arguments'],
    ['WrongFuncName', 'Get', 'overload-inapplicable', 'csharp-delegate-arguments'],
  ],
);

checkInvocations(
  'partial-ref-interface',
  ['Program.cs'],
  [['ViaIdentity', 'Keep', 'Method:Program.cs:Extensions.Keep#1']],
  [['ViaInterface', 'Mark', 'overload-inapplicable', 'csharp-extension-method-inapplicable']],
);

checkInvocations(
  'enum-receiver',
  ['Program.cs'],
  [['EnumReceiver', 'Describe', 'Method:Program.cs:Extensions.Describe#1']],
);

checkInvocations(
  'rooted-delegate',
  ['Program.cs'],
  [['FrameworkType', 'Known', 'Property:Program.cs:Receiver.Known']],
  [['MissingType', 'Unbound', 'overload-unknown', 'csharp-member-type-unknown']],
);

checkInvocations(
  'receiver-errors',
  ['Rejected.cs'],
  [],
  [
    ['CountScalar', 'Count', 'overload-inapplicable', 'csharp-extension-method-inapplicable'],
    ['NoWidening', 'Widen', 'receiver-unresolved'],
  ],
);

checkInvocations(
  'builtin',
  ['Program.cs', 'Unrelated.cs'],
  [
    ['cAlias', 'Alias', 'Method:Unrelated.cs:AliasReceiver.Alias#1'],
    ['cInherited', 'Nested', 'Method:Unrelated.cs:Derived.Nested#1'],
    ['cNullableNative', 'NullableNative', 'Method:Program.cs:Service.NullableNative#1'],
    ['cNative', 'Native', 'Method:Program.cs:Ext.Native#2'],
    ['cNativeU', 'NativeU', 'Method:Program.cs:Ext.NativeU#2'],
    ['cNativeChar', 'Prefer', 'Method:Program.cs:Service.Prefer#1~nint'],
    ['cUnrelated', 'Check', 'Method:Unrelated.cs:Proof.Check#2'],
  ],
  [],
  'csharp-native-arguments',
);

checkInvocations(
  'shadowed',
  ['Program.cs'],
  [['cNative', 'Native', 'Method:Program.cs:Service.Native#1']],
  [],
  'csharp-native-arguments',
);

checkInvocations(
  'no-conversion',
  ['Program.cs'],
  [
    ['NoConversion', 'Native', 'Method:Program.cs:Extensions.Native#2'],
    ['NamedText', 'Named', 'Method:Program.cs:Extensions.Named#2'],
    ['NamedNumber', 'Named', 'Method:Program.cs:Receiver.Named#1'],
  ],
  [],
  'csharp-native-arguments',
);

checkInvocations(
  'review-imports',
  ['Candidates.cs', 'Calls.cs', 'Rejected.cs'],
  [
    ['StaticCall', 'Visible', 'Method:Candidates.cs:Yes.Visible#1'],
    ['StaticOrdinary', 'Ordinary', 'Method:Candidates.cs:Yes.Ordinary#1'],
    ['LocalOrdinary', 'Visible', 'Method:Calls.cs:LocalCalls.Visible#1'],
    ['Alongside', 'Choice', 'Method:Candidates.cs:More.Choice#2'],
    ['StaticChoice', 'Choice', 'Method:Candidates.cs:Yes.Choice#2'],
  ],
  [
    ['BareExtension', 'Visible', 'overload-inapplicable', 'csharp-extension-requires-receiver'],
    ['Sibling', 'Hidden', 'overload-inapplicable', 'csharp-extension-method-out-of-scope'],
    ['Ambiguous', 'Tie', 'member-lookup-ambiguous', 'csharp-extension-method-ambiguous'],
  ],
);

checkInvocations(
  'review-namespaces',
  ['File.cs', 'Nested.cs', 'Calls.cs'],
  [
    ['FileScope', 'Mark', 'Method:File.cs:FileExtensions.Mark#1'],
    ['NestedScope', 'NestedMark', 'Method:Nested.cs:NestedExtensions.NestedMark#1'],
    ['GenericReceiver', 'Label', 'Method:File.cs:FileExtensions.Label#1'],
    ['InterfaceReceiver', 'Inspect', 'Method:File.cs:FileExtensions.Inspect#1'],
    ['FromThis', 'Mark', 'Method:File.cs:FileExtensions.Mark#1'],
  ],
);

const refPassing = 'Method:Extensions.cs:StoreExtensions.Passing#2~Ticket,ref int';
const badStorage = 'csharp-extension-method-inapplicable';
checkInvocations(
  'review-storage',
  ['Extensions.cs', 'Calls.cs', 'Rejected.cs'],
  [
    ['SuffixedLong', 'Wide', 'Method:Extensions.cs:StoreExtensions.Wide#2'],
    ['Typed', 'Passing', refPassing, 'Passing(this Ticket x, ref int v)'],
    ['Inferred', 'Passing', refPassing],
    ['Copied', 'Passing', refPassing],
    ['RefAlias', 'Passing', refPassing],
    ['OutLocal', 'Write', 'Method:Extensions.cs:StoreExtensions.Write#2'],
    ['InLocal', 'Read', 'Method:Extensions.cs:StoreExtensions.Read#2'],
    ['InReadonly', 'Read', 'Method:Extensions.cs:StoreExtensions.Read#2'],
    ['InReadonlyField', 'Read', 'Method:Extensions.cs:StoreExtensions.Read#2'],
    ['InReadonlyAlias', 'Read', 'Method:Extensions.cs:StoreExtensions.Read#2'],
    [
      'ByValue',
      'Passing',
      'Method:Extensions.cs:StoreExtensions.Passing#2~Ticket,int',
      'Passing(this Ticket x, int v)',
    ],
    ['RefField', 'Passing', refPassing],
    ['RefParameter', 'Passing', refPassing],
    ['OutParameter', 'Write', 'Method:Extensions.cs:StoreExtensions.Write#2'],
    ['ValueParameter', 'Passing', refPassing],
    ['ShadowReadonlyField', 'Passing', refPassing],
    ['LocalReceiver', 'Step', 'Method:Extensions.cs:StoreExtensions.Step#1'],
  ],
  [
    ['Constant', 'Passing', 'overload-inapplicable', badStorage],
    ['ReadonlyAlias', 'Passing', 'overload-inapplicable', badStorage],
    ['RefReadonlyField', 'Passing', 'overload-inapplicable', badStorage],
    ['RefReadonlyParameter', 'Passing', 'overload-inapplicable', badStorage],
    ['ShadowField', 'Passing', 'overload-inapplicable', badStorage],
    ['ShadowParameter', 'Passing', 'overload-inapplicable', badStorage],
    ['WrongType', 'Passing', 'overload-inapplicable', badStorage],
    ['Unassigned', 'Passing', 'overload-unknown', 'csharp-extension-method-unknown'],
  ],
);

const nativeTargets = useFixture('csharp-contextual-extension-target', {
  'Native.cs': `namespace Standard {
    public class C { public void Builtin() => this.Pick(1); }
    public static class Ops {
        public static void Pick(this C c, nint x) {}
        public static void Pick(this C c, uint x) {}
    }
}
namespace Custom {
    public class nint { public static implicit operator nint(int i) => new nint(); }
    public class C { public void Shadowed() => this.Pick(1); }
    public static class CustomOps {
        public static void Pick(this C c, nint x) {}
        public static void Pick(this C c, uint x) {}
    }
}`,
});

// Roslyn reports CS0121 for the user-defined conversion. Only the first
// namespace gets the built-in signed-target preference.
it('ranks only built-in native integers against unsigned extension targets', () => {
  const calls = getRelationships(nativeTargets(), 'CALLS');
  expect(calls.filter((edge) => edge.source === 'Shadowed' && edge.target === 'Pick')).toEqual([]);
  expect(
    calls
      .filter((edge) => edge.source === 'Builtin' && edge.target === 'Pick')
      .map((edge) => edge.rel.targetId),
  ).toEqual(['Method:Native.cs:Ops.Pick#2~C,nint']);
});
