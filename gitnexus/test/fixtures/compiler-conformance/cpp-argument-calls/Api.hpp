#pragma once

struct Money { int cents() const; };
struct Row {
  Money price() const;
  int count() const;
};

Money parse(int);
int parse(const char*);
void print(Money);
void print(int);

namespace flat { struct Point {}; Point origin(); }
namespace solid { struct Point {}; Point origin(); }
