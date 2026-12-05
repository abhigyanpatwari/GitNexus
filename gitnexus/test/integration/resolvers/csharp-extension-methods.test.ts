/**
 * C# extension-method calls.
 *
 * `order.WithTax(rate)` compiles to `OrderExtensions.WithTax(order, rate)`.
 * Before this change the receiver pass looked `WithTax` up on `Order` and its
 * bases only, found nothing, and wrote no CALLS edge, so `impact` on an
 * extension method missed every caller that used instance syntax.
 *
 * Each row pins every CALLS target of one member from one caller, so a wrong
 * owner shows up as a wrong target rather than a silent miss. The expected
 * targets follow what the C# compiler binds (C# §12.8.10.3):
 *
 * - an applicable instance member hides an extension method of the same name;
 * - the extension's namespace must be visible (same or enclosing namespace,
 *   or a `using`);
 * - the receiver counts as the first argument for arity;
 * - a `this Order` extension beats a `this Entity` one for an `Order`
 *   receiver (identity conversion is better), and two equally good candidates
 *   are ambiguous (CS0121), so no edge is guessed.
 */
import { describe, it, expect } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';

const MODELS = `namespace Shop.Models
{
    public class Entity
    {
        public int Id { get; set; }
    }

    public class Order : Entity
    {
        public decimal Total { get; set; }
        // An instance member hides the same-named extension below.
        public string Describe() { return "order"; }
        // Not applicable to an int argument, so it does not hide Tag(this Order, int).
        public string Tag(string label) { return label; }
        // \`params string[]\` takes an int in neither form, so it does not hide Badge(this Order, int).
        public string Badge(params string[] labels) { return labels[0]; }
        // Applicable to an int argument (implicit int -> long), so it hides Weigh(this Order, int).
        public decimal Weigh(long grams) { return grams; }
        // Takes a \`decimal\` literal but not a \`double\` or \`float\` one.
        public decimal Scale(decimal factor) { return factor; }
        // \`1.5f\` converts to \`double\` but not to \`decimal\`; \`1.5m\` only to \`decimal\`.
        public string Blend(double value) { return "double"; }
        public string Blend(decimal value) { return "decimal"; }
        public string Mix(double value) { return "double"; }
        public string Mix(decimal value) { return "decimal"; }
        // \`null\` binds Rate(int?), the more specific of the two.
        public string Rate(int? stars) { return "nullable"; }
        public string Rate(object any) { return "object"; }
        // 1000 does not fit a byte, so the compiler picks Pick(object); 1.5f widens to double.
        public string Pick(byte small) { return "byte"; }
        public string Pick(object any) { return "object"; }
        public string Tone(double value) { return "double"; }
        public string Tone(object any) { return "object"; }
        // Takes \`5\` but not the \`long\` literal \`1000L\`.
        public int Limit(int max) { return max; }
        // \`null\` converts to \`int?\` but not to \`int\`.
        public int Rank(int level) { return level; }
        public int Grade(int? level) { return level ?? 0; }
        // Takes a \`uint\` or \`long\` literal, but not a \`ulong\` one.
        public long Span(long size) { return size; }
        // Not invocable, so they do not hide Priority() and Caption() below.
        public int Priority;
        public string Caption { get; set; }
        // A delegate field is invocable: \`order.Score()\` calls it.
        public System.Func<int> Score;
    }

    public interface IAuditable
    {
    }

    public class Invoice : Entity, IAuditable
    {
    }

    public class Cart
    {
        public Order Current { get; set; }
        public Order Latest() => Current;
    }
}
`;

const ORDER_EXTENSIONS = `using Shop.Models;

namespace Shop.Extensions
{
    public static class OrderExtensions
    {
        public static decimal WithTax(this Order order, decimal rate) => order.Total * (1 + rate);
        public static bool IsLarge(this Order order) => order.Total > 1000m;
        public static string Describe(this Order order) => "extension";
        public static string Label(this Order order) => "order";
        // Same receiver type, same arity: the argument type picks one.
        public static string Pad(this Order order, int width) => "width";
        public static string Pad(this Order order, string pattern) => "pattern";
        public static string Tag(this Order order, int code) => "code";
        public static string Badge(this Order order, int code) => "code";
        public static decimal Weigh(this Order order, int grams) => grams;
        public static double Scale(this Order order, double factor) => factor;
        public static long Limit(this Order order, long max) => max;
        public static string Rank(this Order order, string label) => label;
        public static string Grade(this Order order, string label) => label;
        public static ulong Span(this Order order, ulong size) => size;
        // A \`float\` converts to \`double\` but not to \`decimal\`.
        public static double Gauge(this Order order, double value) => value;
        public static decimal Gauge(this Order order, decimal value) => value;
        public static int Priority(this Order order) => 1;
        public static string Caption(this Order order) => "caption";
        public static int Score(this Order order) => 0;
    }

    public static class EntityExtensions
    {
        public static string Label(this Entity entity) => "entity";
        public static string Key(this Entity entity) => "E" + entity.Id;
        public static void Stamp(this IAuditable auditable) { }
    }
}
`;

// Same simple name, same receiver type, different namespace: only visible
// when \`Shop.Other\` is imported.
const OTHER_EXTENSIONS = `using Shop.Models;

namespace Shop.Other
{
    public static class MoreOrderExtensions
    {
        public static bool IsLarge(this Order order) => false;
        public static void Archive(this Order order) { }
    }
}
`;

const CHECKOUT = `using Shop.Models;
using Shop.Extensions;

namespace Shop.App
{
    public class Checkout
    {
        private Order _current = new Order();

        public decimal Price(Order order) => order.WithTax(0.18m);

        public bool Flag()
        {
            var order = new Order();
            return order.IsLarge();
        }

        public decimal FieldReceiver() => _current.WithTax(0.05m);

        public decimal ExplicitStatic(Order order) => OrderExtensions.WithTax(order, 0.05m);

        // Instance member wins over the extension of the same name.
        public string InstanceWins(Order order) => order.Describe();

        // \`this Order\` is a better conversion than \`this Entity\` for an Order.
        public string MostSpecific(Order order) => order.Label();

        // Inherited receiver type: Invoice reaches the \`this Entity\` overload.
        public string BaseReceiver(Invoice invoice) => invoice.Label();

        public string BaseOnly(Order order) => order.Key();

        // Wrong arity: WithTax needs one argument besides the receiver.
        public decimal WrongArity(Order order) => order.WithTax();

        // Implemented interface: \`this IAuditable\` applies to an Invoice
        // in C#, but is not resolved here (see the row below).
        public void InterfaceReceiver(Invoice invoice) => invoice.Stamp();

        // A variable named like its type is still an instance receiver
        // (C# "Color Color" rule).
        public bool SameNameLocal()
        {
            Order Order = new Order();
            return Order.IsLarge();
        }

        public decimal SameNameParameter(Order Order) => Order.WithTax(0.1m);

        // Same-arity overloads on one receiver type: \`int\` and \`string\`
        // arguments select different extensions, as for instance overloads.
        public string PadByWidth(Order order) => order.Pad(4);

        public string PadByPattern(Order order) => order.Pad("##");

        // Instance Tag(string) cannot take an int, so the extension applies.
        public string TagByCode(Order order) => order.Tag(7);

        public string TagByLabel(Order order) => order.Tag("vip");

        // Instance Badge(params string[]) cannot take an int either.
        public string BadgeByCode(Order order) => order.Badge(7);

        public string BadgeByLabels(Order order) => order.Badge("vip", "new");

        // Instance Weigh(long) accepts an int, so it wins over the extension.
        public decimal WeighInstance(Order order) => order.Weigh(5);

        // Instance Scale(decimal) takes \`1.5m\` but not \`1.5\` or \`1.5f\`:
        // there is no implicit double -> decimal or float -> decimal conversion.
        public decimal ScaleByDecimal(Order order) => order.Scale(1.5m);

        public double ScaleByDouble(Order order) => order.Scale(1.5);

        public double ScaleByFloat(Order order) => order.Scale(1.5f);

        // Instance overloads: a float literal reaches the double one only.
        public string BlendFloat(Order order) => order.Blend(1.5f);

        public string MixDecimal(Order order) => order.Mix(1.5m);

        public string RateNull(Order order) => order.Rate(null);

        public string PickLarge(Order order) => order.Pick(1000);

        public string ToneFloat(Order order) => order.Tone(1.5f);

        // Integer literals by suffix: \`1000L\` is a \`long\`, which Limit(int) cannot take.
        public long LimitByLong(Order order) => order.Limit(1000L);

        public int LimitByInt(Order order) => order.Limit(5);

        public double GaugeByFloat(Order order) => order.Gauge(1.5f);

        // Instance Rank(int) cannot take \`null\`; Grade(int?) can.
        public string RankByNull(Order order) => order.Rank(null);

        public int GradeByNull(Order order) => order.Grade(null);

        // A suffixed literal too large for its suffix's type is a \`ulong\`.
        public ulong SpanByLargeUnsigned(Order order) => order.Span(4294967296U);

        public ulong SpanByLargeLong(Order order) => order.Span(9223372036854775808L);

        public long SpanByUnsigned(Order order) => order.Span(5U);

        // An unsuffixed literal takes the first of int, uint, long, ulong that holds it.
        public long LimitByLargeLiteral(Order order) => order.Limit(2147483648);

        public long SpanByLongLiteral(Order order) => order.Span(4294967296);

        public ulong SpanByHugeLiteral(Order order) => order.Span(9223372036854775808);

        // Member lookup for an invocation skips non-invocable members
        // (C# §12.5), so an \`int\` field or \`string\` property does not
        // hide the extension; a delegate field does.
        public int PriorityField(Order order) => order.Priority();

        public string CaptionProperty(Order order) => order.Caption();

        public int ScoreDelegate(Order order) => order.Score();

        // Compound receivers: a property access and a call result.
        public decimal PropertyReceiver(Cart cart) => cart.Current.WithTax(0.1m);

        public bool CallResultReceiver(Cart cart) => cart.Latest().IsLarge();

        // \`Shop.Other\` is not imported here, so Archive is not visible.
        public void NotImported(Order order) => order.Archive();
    }
}
`;

// Both namespaces imported: two equally specific \`IsLarge(this Order)\`
// candidates. The compiler reports CS0121; the index must not guess.
const AMBIGUOUS = `using Shop.Models;
using Shop.Extensions;
using Shop.Other;

namespace Shop.App
{
    public class Reports
    {
        public bool Ambiguous(Order order) => order.IsLarge();
        public void Imported(Order order) => order.Archive();
    }
}
`;

// An enclosing namespace sees its extensions without a \`using\`.
const NESTED = `using Shop.Models;

namespace Shop.Extensions.Admin
{
    public class Console
    {
        public bool Enclosing(Order order) => order.IsLarge();
    }
}
`;

// A caller in the global namespace sees extensions through its \`using\`.
const GLOBAL_CALLER = `using Shop.Models;
using Shop.Extensions;

public class GlobalCaller
{
    public bool FromGlobal(Order order) => order.IsLarge();
}
`;

// An unrelated class that shares the simple name \`Order\`. Extensions on
// \`Shop.Models.Order\` must not apply to it.
const LEGACY = `namespace Shop.Legacy
{
    public class Order
    {
    }
}
`;

const LEGACY_CALLER = `using Shop.Legacy;
using Shop.Extensions;

namespace Shop.Billing
{
    public class LegacyBilling
    {
        public bool OtherOrder(Order order) => order.IsLarge();
        public string RetireLegacyOrder(Order order) => order.Retire();
    }
}
`;

// A partial class split across two files: both parts are one type, so an
// extension on it applies whichever part the receiver binds to.
const SHIPMENT_A = `namespace Shop.Models
{
    public partial class Shipment
    {
        public int Weight { get; set; }
    }
}
`;

const SHIPMENT_B = `namespace Shop.Models
{
    public partial class Shipment
    {
        public string Carrier { get; set; }
    }
}
`;

// \`this\` types spelled with a namespace. A qualified spelling names exactly
// one type: \`this Shop.Legacy.Order\` must not match \`Shop.Models.Order\`
// just because \`using Shop.Models;\` makes the simple name \`Order\` bind there.
const QUALIFIED_EXT = `using Shop.Models;

namespace Shop.Extensions
{
    public static class QualifiedExtensions
    {
        public static string Track(this Shop.Models.Shipment shipment) => "partial";
        public static string Seal(this Shipment shipment) => "partial-simple";
        public static string Ship(this Shop.Models.Order order) => "qualified";
        public static string Mark(this global::Shop.Models.Order order) => "global";
        // Partially qualified: \`Models.Order\` binds through the enclosing \`Shop\`.
        public static string Note(this Models.Order order) => "relative";
        public static string Retire(this Shop.Legacy.Order order) => "legacy";
        // Array receivers: these extend \`Order[]\`, not \`Order\`.
        public static int Count(this Order[] orders) => orders.Length;
        public static int Cells(this Order[,] grid) => grid.Length;
        public static int Slots(this Order?[] orders) => orders.Length;
        public static int Rows(this Order[] ? orders) => orders?.Length ?? 0;
    }
}
`;

// \`global::\` names the root namespace: inside \`Shop.Rooted\`, the
// \`Shop.Models.Order\` below would bind to \`Shop.Rooted.Shop.Models.Order\`.
const ROOTED = `namespace Shop.Rooted.Shop.Models
{
    public class Order
    {
    }
}

namespace Shop.Rooted
{
    public static class RootedExtensions
    {
        public static string Pin(this global::Shop.Models.Order order) => "global";
    }
}
`;

const ROOTED_CALLER = `using Shop.Models;
using Shop.Rooted;

namespace Shop.App
{
    public class Pinning
    {
        public string PinOrder(Order order) => order.Pin();
    }
}
`;

const DISPATCH = `using Shop.Models;
using Shop.Extensions;

namespace Shop.App
{
    public class Dispatch
    {
        public string TrackShipment(Shipment shipment) => shipment.Track();
        public string SealShipment(Shipment shipment) => shipment.Seal();
        public string ShipOrder(Order order) => order.Ship();
        public string MarkOrder(Order order) => order.Mark();
        public string NoteOrder(Order order) => order.Note();
        public string RetireModelOrder(Order order) => order.Retire();
        public int CountOne(Order order) => order.Count();
        public int CellsOne(Order order) => order.Cells();
        public int SlotsOne(Order order) => order.Slots();
        public int RowsOne(Order order) => order.Rows();
    }
}
`;

interface Row {
  readonly source: string;
  readonly member: string;
  /** Every CALLS target id of \`member\` from \`source\`, sorted. Empty = no edge. */
  readonly targets: readonly string[];
}

const ORDER_EXT = 'Extensions/OrderExtensions.cs';
const OTHER_EXT = 'Other/MoreOrderExtensions.cs';
const MODELS_FILE = 'Models/Models.cs';
const QUALIFIED_FILE = 'Extensions/QualifiedExtensions.cs';
const ROOTED_FILE = 'Rooted/RootedExtensions.cs';

const ROWS: readonly Row[] = [
  {
    source: 'Price',
    member: 'WithTax',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.WithTax#2`],
  },
  { source: 'Flag', member: 'IsLarge', targets: [`Method:${ORDER_EXT}:OrderExtensions.IsLarge#1`] },
  {
    source: 'FieldReceiver',
    member: 'WithTax',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.WithTax#2`],
  },
  {
    source: 'ExplicitStatic',
    member: 'WithTax',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.WithTax#2`],
  },
  {
    source: 'InstanceWins',
    member: 'Describe',
    targets: [`Method:${MODELS_FILE}:Order.Describe#0`],
  },
  {
    source: 'MostSpecific',
    member: 'Label',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Label#1`],
  },
  {
    source: 'BaseReceiver',
    member: 'Label',
    targets: [`Method:${ORDER_EXT}:EntityExtensions.Label#1`],
  },
  { source: 'BaseOnly', member: 'Key', targets: [`Method:${ORDER_EXT}:EntityExtensions.Key#1`] },
  // Not modelled: C# interfaces are IMPLEMENTS edges, outside the
  // method-dispatch chain this lookup walks, so the call stays unresolved
  // instead of guessing.
  { source: 'InterfaceReceiver', member: 'Stamp', targets: [] },
  {
    source: 'FromGlobal',
    member: 'IsLarge',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.IsLarge#1`],
  },
  {
    source: 'SameNameLocal',
    member: 'IsLarge',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.IsLarge#1`],
  },
  {
    source: 'SameNameParameter',
    member: 'WithTax',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.WithTax#2`],
  },
  // Same simple name, different class: no edge to Shop.Models.Order's extension.
  { source: 'OtherOrder', member: 'IsLarge', targets: [] },
  // Same receiver type and arity: the literal argument type selects the
  // overload, as it does for instance methods.
  {
    source: 'PadByWidth',
    member: 'Pad',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Pad#2~Order,int`],
  },
  {
    source: 'PadByPattern',
    member: 'Pad',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Pad#2~Order,string`],
  },
  // An instance member hides an extension only when it accepts the
  // arguments: Tag(string) and Badge(params string[]) do not accept an int
  // literal; Weigh(long) does.
  { source: 'TagByCode', member: 'Tag', targets: [`Method:${ORDER_EXT}:OrderExtensions.Tag#2`] },
  { source: 'TagByLabel', member: 'Tag', targets: [`Method:${MODELS_FILE}:Order.Tag#1`] },
  {
    source: 'BadgeByCode',
    member: 'Badge',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Badge#2`],
  },
  { source: 'BadgeByLabels', member: 'Badge', targets: [`Method:${MODELS_FILE}:Order.Badge`] },
  {
    source: 'WeighInstance',
    member: 'Weigh',
    targets: [`Method:${MODELS_FILE}:Order.Weigh#1`],
  },
  // Real literals by suffix: only \`m\` converts to the instance \`decimal\`.
  {
    source: 'ScaleByDecimal',
    member: 'Scale',
    targets: [`Method:${MODELS_FILE}:Order.Scale#1`],
  },
  {
    source: 'ScaleByDouble',
    member: 'Scale',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Scale#2`],
  },
  {
    source: 'BlendFloat',
    member: 'Blend',
    targets: [`Method:${MODELS_FILE}:Order.Blend#1~double`],
  },
  {
    source: 'MixDecimal',
    member: 'Mix',
    targets: [`Method:${MODELS_FILE}:Order.Mix#1~decimal`],
  },
  // `null` reaches the ranking without the parameter's nullability (`int` for
  // `int?`), so it must not rule out Rate(int?) and leave Rate(object), which
  // the compiler does not pick. Like main, this records no target.
  { source: 'RateNull', member: 'Rate', targets: [] },
  // Whether an `int` constant fits `byte` depends on its value, so it must not
  // outrank Pick(object), which the compiler picks for 1000. Like main, no target.
  { source: 'PickLarge', member: 'Pick', targets: [] },
  // A conversion that holds for every value still outranks `object`.
  {
    source: 'ToneFloat',
    member: 'Tone',
    targets: [`Method:${MODELS_FILE}:Order.Tone#1~double`],
  },
  {
    source: 'ScaleByFloat',
    member: 'Scale',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Scale#2`],
  },
  {
    source: 'LimitByLong',
    member: 'Limit',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Limit#2`],
  },
  { source: 'LimitByInt', member: 'Limit', targets: [`Method:${MODELS_FILE}:Order.Limit#1`] },
  {
    source: 'GaugeByFloat',
    member: 'Gauge',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Gauge#2~Order,double`],
  },
  { source: 'RankByNull', member: 'Rank', targets: [`Method:${ORDER_EXT}:OrderExtensions.Rank#2`] },
  { source: 'GradeByNull', member: 'Grade', targets: [`Method:${MODELS_FILE}:Order.Grade#1`] },
  {
    source: 'SpanByLargeUnsigned',
    member: 'Span',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Span#2`],
  },
  {
    source: 'SpanByLargeLong',
    member: 'Span',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Span#2`],
  },
  { source: 'SpanByUnsigned', member: 'Span', targets: [`Method:${MODELS_FILE}:Order.Span#1`] },
  // Unsuffixed literals by value: 2147483648 is a `uint`, which Limit(int) cannot take.
  {
    source: 'LimitByLargeLiteral',
    member: 'Limit',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Limit#2`],
  },
  { source: 'SpanByLongLiteral', member: 'Span', targets: [`Method:${MODELS_FILE}:Order.Span#1`] },
  {
    source: 'SpanByHugeLiteral',
    member: 'Span',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Span#2`],
  },
  // Same-named fields: only an invocable (delegate) one hides the extension.
  {
    source: 'PriorityField',
    member: 'Priority',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Priority#1`],
  },
  {
    source: 'CaptionProperty',
    member: 'Caption',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.Caption#1`],
  },
  {
    source: 'ScoreDelegate',
    member: 'Score',
    targets: [`Property:${MODELS_FILE}:Order.Score`],
  },
  // Compound receivers reach the hook through the shared all-calls path.
  {
    source: 'PropertyReceiver',
    member: 'WithTax',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.WithTax#2`],
  },
  {
    source: 'CallResultReceiver',
    member: 'IsLarge',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.IsLarge#1`],
  },
  { source: 'WrongArity', member: 'WithTax', targets: [] },
  { source: 'NotImported', member: 'Archive', targets: [] },
  { source: 'Ambiguous', member: 'IsLarge', targets: [] },
  {
    source: 'Imported',
    member: 'Archive',
    targets: [`Method:${OTHER_EXT}:MoreOrderExtensions.Archive#1`],
  },
  // Partial class: both parts are one receiver type.
  {
    source: 'TrackShipment',
    member: 'Track',
    targets: [`Method:${QUALIFIED_FILE}:QualifiedExtensions.Track#1`],
  },
  {
    source: 'SealShipment',
    member: 'Seal',
    targets: [`Method:${QUALIFIED_FILE}:QualifiedExtensions.Seal#1`],
  },
  // Qualified \`this\` spellings name the type by namespace, not simple name.
  {
    source: 'ShipOrder',
    member: 'Ship',
    targets: [`Method:${QUALIFIED_FILE}:QualifiedExtensions.Ship#1`],
  },
  {
    source: 'MarkOrder',
    member: 'Mark',
    targets: [`Method:${QUALIFIED_FILE}:QualifiedExtensions.Mark#1`],
  },
  {
    source: 'NoteOrder',
    member: 'Note',
    targets: [`Method:${QUALIFIED_FILE}:QualifiedExtensions.Note#1`],
  },
  { source: 'RetireModelOrder', member: 'Retire', targets: [] },
  // \`global::Shop.Models.Order\` is the root \`Shop.Models.Order\`, not the
  // \`Shop.Rooted.Shop.Models.Order\` a relative lookup would find first.
  {
    source: 'PinOrder',
    member: 'Pin',
    targets: [`Method:${ROOTED_FILE}:RootedExtensions.Pin#1`],
  },
  // An array \`this\` type does not extend its element type.
  { source: 'CountOne', member: 'Count', targets: [] },
  { source: 'CellsOne', member: 'Cells', targets: [] },
  { source: 'SlotsOne', member: 'Slots', targets: [] },
  { source: 'RowsOne', member: 'Rows', targets: [] },
  {
    source: 'RetireLegacyOrder',
    member: 'Retire',
    targets: [`Method:${QUALIFIED_FILE}:QualifiedExtensions.Retire#1`],
  },
  {
    source: 'Enclosing',
    member: 'IsLarge',
    targets: [`Method:${ORDER_EXT}:OrderExtensions.IsLarge#1`],
  },
];

describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp))(
  'C# extension-method calls',
  () => {
    const result = useFixture('csharp-extension-methods', {
      [MODELS_FILE]: MODELS,
      [ORDER_EXT]: ORDER_EXTENSIONS,
      [OTHER_EXT]: OTHER_EXTENSIONS,
      'App/Checkout.cs': CHECKOUT,
      'App/Reports.cs': AMBIGUOUS,
      'Admin/Console.cs': NESTED,
      'GlobalCaller.cs': GLOBAL_CALLER,
      'Legacy/Order.cs': LEGACY,
      'Billing/LegacyBilling.cs': LEGACY_CALLER,
      'Models/Shipment.cs': SHIPMENT_A,
      'Models/Shipment.Tracking.cs': SHIPMENT_B,
      [QUALIFIED_FILE]: QUALIFIED_EXT,
      'App/Dispatch.cs': DISPATCH,
      [ROOTED_FILE]: ROOTED,
      'App/Pinning.cs': ROOTED_CALLER,
    });

    it.each(ROWS)('$member called from $source reaches $targets', ({ source, member, targets }) => {
      const reached = getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === source && edge.target === member)
        .map((edge) => edge.rel.targetId)
        .sort();
      expect(reached).toEqual(targets);
    });
  },
);
