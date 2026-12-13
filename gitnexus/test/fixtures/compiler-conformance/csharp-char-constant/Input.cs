class Letters
{
    public int Accept(char letter) => 1;
    public int Invalid() => Accept(1);
    public int Valid() => Accept((char)1);
}
