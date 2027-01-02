#include "Api.hpp"

namespace app {
struct Config {};
struct Profile : Config {};
Config load();
Profile profile();
void show(const Config&) {}
void show(int) {}
}
void by_namespace() { show(app::load()); }
void temporary() { show(app::Config()); }
void base() { show(app::profile()); }
void qualified() { app::show(app::load()); }

struct Report {
  void add(const Money&) {}
  void add(int) {}
  Money total() const;
  void own() { add(total()); }
};
void to_object(Report& report, const Row& row) { report.add(row.price()); }
