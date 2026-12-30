using System;
using System.Collections.Generic;

public class Choices
{
    public int Pick<T>(List<T> values) => 1;
    public int Pick(object value) => 2;
    public int Format<T>(List<T> values) => 3;
    public int Format(ReadOnlySpan<byte> value) => 4;
    public int Decide(ReadOnlySpan<byte> text, object other) => 5;
    public int Decide<T>(ReadOnlySpan<byte> text, List<T> other) => 6;

    public int Integer() => Pick(1);
    public int Member() => this.Pick(1);
    public int Array(int[] items) => Pick(items);
    public int Text() => Pick("hello");
    public int Bytes() => Format("text"u8);
    public int Receiver() => this.Format("text"u8);
    public int Second() => Decide("text"u8, 1);
    public int Named() => Decide(other: 1, text: "text"u8);
    public int NoType() => Decide("text"u8, null);
}

public class Calls
{
    public int Integer(Choices choices) => choices.Pick(1);
    public int Decimal(Choices choices) => choices.Pick(1.0m);
}
