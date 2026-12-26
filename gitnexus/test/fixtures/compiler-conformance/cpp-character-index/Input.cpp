struct Narrow { int read() { return 0; } };
struct Wide { int read() { return 1; } };
struct Utf8 { int read() { return 2; } };
struct Utf16 { int read() { return 3; } };
struct Utf32 { int read() { return 4; } };
struct Table {
    Narrow operator[](char) { return {}; }
    Wide operator[](wchar_t) { return {}; }
    Utf8 operator[](char8_t) { return {}; }
    Utf16 operator[](char16_t) { return {}; }
    Utf32 operator[](char32_t) { return {}; }
};
int pickNarrow(Table table) { return table['x'].read(); }
int pickWide(Table table) { return table[L'x'].read(); }
int pickUtf8(Table table) { return table[u8'x'].read(); }
int pickUtf16(Table table) { return table[u'x'].read(); }
int pickUtf32(Table table) { return table[U'x'].read(); }
