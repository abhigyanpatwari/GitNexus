// [namespace.alias] Aliases introduced in a namespace remain visible under its path.
namespace Service { void read() {} }
namespace Local { namespace Y = ::Service; }
namespace Direct { using Local::Y::read; void direct() { read(); } }
namespace Local { using Y::read; void reopened() { read(); } }
namespace Wrap { namespace Inner { namespace Also = ::Service; } }
namespace Wrap::Inner { using Also::read; void again() { read(); } }
namespace Control { namespace Name = Service; using Name::read; void local() { read(); } }

// Only the inner alias is visible after the reopening.
namespace Outer { void read() {} }
namespace InnerTarget { void read() {} }
namespace Y = Outer;
namespace Before { using Y::read; namespace Y = ::InnerTarget; void beforeAlias() { read(); } }
namespace After { namespace Y = ::InnerTarget; }
namespace After { using Y::read; void afterAlias() { read(); } }
namespace Body { namespace Y = ::InnerTarget; }
namespace Body { void body() { using Y::read; read(); } }
namespace Path { using ::After::Y::read; void absolutePath() { read(); } }
namespace Reopen { namespace Y = ::InnerTarget; }
namespace Reopen { namespace Chain = Y; using Chain::read; void chained() { read(); } }
namespace Override { namespace Y = ::InnerTarget; }
namespace Override { void inner() { namespace Y = ::Outer; using Y::read; read(); } }
namespace Dirs { namespace Y = ::InnerTarget; }
namespace Dirs { using namespace Y; void directed() { read(); } }
