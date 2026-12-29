using static Shop.Shelf;
namespace Shop;
public partial class Stamp { }
class Orders {
    Ticket Id() => new Ticket(5);
    Ticket Code() => new Ticket("ship");
    Ticket Amount() => new Ticket((decimal)1.25d);
    Stamp Positional() => new Stamp(1);
    Stamp Named() => new Stamp(id: 2);
    Ticket Branch(object value) {
        if (value is int count) return new Ticket(count);
        return null;
    }
    Ticket Guard(object value) {
        if (value is not string code) return null;
        return new Ticket(code);
    }
    Ticket Capture(int value) => value is var id ? new Ticket(id) : null;
    Ticket AmountOrCode(object value) {
        switch (value) {
            case decimal item: return new Ticket(item);
            case string item: return new Ticket(item);
            default: return null;
        }
    }
    Ticket Select(object value) => value switch {
        int item => new Ticket(item),
        string item => new Ticket(item),
        _ => null
    };
}
