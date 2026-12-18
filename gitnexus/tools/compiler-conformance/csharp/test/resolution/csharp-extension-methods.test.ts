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
import {
  afterAll,
  beforeAll,
  describe,
  it,
  expect,
  mock,
  getNodesByLabel,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import { emitCsharpScopeCaptures } from '../../../../../dist/core/ingestion/languages/csharp/captures.js';
import { csharpScopeResolver } from '../../../../../dist/core/ingestion/languages/csharp/scope-resolver.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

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

        // An Invoice converts to its implemented IAuditable interface.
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

function memberCallsByLine(files: Record<string, string>) {
  return Object.entries(files).flatMap(([path, text]) => {
    const lines = text.split('\n');
    return emitCsharpScopeCaptures(text, path).flatMap((match) => {
      const name = match['@reference.name'];
      if (!name || !match['@reference.call.member']) return [];
      return [{ line: lines[name.range.startLine - 1], member: name.text }];
    });
  });
}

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
  {
    source: 'InterfaceReceiver',
    member: 'Stamp',
    targets: [`Method:${ORDER_EXT}:EntityExtensions.Stamp#1`],
  },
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
  // The null literal converts to both parameters. Only int? converts to object.
  { source: 'RateNull', member: 'Rate', targets: [`Method:${MODELS_FILE}:Order.Rate#1~int?`] },
  // 1000 exceeds the byte range, so Roslyn calls the object overload.
  { source: 'PickLarge', member: 'Pick', targets: [`Method:${MODELS_FILE}:Order.Pick#1~object`] },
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
    const files = {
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
    };
    const result = useFixture('csharp-extension-methods', files);

    it('captures the caller and member invocation for every unresolved row', () => {
      const methods = getNodesByLabel(result(), 'Method');
      const sites = memberCallsByLine(files);
      for (const { source, member } of ROWS.filter((row) => row.targets.length === 0)) {
        expect(methods).toContain(source);
        expect(sites).toContainEqual({ line: expect.stringContaining(` ${source}(`), member });
      }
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

const describeCsharp = describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp));

const CANDIDATES = `namespace Model {
    public delegate int ReadCallback();
    public class Marker { }
    public class Parent { }
    public class Ticket : Parent {
        public string Plain() => "instance";
        public string Small(byte n) => "instance-byte";
        public Marker Caption { get; } = new Marker();
        public Stamp TicketStamp;
        public ReadCallback ReadAction = () => 41;
        public string Pack(params int[] xs) => "instance";
        public string Widen(long value) => "long";
        public string Widen(Shift value) => "shift";
        public string Pair(uint value, bool flag) => "wrong";
        public string Pair(Shift value, object flag) => "pair";
        public string RealValue(Tiny value) => "tiny";
        public string RealValue(double value) => "double";
        public string Exact(Tiny value) => "tiny";
        public string Exact(float value) => "float";
    }
    public struct Shift {
        public static implicit operator Shift(uint value) => new Shift();
        public static implicit operator long(Shift value) => 0;
    }
    public struct Tiny {
        public static implicit operator Tiny(float value) => new Tiny();
        public static implicit operator double(Tiny value) => 0d;
    }
    public unsafe class Pointer {
        static int Run() => 23;
        static void Fill(int a, string b) { }
        public delegate*<int> Op = &Run;
        // The return type is a direct child of the pointer type, not a parameter, so Op takes no
        // arguments and Fill takes two: Roslyn reports CS8756 for a call with another count.
        public delegate*<int, string, void> Fill2 = &Fill;
    }
    public class BoxBase { }
    public class Box<T> : BoxBase { }
    public class TextBox : Box<string> { }
    public enum Flag { Off, On }
    public struct Stamp { }
}
namespace Imported {
    using Model;
    public static class Candidates {
        public static string Small(this Ticket x, int n) => "extension-int";
        public static string TinyOnly(this Ticket x, sbyte n) => "sbyte";
        public static string Fill(this Ticket x, ref int[] values) { values = new[] { 7 }; return "filled"; }
        public static string Caption(this Ticket x) => "caption";
        public static int ReadAction(this Ticket x) => 99;
        public static string TicketStamp(this Ticket x) => "stamp-field";
        public static string Pack(this Ticket x, object v) => "extension";
        public static int Op(this Pointer x) => 811;
        public static int Fill2(this Pointer x) => 812;
        public static string Tier(this Ticket x) => "outer";
        private static string Access(this Ticket x) => "private";
        public static string Closed(this Box<int> x) => "int-box";
        public static string Infer<T>(this Ticket x) => "generic";
        public static T Identity<T>(this Ticket x) => default;
        public static string Plain<T>(this Ticket x) => "explicit";
        public static string Fit(this Ticket x, byte n) => "byte";
        public static string Color(this Ticket x, Flag f) => "flag";
        public static string Value(this Ticket x, Ticket v) => "ticket";
        public static string Passing(this Ticket x, ref int v) => "ref";
        public static string Need(this Ticket x, int n, params string[] labels) => "prefix";
        public static string Label(this Ticket x, int index) => "index";
        public static string Describe(this Stamp? x) => "nullable";
        public static string Describe(this object x) => "boxed";
        public static int Step(this ref Stamp x) => 11;
        public static string Write(this Ticket x, out int value) { value = 7; return "out"; }
        public static string StructArg(this Ticket x, Stamp v) => "stamp";
        public static string BoxArg(this Ticket x, Box<int> v) => "int-box";
        public static string Required(this Ticket x, int n, string label = "") => label;
        public static string ExactOnly(this Box<int> x) => "int-box";
        public static string Cross(this Ticket x, long n) => "derived";
        public static string Cross(this Parent x, int n) => "exact";
        public static string Bound<T>(this Ticket x, T item) where T : class => "class";
        public static string Dynamic(this Ticket x, int v) => "int";
        public static string Sized(this Ticket x, ulong v) => "ulong";
        public static string Real(this Ticket x, float v) => "float";
        public static string Double(this Ticket x, double v) => "double";
        public static string Decimal(this Ticket x, decimal v) => "decimal";
    }
    file static class LocalOnly { public static string FileOnly(this Ticket x) => "file"; }
    public static class Safe {
        public static string Access(this Parent x) => "public";
        public static string FileOnly(this Parent x) => "public";
        public static string Closed(this BoxBase x) => "base";
        public static string Infer(this Parent x) => "non-generic";
        public static string Fit(this Parent x, long n) => "long";
        public static string Color(this Parent x, double n) => "double";
        public static string Value(this Parent x, object v) => "object";
        public static string Passing(this Parent x, long v) => "long";
        public static string Need(this Parent x) => "no-extra";
        public static string Label(this Parent x, long value) => "value";
    }
}
namespace StaticImports {
    using Model;
    public class ReadCallback { }
    public static class Yes { public static string Visible(this Ticket x) => "yes"; }
    public static class No { public static string Invisible(this Ticket x) => "no"; }
}
`;

const REVIEW_CALLS = `using Model;
using Imported;
using static StaticImports.Yes;
namespace Client {
    public static class Local { public static string Tier(this Parent x) => "local"; }
    public static class Calls {
        public static int StepAgain(this Stamp x) => x.Step();
        static int slot;
        public static string OutsideByte(Ticket x) => x.Small(1000);
        public static string InsideByte(Ticket x) => x.Small(255);
        public static string ParamsStorage(Ticket x, params int[] values) => x.Fill(ref values);
        public static string TypedProperty(Ticket x) => x.Caption();
        public static int InvokeDelegate(Ticket x) => x.ReadAction();
        public static string TypedField(Ticket x) => x.TicketStamp();
        public static string ArrayCall(Ticket x) => x.Pack(null);
        public static unsafe int PointerCall(Pointer x) => x.Op();
        public static unsafe void PointerArguments(Pointer x) => x.Fill2(1, "a");
        public static string Conversion(Ticket x) => x.Widen(5U);
        public static string TierCall(Ticket x) => x.Tier();
        public static string AccessCall(Ticket x) => x.Access();
        public static string FileCall(Ticket x) => x.FileOnly();
        public static string BoxCall(Box<string> x) => x.Closed();
        public static string GenericCall(Ticket x) => x.Infer();
        public static string ExplicitCall(Ticket x) => x.Infer<int>();
        public static int ReturnOnly(Ticket x) => x.Identity<int>();
        public static string Conditional(Ticket x) => x?.Infer</* type */ string>();
        public static string ExplicitBound(Ticket x) => x.Bound<string>("value");
        public static string ExplicitMember(Ticket x) => x.Plain<int>();
        public static string InstanceMember(Ticket x) => x.Plain();
        public static string RangeCall(Ticket x) => x.Fit(256);
        public static string EnumCall(Ticket x) => x.Color(1);
        public static string ObjectCall(Ticket x) => x.Value(new Parent());
        public static string RefCall(Ticket x) => x.Passing(3);
        public static string ParamsCall(Ticket x) => x.Need();
        public static string NamedCall(Ticket x) => x.Label(value: 4);
        public static string Boxed(Stamp x) => x.Describe();
        public static string Nullable(Stamp? x) => x.Describe();
        // Roslyn binds receiver syntax to Yes.Visible via using static. A bare Visible(x) gives CS0103.
        public static string StaticCall(Ticket x) => x.Visible();
        public static string PairCall(Ticket x) => x.Pair(5U, 7);
        public static string ConstructedFloat(Ticket x) => x.RealValue(new float());
        public static string ExactFloat(Ticket x) => x.Exact(new float());
        public static string BoundString(Ticket x) => x.Bound("ok");
        public static string RefStorage(Ticket x) => x.Passing(ref slot);
        public static string WithPrefix(Ticket x) => x.Need(7, "more");
        public static string ExactBox(Box<int> x) => x.Closed();
        public static int MutableStamp(Stamp x) => x.Step();
        public static string OutStorage(Ticket x) => x.Write(out slot);
        public static string MaxFloat(Ticket x) => x.Real(3.4028234e38F);
        public static string MaxDouble(Ticket x) => x.Double(1.7976931348623157E308D);
        public static string MaxDecimal(Ticket x) => x.Decimal(79228162514264337593543950335M);
    }
}
`;

const REJECTED = `using Model;
using Imported;
using static StaticImports.Yes;
public class Rejected {
    static int slot;
    static readonly Stamp frozen;
    public string OutsideSbyte(Ticket x) => x.TinyOnly(1000);
    public unsafe void PointerTooFew(Pointer x) => x.Fill2(1);
    public unsafe int PointerTooMany(Pointer x) => x.Op(1);
    public string ClosedMismatch(Box<string> x) => x.ExactOnly();
    public string Ambiguous(Ticket x) => x.Cross(1);
    public string Sibling(Ticket x) => x.Invisible();
    public string Dynamic(Ticket x, dynamic v) => x.Dynamic(v);
    public string Constrained(Ticket x) => x.Bound(1);
    public string BadConstraint(Ticket x) => x.Bound<int>(1);
    public string BadExplicitValue(Ticket x) => x.Bound<string>(1);
    public string BadArity(Ticket x) => x.Infer<int, string>();
    public string BadMemberArity(Ticket x) => x.Plain<int, string>();
    public string NoGenericMember(Ticket x) => x.Widen<int>(3);
    public int MissingType(Ticket x) => x.Identity();
    public string BadName(Ticket x) => x.Label(other: 4);
    public string IntegerOverflow(Ticket x) => x.Sized(18446744073709551616);
    public string FloatOverflow(Ticket x) => x.Real(3.5e38F);
    public string DoubleOverflow(Ticket x) => x.Double(1.9e308D);
    public string DecimalOverflow(Ticket x) => x.Decimal(79228162514264337593543950336M);
    public int ReadonlyField() => frozen.Step();
    public int ReadonlyParameter(in Stamp s) => s.Step();
    public string ShadowReadonly(Ticket x, in int slot) => x.Passing(ref slot);
    public string ShadowType(Ticket x, long slot) => x.Passing(ref slot);
    public int Temporary() => new Stamp().Step();
    public string WrongOut(Ticket x) => x.Write(ref slot);
    public string WrongRef(Ticket x) => x.Passing(out slot);
    public string StructNull(Ticket x) => x.StructArg(null);
    public string WrongBox(Ticket x) => x.BoxArg(new Box<string>());
    public string MissingRequired(Ticket x) => x.Required(label: "ok");
    public string WrongBase(TextBox x) => x.ExactOnly();
}
`;

type ExpectedCall = readonly [caller: string, member: string, target: string | undefined];

const COMPILING_ROWS: readonly ExpectedCall[] = [
  ['OutsideByte', 'Small', 'Method:Candidates.cs:Candidates.Small#2'],
  ['InsideByte', 'Small', 'Method:Candidates.cs:Ticket.Small#1'],
  ['ParamsStorage', 'Fill', 'Method:Candidates.cs:Candidates.Fill#2'],
  ['TypedProperty', 'Caption', 'Method:Candidates.cs:Candidates.Caption#1'],
  ['InvokeDelegate', 'ReadAction', 'Property:Candidates.cs:Ticket.ReadAction'],
  ['TypedField', 'TicketStamp', 'Method:Candidates.cs:Candidates.TicketStamp#1'],
  ['ArrayCall', 'Pack', 'Method:Candidates.cs:Ticket.Pack'],
  ['PointerCall', 'Op', 'Property:Candidates.cs:Pointer.Op'],
  ['PointerArguments', 'Fill2', 'Property:Candidates.cs:Pointer.Fill2'],
  // Shift converts to long, whereas long does not convert to Shift.
  ['Conversion', 'Widen', 'Method:Candidates.cs:Ticket.Widen#1~Shift'],
  ['TierCall', 'Tier', 'Method:Calls.cs:Local.Tier#1'],
  ['AccessCall', 'Access', 'Method:Candidates.cs:Safe.Access#1'],
  ['FileCall', 'FileOnly', 'Method:Candidates.cs:Safe.FileOnly#1'],
  ['BoxCall', 'Closed', 'Method:Candidates.cs:Safe.Closed#1'],
  ['GenericCall', 'Infer', 'Method:Candidates.cs:Safe.Infer#1'],
  ['ExplicitCall', 'Infer', 'Method:Candidates.cs:Candidates.Infer#1'],
  ['ReturnOnly', 'Identity', 'Method:Candidates.cs:Candidates.Identity#1'],
  ['Conditional', 'Infer', 'Method:Candidates.cs:Candidates.Infer#1'],
  ['ExplicitBound', 'Bound', 'Method:Candidates.cs:Candidates.Bound#2'],
  ['ExplicitMember', 'Plain', 'Method:Candidates.cs:Candidates.Plain#1'],
  ['InstanceMember', 'Plain', 'Method:Candidates.cs:Ticket.Plain#0'],
  ['RangeCall', 'Fit', 'Method:Candidates.cs:Safe.Fit#2'],
  ['EnumCall', 'Color', 'Method:Candidates.cs:Safe.Color#2'],
  ['ObjectCall', 'Value', 'Method:Candidates.cs:Safe.Value#2'],
  ['RefCall', 'Passing', 'Method:Candidates.cs:Safe.Passing#2'],
  ['ParamsCall', 'Need', 'Method:Candidates.cs:Safe.Need#1'],
  ['NamedCall', 'Label', 'Method:Candidates.cs:Safe.Label#2'],
  // The receiver of an extension method converts by identity, implicit reference or boxing only
  // (C# spec, extension method invocations), never by a nullable lifting: a Stamp receiver
  // cannot reach Describe(this Stamp?), so Roslyn binds Boxed to Describe(this object)
  // and Nullable to Describe(this Stamp?).
  ['Boxed', 'Describe', 'Method:Candidates.cs:Candidates.Describe#1~object'],
  ['Nullable', 'Describe', 'Method:Candidates.cs:Candidates.Describe#1~Stamp?'],
  // A using static directive imports the extension methods of that type for receiver-form
  // calls (C# spec, using static directives), so Roslyn binds x.Visible() to Yes.Visible
  // although no using directive imports the StaticImports namespace.
  ['StaticCall', 'Visible', 'Method:Candidates.cs:Yes.Visible#1'],
  ['PairCall', 'Pair', 'Method:Candidates.cs:Ticket.Pair#2~Shift,object'],
  ['ConstructedFloat', 'RealValue', 'Method:Candidates.cs:Ticket.RealValue#1~Tiny'],
  ['ExactFloat', 'Exact', 'Method:Candidates.cs:Ticket.Exact#1~float'],
  ['BoundString', 'Bound', 'Method:Candidates.cs:Candidates.Bound#2'],
  ['RefStorage', 'Passing', 'Method:Candidates.cs:Candidates.Passing#2'],
  ['WithPrefix', 'Need', 'Method:Candidates.cs:Candidates.Need'],
  ['ExactBox', 'Closed', 'Method:Candidates.cs:Candidates.Closed#1'],
  ['StepAgain', 'Step', 'Method:Candidates.cs:Candidates.Step#1'],
  ['MutableStamp', 'Step', 'Method:Candidates.cs:Candidates.Step#1'],
  ['OutStorage', 'Write', 'Method:Candidates.cs:Candidates.Write#2'],
  ['MaxFloat', 'Real', 'Method:Candidates.cs:Candidates.Real#2'],
  ['MaxDouble', 'Double', 'Method:Candidates.cs:Candidates.Double#2'],
  ['MaxDecimal', 'Decimal', 'Method:Candidates.cs:Candidates.Decimal#2'],
];

const YES_VISIBLE = 'Method:Candidates.cs:Yes.Visible#1';

const REJECTED_ROWS: readonly ExpectedCall[] = [
  ['OutsideSbyte', 'TinyOnly', undefined],
  ['PointerTooFew', 'Fill2', undefined],
  ['PointerTooMany', 'Op', undefined],
  ['ClosedMismatch', 'ExactOnly', undefined],
  ['Ambiguous', 'Cross', undefined],
  ['Sibling', 'Invisible', undefined],
  ['Dynamic', 'Dynamic', undefined],
  ['Constrained', 'Bound', undefined],
  ['BadConstraint', 'Bound', undefined],
  ['BadExplicitValue', 'Bound', undefined],
  ['BadArity', 'Infer', undefined],
  ['BadMemberArity', 'Plain', undefined],
  ['NoGenericMember', 'Widen', undefined],
  ['MissingType', 'Identity', undefined],
  ['BadName', 'Label', undefined],
  ['IntegerOverflow', 'Sized', undefined],
  ['FloatOverflow', 'Real', undefined],
  ['DoubleOverflow', 'Double', undefined],
  ['DecimalOverflow', 'Decimal', undefined],
  ['ReadonlyField', 'Step', undefined],
  ['ReadonlyParameter', 'Step', undefined],
  ['ShadowReadonly', 'Passing', undefined],
  ['ShadowType', 'Passing', undefined],
  ['Temporary', 'Step', undefined],
  ['WrongOut', 'Write', undefined],
  ['WrongRef', 'Passing', undefined],
  ['StructNull', 'StructArg', undefined],
  ['WrongBox', 'BoxArg', undefined],
  ['MissingRequired', 'Required', undefined],
  ['WrongBase', 'ExactOnly', undefined],
];

// Roslyn compiles the positive callers together. Each rejected line was also
// compiled separately because a lexical overflow can mask later diagnostics.
describeCsharp.each([
  { owner: 'Calls', content: REVIEW_CALLS, rows: COMPILING_ROWS },
  { owner: 'Rejected', content: REJECTED, rows: REJECTED_ROWS },
])('C# extension applicability in $owner', ({ owner, content, rows }) => {
  const file = owner + '.cs';
  const result = useFixture('csharp-extension-' + owner, {
    'Candidates.cs': CANDIDATES,
    [file]: content,
  });

  it('captures the member invocation on each unresolved line', () => {
    const sites = memberCallsByLine({ [file]: content });
    for (const [caller, member] of rows.filter(([, , target]) => target === undefined)) {
      expect(sites).toContainEqual({ line: expect.stringContaining(` ${caller}(`), member });
    }
  });

  it.each(rows)('%s calls %s', (caller, member, expected) => {
    const id = `Method:${file}:${owner}.${caller}`;
    const callerNode = [...result().graph.iterNodes()].find(
      (node) => node.id === id || node.id.startsWith(id + '#'),
    );
    expect(callerNode).toBeDefined();
    const targets = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.rel.sourceId === callerNode?.id && edge.target === member)
      .map((edge) => edge.rel.targetId);
    expect(targets).toEqual(expected ? [expected] : []);
  });
});

// Control for the StaticCall row. Roslyn binds x.Visible() to Yes.Visible with the
// directive and reports CS1061 without it, so only `using static` makes it reachable.
describeCsharp.each([
  { name: 'with', directive: 'using static StaticImports.Yes;', targets: [YES_VISIBLE] },
  { name: 'without', directive: '', targets: [] },
])('extension lookup $name using static', ({ name, directive, targets }) => {
  const calls = `using Model;\n${directive}\npublic static class Reach { public static string Run(Ticket x) => x.Visible(); }\n`;
  const result = useFixture('csharp-static-import-' + name, {
    'Candidates.cs': CANDIDATES,
    'Reach.cs': calls,
  });

  it('records the edge only when the type is imported statically', () => {
    const reached = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === 'Run' && edge.target === 'Visible')
      .map((edge) => edge.rel.targetId);
    expect(reached).toEqual(targets);
  });
});

const DEPTH = 16;
const DEEP_PROGRAM = [
  'public class Depth0 { public int Mark; }',
  ...Array.from({ length: DEPTH - 1 }, (_, i) => `public class Depth${i + 1} : Depth${i} { }`),
  'public static class DeepExtensions { public static int Mark(this Depth0 x) => 11; }',
  `public class DeepCall { public int Repeat(Depth${DEPTH - 1} x) => x.Mark() + x.Mark() + x.Mark() + x.Mark(); }`,
].join('\n');

const ORDINARY_OVERLOADS = `public sealed class Rate {
 public static implicit operator Rate(uint n) => new Rate();
 public static implicit operator long(Rate n) => 0;
}
public class Host {
 public string Pick(int a) => "int";
 public string Pick(string a) => "string";
 public string Label(int a,string b) => "a b";
 public string Label(string b,int a) => "b a";
 public string Pair(int a,string b) => "int-string";
 public string Pair(string a,int b) => "string-int";
 public static string From(int key) => "int";
 public static string From(string key) => "string";
 public string Rank(int @value) => "int";
 public string Rank(long value) => "long";
 public string Convert(Rate a,object b) => "rate";
 public string Convert(uint a,bool b) => "bool";
 public string Widen(Rate x) => "rate";
 public string Widen(long x) => "long";
}
public class Cases {
 public static string Named(Host h) => h.Pick(a: 42);
 public static string NamedChar(Host h) => h.Pick(a: "a");
 public static string Reordered(Host h) => h.Pair(b: "x", a: 1);
 public static string Invalid(Host h) => h.Pick(b: 42);
 public static string Ambiguous(Host h) => h.Label(a: 1, b: "x");
 public static string ViaClass(Host h) => h.Convert(5U, 7);
 public static string ChooseClass(Host h) => h.Widen(5U);
 public static string Static() => Host.From(key: "text");
 public static string Exact(Host h) => h.Rank(value: 1);
 public static string Escaped(Host h) => h.Pick(@a: "text");
 public static string Mixed(Host h) => h.Pair(1, b: "str");
 public static string Duplicate(Host h) => h.Pair(a: 1, a: "str");
 public static string BadOrder(Host h) => h.Pair(b: "str", 1);
 public static string WrongStatic() => Local(a: "text");
 public string Local(int a) => "int";
 public string Local(string a) => "string";
 public string Unqualified() => Local(a: "text");
}`;

describeCsharp('C# ordinary overloads alongside extension lookup', () => {
  const result = useFixture('csharp-ordinary-named', { 'Input.cs': ORDINARY_OVERLOADS });
  const targets = (caller: string) =>
    getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller)
      .map((edge) => edge.rel.targetId);

  it.each([
    ['Named', 'Host.Pick#1~int'],
    ['NamedChar', 'Host.Pick#1~string'],
    ['Escaped', 'Host.Pick#1~string'],
    ['Reordered', 'Host.Pair#2~int,string'],
    ['Mixed', 'Host.Pair#2~int,string'],
    ['Unqualified', 'Cases.Local#1~string'],
    ['Static', 'Host.From#1~string'],
    ['Exact', 'Host.Rank#1~int'],
    ['ViaClass', 'Host.Convert#2~Rate,object'],
    ['ChooseClass', 'Host.Widen#1~Rate'],
  ])('links %s to its chosen declaration', (caller, target) => {
    expect(targets(caller)).toEqual([`Method:Input.cs:${target}`]);
  });

  it.each(['Invalid', 'Ambiguous', 'Duplicate', 'BadOrder', 'WrongStatic'])(
    'withholds a target for %s',
    (caller) => expect(targets(caller)).toEqual([]),
  );
});

const ACCESS_AND_BOUNDS = `public class Host {
 internal static string Pick(int value) => "internal-int";
 internal static string Pick(string value) => "internal-string";
 protected static string Format(int value) => "protected-int";
 protected static string Format(string value) => "protected-string";
 private static string Secret(string value) => "private-string";
 private static string Secret(int value) => "private-int";
 public class Nested {
  public static string NestedPrivate() => Host.Secret(value: "s");
 }
}
public class Derived : Host {
 public static string ProtectedCall() => Host.Format(value: "s");
}
public class Calls {
 public static string InternalCall() => Host.Pick(value: 1);
 public static string ByMethod<T>(R r,T x) where T : Bound => r.Use(x);
 public static string ByInterface<U>(R r,U x) where U : IRole => r.Require(x);
}
public class Box<T> where T : Bound {
 public string ByClass(R r,T x) => r.Use(x);
}
public class T : Bound {}
public class Bound {}
public interface IRole {}
public sealed class Item : Bound, IRole {}
public class R {}
public static class Extensions {
 public static string Use(this R r, Bound other) => "bound";
 public static string Require(this R r, IRole other) => "role";
}
public class Controls {
 public string Unconstrained<T>(R r, T x) => r.Use(x);
 public string Inaccessible() => Host.Secret(value: 1);
 public string NotDerived() => Host.Format(value: "s");
}
public class Wrong<T> {
 public string ByShadow(R r,T x) => r.Use(x);
}`;

describeCsharp('C# accessible static overloads and type parameter bounds', () => {
  const result = useFixture('csharp-access-and-bounds', { 'Input.cs': ACCESS_AND_BOUNDS });
  const targets = (caller: string) =>
    getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller)
      .map((edge) => edge.rel.targetId);

  it.each([
    ['InternalCall', 'Host.Pick#1~int'],
    ['ProtectedCall', 'Host.Format#1~string'],
    ['NestedPrivate', 'Host.Secret#1~string'],
    ['ByMethod', 'Extensions.Use#2'],
    ['ByClass', 'Extensions.Use#2'],
    ['ByInterface', 'Extensions.Require#2'],
  ])('binds %s to the applicable declaration', (caller, target) => {
    expect(targets(caller)).toEqual([`Method:Input.cs:${target}`]);
  });

  it.each(['Unconstrained', 'ByShadow', 'Inaccessible', 'NotDerived'])(
    'leaves %s unresolved',
    (caller) => expect(targets(caller)).toEqual([]),
  );
});

describeCsharp('C# extension lookup cost', () => {
  let lookups = 0;
  let copiedAncestors = 0;
  let fieldScopeWalks = 0;
  beforeAll(() => {
    const resolve = csharpScopeResolver.resolveReceiverMember;
    if (!resolve) throw new Error('Missing C# receiver resolver');
    mock.method(
      csharpScopeResolver,
      'resolveReceiverMember',
      (...args: Parameters<typeof resolve>) => {
        const [owner, name, , scopes] = args;
        if (name !== 'Mark' || owner.qualifiedName !== 'Depth15') return resolve(...args);
        lookups++;

        // Count work inside dispatch only. A complete ancestor suffix per base
        // or a descendant walk to rediscover the field would scale per call.
        const children = mock.method(scopes.scopeTree, 'getChildren');
        const slice = Array.prototype.slice;
        Array.prototype.slice = function (start, end) {
          const part = slice.call(this, start, end);
          if (this[0] === owner.qualifiedName && this.at(-1) === 'Depth0')
            copiedAncestors += part.length;
          return part;
        };
        try {
          return resolve(...args);
        } finally {
          Array.prototype.slice = slice;
          fieldScopeWalks += children.mock.calls.length;
          children.mock.restore();
        }
      },
    );
  });
  afterAll(() => mock.restoreAll());
  const result = useFixture('csharp-extension-depth', { 'Deep.cs': DEEP_PROGRAM });

  it('resolves four calls through the inherited value field', () => {
    expect(lookups).toBe(4);
    const targets = getRelationships(result(), 'CALLS').filter((e) => e.source === 'Repeat');
    expect(targets.map((e) => e.rel.targetId)).toEqual(['Method:Deep.cs:DeepExtensions.Mark#1']);
  });

  it('uses linear ancestor storage', () => {
    expect(copiedAncestors).toBeLessThanOrEqual(4 * DEPTH);
  });

  it('looks up the field without rescanning its file', () => {
    expect(fieldScopeWalks).toBe(0);
  });
});

const PROPS_AND_REF_FIXTURE = `
namespace Support
{
    public class RemoteWidget { }
}
namespace Demo
{
    using Support;
    public delegate void Hook();
    public class Widget { }
    public struct Badge { }
    public class BaseThing
    {
        public RemoteWidget Remote { get; set; }
    }
    public class Thing : BaseThing
    {
        public Widget Caption { get { return new Widget(); } }
        public Badge Tag { get; set; }
        public Hook Callback { get; set; }
    }
    public class RefUser { }
    public static class PropAndRefExt
    {
        public static void Caption(this Thing t) { }
        public static void Tag(this Thing t) { }
        public static void Remote(this Thing t) { }
        public static void Callback(this Thing t) { }
        public static void Fill(this RefUser u, ref int[] xs) { }
        public static void Scalar(this RefUser u, ref int n) { }
    }
    public class Callers
    {
        public void ClassProperty(Thing t) => t.Caption();
        public void StructProperty(Thing t) => t.Tag();
        public void InheritedRemoteProperty(Thing t) => t.Remote();
        public void DelegateProperty(Thing t) => t.Callback();
        public void ViaLocal(RefUser u)
        {
            int[] ys = new int[1];
            u.Fill(ref ys);
        }
        public void ViaInferredLocal(RefUser u)
        {
            var ys = new int[1];
            u.Fill(ref ys);
        }
        public void ViaScalarLocal(RefUser u)
        {
            int n = 1;
            u.Scalar(ref n);
        }
        public void ViaConstLocal(RefUser u)
        {
            const int n = 1;
            u.Scalar(ref n);
        }
        public void ViaParams(RefUser u, params int[] xs) => u.Fill(ref xs);
        public void ViaInParams(RefUser u, in int[] xs) => u.Fill(ref xs);
    }
}
`;

const PROP_REF_CASES: readonly ExpectedCall[] = [
  ['ClassProperty', 'Caption', 'Method:PropsAndRef.cs:PropAndRefExt.Caption#1'],
  ['StructProperty', 'Tag', 'Method:PropsAndRef.cs:PropAndRefExt.Tag#1'],
  ['InheritedRemoteProperty', 'Remote', 'Method:PropsAndRef.cs:PropAndRefExt.Remote#1'],
  ['DelegateProperty', 'Callback', 'Property:PropsAndRef.cs:Thing.Callback'],
  ['ViaLocal', 'Fill', 'Method:PropsAndRef.cs:PropAndRefExt.Fill#2'],
  ['ViaInferredLocal', 'Fill', 'Method:PropsAndRef.cs:PropAndRefExt.Fill#2'],
  ['ViaScalarLocal', 'Scalar', 'Method:PropsAndRef.cs:PropAndRefExt.Scalar#2'],
  ['ViaConstLocal', 'Scalar', undefined],
  ['ViaParams', 'Fill', 'Method:PropsAndRef.cs:PropAndRefExt.Fill#2'],
  ['ViaInParams', 'Fill', undefined],
];

describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp))(
  'C# non-delegate properties and ref extension arguments (#4530)',
  () => {
    const result = useFixture('csharp-extension-4530', { 'PropsAndRef.cs': PROPS_AND_REF_FIXTURE });

    it.each(PROP_REF_CASES)('%s calls %s -> %s', (caller, member, expected) => {
      const targets = getRelationships(result(), 'CALLS')
        .filter((e) => e.source === caller && e.target === member)
        .map((e) => e.rel.targetId);
      expect(targets).toEqual(expected ? [expected] : []);
    });
  },
);

const REVIEW_FIXTURES_MAIN = `
namespace CrossNsA
{
    public class Widget { }
    public class RefHost { }
    public static class CrossNsExt
    {
        public static void UseWidget(this RefHost h, ref Widget w) { }
    }
}
namespace CrossNsB
{
    using CrossNsA;
    public class Widget { }
    public class CrossNsCallers
    {
        public static CrossNsA.Widget s_same;
        public static CrossNsB.Widget s_other;
        public void SameNamespaceWidget(RefHost h)
        {
            CrossNsA.Widget w = new CrossNsA.Widget();
            h.UseWidget(ref w);
        }
        public void SameNamespaceStaticWidget(RefHost h) => h.UseWidget(ref s_same);
    }
    public class CrossNsRejects
    {
        static CrossNsB.Widget s_other;
        public void OtherNsLocal(RefHost h)
        {
            Widget w = new Widget();
            h.UseWidget(ref w);
        }
        public void OtherNsStatic(RefHost h) => h.UseWidget(ref s_other);
    }
}
namespace ReviewFixes
{
    public class Bag<T>
    {
        public delegate void Hook();
        public class BoxWidget { }
    }
    public delegate void GenericOrPlain();
    public class GenericOrPlain<T> { }
    public class Thing7
    {
        public Bag<int>.Hook NestedDel { get; set; }
        public Bag<int>.BoxWidget NestedClass { get; set; }
        public GenericOrPlain PlainDel { get; set; }
        public GenericOrPlain<int> GenericClass { get; set; }
    }
    public class Host7
    {
        public static int constructor;
        public static int toString;
        static long shadowedV;
        public void ProtoConstructor(Host7 h) => h.Scalar(ref constructor);
        public void ProtoToString(Host7 h) => h.Scalar(ref toString);
        public void BlockShadowOuter(Host7 h)
        {
            { int shadowedV = 1; shadowedV++; }
            h.Pick(ref shadowedV);
        }
        public void BlockShadowInner(Host7 h)
        {
            { int shadowedV = 1; h.Pick(ref shadowedV); }
        }
        public void LocalFnShadowOuter(Host7 h)
        {
            long v = 1;
            void OuterShadow() { int v = 2; v++; }
            OuterShadow();
            h.Pick(ref v);
        }
        public void LocalFnShadowInner(Host7 h)
        {
            long v = 1;
            void InnerPicker() { int v = 2; h.Pick(ref v); }
            InnerPicker();
        }
        public void AssignedBeforeRef(Host7 h)
        {
            int x;
            x = 1;
            h.Scalar(ref x);
        }
        public void BothBranchesRef(Host7 h, bool f)
        {
            int x;
            if (f) { x = 1; } else { x = 2; }
            h.Scalar(ref x);
        }
        public void OutThenRef(Host7 h)
        {
            int x;
            h.OutScalar(out x);
            h.Scalar(ref x);
        }
        public void UnassignedOut(Host7 h)
        {
            int x;
            h.OutScalar(out x);
        }
        public void CommaSizeArray(Host7 h)
        {
            var ys = new int[System.Math.Max(2, 3)];
            h.Fill1D(ref ys);
        }
        public void MatrixArray(Host7 h)
        {
            var ys = new int[System.Math.Max(2, 3), 4];
            h.Fill2D(ref ys);
        }
    }
    public class Rejects7
    {
        public void UnassignedRef(Host7 h)
        {
            int x;
            h.Scalar(ref x);
        }
        public void ConditionalRef(Host7 h, bool f)
        {
            int x;
            if (f) { x = 1; }
            h.Scalar(ref x);
        }
        public void ConstOut(Host7 h)
        {
            const int x = 1;
            h.OutScalar(out x);
        }
        public void WrongArrayRank(Host7 h)
        {
            var ys = new int[System.Math.Max(2, 3), 4];
            h.Fill1D(ref ys);
        }
    }
    public static class ReviewExt
    {
        public static void NestedDel(this Thing7 t) { }
        public static void NestedClass(this Thing7 t) { }
        public static void PlainDel(this Thing7 t) { }
        public static void GenericClass(this Thing7 t) { }
        public static void Scalar(this Host7 h, ref int x) { }
        public static void OutScalar(this Host7 h, out int x) { x = 1; }
        public static void Pick(this Host7 h, ref int x) { }
        public static void Pick(this Host7 h, ref long x) { }
        public static void Fill1D(this Host7 h, ref int[] xs) { }
        public static void Fill2D(this Host7 h, ref int[,] xs) { }
    }
    public class ThingCallers
    {
        public void CallNestedDel(Thing7 t) => t.NestedDel();
        public void CallNestedClass(Thing7 t) => t.NestedClass();
        public void CallPlainDel(Thing7 t) => t.PlainDel();
        public void CallGenericClass(Thing7 t) => t.GenericClass();
    }
}
`;

const REVIEW_PARTIAL_BASE = `
namespace PartialHiding
{
    public delegate void BaseDelegate();
    public class BaseControl
    {
        public BaseDelegate F { get; set; }
        public BaseDelegate Keep { get; set; }
    }
}
`;

const REVIEW_PARTIAL_PART1 = `
namespace PartialHiding
{
    public partial class DerivedControl : BaseControl
    {
        public void Touch() { }
    }
}
`;

const REVIEW_PARTIAL_PART2 = `
namespace PartialHiding
{
    public partial class DerivedControl
    {
        public new string F { get; set; }
    }
    public static class PartialExt
    {
        public static void F(this DerivedControl d) { }
        public static void Keep(this DerivedControl d) { }
    }
    public class DerivedCallers
    {
        public void CallHidden(DerivedControl d) => d.F();
        public void CallInheritedDelegate(DerivedControl d) => d.Keep();
    }
}
`;

const REVIEW_FIX_CASES: readonly ExpectedCall[] = [
  ['CallNestedDel', 'NestedDel', 'Property:ReviewFixes.cs:Thing7.NestedDel'],
  ['CallNestedClass', 'NestedClass', 'Method:ReviewFixes.cs:ReviewExt.NestedClass#1'],
  ['CallPlainDel', 'PlainDel', 'Property:ReviewFixes.cs:Thing7.PlainDel'],
  ['CallGenericClass', 'GenericClass', 'Method:ReviewFixes.cs:ReviewExt.GenericClass#1'],
  ['ProtoConstructor', 'Scalar', 'Method:ReviewFixes.cs:ReviewExt.Scalar#2'],
  ['ProtoToString', 'Scalar', 'Method:ReviewFixes.cs:ReviewExt.Scalar#2'],
  ['BlockShadowOuter', 'Pick', 'Method:ReviewFixes.cs:ReviewExt.Pick#2~Host7,ref long'],
  ['BlockShadowInner', 'Pick', 'Method:ReviewFixes.cs:ReviewExt.Pick#2~Host7,ref int'],
  ['LocalFnShadowOuter', 'Pick', 'Method:ReviewFixes.cs:ReviewExt.Pick#2~Host7,ref long'],
  ['InnerPicker', 'Pick', 'Method:ReviewFixes.cs:ReviewExt.Pick#2~Host7,ref int'],
  ['AssignedBeforeRef', 'Scalar', 'Method:ReviewFixes.cs:ReviewExt.Scalar#2'],
  ['BothBranchesRef', 'Scalar', 'Method:ReviewFixes.cs:ReviewExt.Scalar#2'],
  ['OutThenRef', 'Scalar', 'Method:ReviewFixes.cs:ReviewExt.Scalar#2'],
  ['UnassignedOut', 'OutScalar', 'Method:ReviewFixes.cs:ReviewExt.OutScalar#2'],
  ['CommaSizeArray', 'Fill1D', 'Method:ReviewFixes.cs:ReviewExt.Fill1D#2'],
  ['MatrixArray', 'Fill2D', 'Method:ReviewFixes.cs:ReviewExt.Fill2D#2'],
  ['UnassignedRef', 'Scalar', undefined],
  ['ConditionalRef', 'Scalar', undefined],
  ['ConstOut', 'OutScalar', undefined],
  ['WrongArrayRank', 'Fill1D', undefined],
  ['SameNamespaceWidget', 'UseWidget', 'Method:ReviewFixes.cs:CrossNsExt.UseWidget#2'],
  ['SameNamespaceStaticWidget', 'UseWidget', 'Method:ReviewFixes.cs:CrossNsExt.UseWidget#2'],
  ['OtherNsLocal', 'UseWidget', undefined],
  ['OtherNsStatic', 'UseWidget', undefined],
  // Roslyn excludes the non-invocable string before looking up the base delegate.
  ['CallHidden', 'F', 'Property:BaseControl.cs:BaseControl.F'],
  ['CallInheritedDelegate', 'Keep', 'Property:BaseControl.cs:BaseControl.Keep'],
];

describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp))(
  'C# extension review fixes (#4530)',
  () => {
    // Compiler-checked with Roslyn 5.3.0: positive callers compile cleanly;
    // UnassignedRef/ConditionalRef fail with CS0165, ConstOut fails with CS1510,
    // OtherNsLocal/OtherNsStatic/WrongArrayRank fail with CS1503.
    const result = useFixture('csharp-extension-4530-review', {
      'ReviewFixes.cs': REVIEW_FIXTURES_MAIN,
      'BaseControl.cs': REVIEW_PARTIAL_BASE,
      'DerivedPart1.cs': REVIEW_PARTIAL_PART1,
      'DerivedPart2.cs': REVIEW_PARTIAL_PART2,
    });

    it.each(REVIEW_FIX_CASES)('%s calls %s -> %s', (caller, member, expected) => {
      const targets = getRelationships(result(), 'CALLS')
        .filter((e) => e.source === caller && e.target === member)
        .map((e) => e.rel.targetId);
      expect(targets).toEqual(expected ? [expected] : []);
    });
  },
);
