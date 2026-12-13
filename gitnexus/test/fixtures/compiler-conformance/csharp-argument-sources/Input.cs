using System.Collections.Generic;

public class Target {
  public int value;
  public void Pick(int input) {}
  public void Pick(string input) {}
  public void ByField() => Pick(value);
  public void ByParameter(string value) => Pick(value);
}

public record class TextRow;
public record struct NumberRow;
public class Arrays {
  public void Read(System.ReadOnlySpan<int> values) {}
  public void View(global::System.Span<int> values) {}
  public void NullRead() => Read(null);
  public void NullView() => View(null);
  public void Inspect(object[] rows) {}
  public void Inspect(object rows) {}
  public void References(TextRow[] rows) => Inspect(rows);
  public void Values(NumberRow[] rows) => Inspect(rows);
  public void TakeList(IList<object> values) {}
  public void TakeCollection(ICollection<object> values) {}
  public void TakeRows(object[][] rows) {}
  public void UseRows(int[][] numbers, string[][] words) {
    TakeRows(numbers);
    TakeRows(words);
  }
  public void Use(string[] items) {
    TakeList(items);
    TakeCollection(items);
  }
  public void UseInterface(IList<string> items) {
    TakeList(items);
    TakeCollection(items);
  }
}

public static class Lifted {
  public static int Pick(bool? b, float f) => 0;
  public static int Pick(bool b, long l) => 1;
  public static int CallLifted(bool? b) => Pick(b, 5);
  public static int CallLiftedPlain(bool b) => Pick(b, 5);
}

namespace Api {
  public class Payload {}
  public interface IRow {}
  public delegate void Handler();
  public class Builder {
    public int FromClass(Payload value) => 1;
    public int FromInterface(IRow value) => 2;
    public int FromRecord(TextRow value) => 3;
    public int FromDelegate(Handler value) => 4;
  }
}

namespace Client {
  public struct Payload {}
  public class Calls {
    public void Route(int value) {}
    public void Route(string value) {}
    public void ByClass(Api.Builder b) => Route(b.FromClass(null));
    public void ByInterface(Api.Builder b) => Route(b.FromInterface(null));
    public void ByRecord(Api.Builder b) => Route(b.FromRecord(null));
    public void ByDelegate(Api.Builder b) => Route(b.FromDelegate(null));
  }
}
