import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describe,
  expect,
  findDanglingEdges,
  getNodesByLabel,
  getRelationships,
  it,
  type PipelineResult,
  restoreEnv,
  runPipelineFromRepo,
  stubEnv,
  useFixture,
  writeFixtureRepo,
} from '../../../support/fixtures.js';

function runTarget(result: PipelineResult, caller: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === caller && edge.target === 'run')
    .map((edge) => edge.rel.targetId)
    .sort();
}

describe('C++ type-alias qualified calls', () => {
  const simple = useFixture('cpp-alias-simple', {
    'main.cpp': `
      struct Impl { static void run(); };
      void Impl::run() {}
      using Alias = Impl;
      typedef Impl First;
      using Next = First;
      void direct() { Impl::run(); }
      void viaUsing() { Alias::run(); }
      void viaTypedef() { First::run(); }
      void chain() { Next::run(); }
      struct Right { static void run(); };
      void localLater() { Alias::run(); using Alias = Right; }

      struct Outer { struct Inner { static void run(); }; };
      void Outer::Inner::run() {}
      using Nested = Outer::Inner;
      void nested() { Nested::run(); }

      struct Item { void run(); };
      void Item::run() {}
      using Instance = Item;
      void instance() { Instance value; value.run(); }

      // Clang accepts methods on a typedef-named union as an extension.
      typedef union { void run() {} } Handle;
      void anonymousUnion(Handle& value) { value.run(); }
      typedef const struct { void run() {} } Frozen;
      using FrozenAlias = Frozen;
      void noMutation(Frozen& value) { value.run(); }
      void noAliasMutation(FrozenAlias& value) { value.run(); }
      struct Wrapper { FrozenAlias item; private: Instance hidden; };
      void noFieldMutation(Wrapper& box) { box.item.run(); }
      void noPrivateField(Wrapper& box) { box.hidden.run(); }
      struct Box { Item field; private: Item secret; };
      using Holder = Box;
      using BoxPtr = Box*;
      void viaField(Holder& value) { value.field.run(); }
      void privateField(Holder& value) { value.secret.run(); }
      void wrongFieldAccess(BoxPtr value) { value.field.run(); }
      typedef Item **DoublePtr, *&PtrRef, **&DoubleRef;
      void throughRef(PtrRef value) { value->run(); }
      void tooDeep(DoublePtr value) { value->run(); }
      void tooDeepRef(DoubleRef value) { value->run(); }

      // [class.member.lookup] replaces type declarations with the types
      // they designate. Clang accepts equal aliases and GCC 14 rejects them.
      struct A { using T = Impl; };
      struct B { using T = Impl; };
      struct Same : A, B {};
      void sameInherited() { Same::T::run(); }

      struct Secret : private Impl, private Item {
        void inside(Secret& s) { s.Impl::run(); }
      };
      struct Locked : private Item {};
      using LockedAlias = Locked;
      using StaticBase = Impl;
      void privateStatic(Secret& d) { d.Impl::run(); }
      void namedStatic(Secret& d) { d.StaticBase::run(); }
      void privateInstance(Locked& d) { d.Locked::run(); }
      void privateAlias(LockedAlias& d) { d.LockedAlias::run(); }
      struct Closed : private Impl {};
      void privateStaticViaDerived(Closed& d) { d.Closed::run(); }
      struct Back : private Impl { public: using Impl::run; };
      void exposedStatic(Back& d) { d.Back::run(); }
      class HiddenUsing : public Item { using Item::run; };
      void privateUsing(HiddenUsing& d) { d.HiddenUsing::run(); }
      struct Restricted : protected Item {};
      void protectedViaDerived(Restricted& d) { d.Restricted::run(); }
      struct Open : public Item {};
      void publicViaDerived(Open& d) { d.Open::run(); }

      namespace Vendor::Inner { struct Tool { static void run() {} }; }
      namespace V = Vendor;
      using Visible = V::Inner::Tool;
      using Hidden = V::Tool;
      void nestedAlias() { Visible::run(); }
      void noLeak() { Hidden::run(); }
      using namespace Vendor;
      using Imported = Inner::Tool;
      using Missing = Tool;
      void byDirective() { Imported::run(); }
      void noImplicitImport() { Missing::run(); }

      class LockedMethod {
        static void run() {}
        using Self = LockedMethod;
      public:
        void permitted() { Self::run(); }
      };
      using CallTarget = LockedMethod;
      void directPrivate() { CallTarget::run(); }
      void receiverPrivate(CallTarget& d) { d.run(); }
      class PrivateName : public Impl {
        using Key = Impl;
        typedef Impl Legacy;
      public:
        using Published = Key;
        void insideLegacy() { Legacy::run(); }
      };
      using Denied = PrivateName::Key;
      using BadLegacy = PrivateName::Legacy;
      using PublicName = PrivateName::Published;
      void privateName() { Denied::run(); }
      void privateLegacy() { BadLegacy::run(); }
      void privateObjectName(PrivateName& d) { d.Key::run(); }
      void exportedName() { PublicName::run(); }
      void noObject() { Instance::run(); }
      struct AccessBase : Impl { using Key = Impl; };
      struct AccessChild : private AccessBase {};
      void privateFirstName(AccessChild& d) { d.AccessBase::Key::run(); }
      void qualifiedFirstName(AccessChild& d) { d.::AccessBase::Key::run(); }
      struct Calls : Item { void fromBody(); static void noThis(); };
      void Calls::fromBody() { Instance::run(); }
      void Calls::noThis() { Instance::run(); }
      struct Reopen : private AccessBase { using AccessBase::Key; };
      using DeniedInherited = AccessChild::Key;
      using PublicInherited = Reopen::Key;
      void hiddenInherited() { DeniedInherited::run(); }
      void reopenedInherited() { PublicInherited::run(); }
      struct PublicView : Reopen {};
      using PublicAgain = PublicView::Key;
      void throughUsing() { PublicAgain::run(); }
      class Hide : public AccessBase { using AccessBase::Key; };
      struct Further : Hide {};
      using HiddenAgain = Further::Key;
      void hiddenAgain() { HiddenAgain::run(); }

      class BaseKeys {
        using Secret = Impl;
      protected:
        using Token = Impl;
      };
      struct WithKeys : BaseKeys {
        struct NestedUser {
          void baseToken() { BaseKeys::Token::run(); }
          void inheritedToken() { WithKeys::Token::run(); }
          void privateToken() { BaseKeys::Secret::run(); }
          void detachedToken();
        };
      };
      void WithKeys::NestedUser::detachedToken() { BaseKeys::Token::run(); }
      struct Bystander { struct NestedUser { void outsideToken() { BaseKeys::Token::run(); } }; };

      namespace Storage {
        class Host { friend struct Peer; static void run() {} };
        using Handle = Host;
        struct Peer { void inspect() { Handle::run(); } };
      }
      namespace Unrelated {
        struct Peer { void denied() { Storage::Handle::run(); } };
      }

      class Grant {
        static void run() {}
        friend void allowed();
      public:
        struct Inner { void nestedAccess() { using Self = Grant; Self::run(); } };
      };
      using GrantAlias = Grant;
      void allowed() { GrantAlias::run(); }
      void unrelated() { GrantAlias::run(); }
    `,
  });

  const classes = useFixture('cpp-alias-classes', {
    'main.cpp': `
      struct Alias { static void run(); };
      struct Impl { static void run(); };
      void Alias::run() {}
      void Impl::run() {}
      void local() { using Alias = Impl; Alias::run(); }
      namespace api { struct Impl { static void run(); }; using Alias = Impl; }
      void api::Impl::run() {}
      void qualifiedDespiteClass() { api::Alias::run(); }

      using Choice = Alias;
      struct Owner { using Choice = Impl; static void detached(); };
      void Owner::detached() { Choice::run(); }
    `,
  });

  const namespaces = useFixture('cpp-alias-namespaces', {
    'main.cpp': `
      namespace api {
        struct Impl { static void run(); };
        using Alias = Impl;
        void inside() { Alias::run(); }
        namespace inner { using Selected = Impl; }
      }
      void api::Impl::run() {}
      namespace api { void reopened() { Alias::run(); } }
      namespace other {
        struct Other { static void run(); };
        using Alias = Other;
      }
      void other::Other::run() {}
      namespace third {
        void unqualified() { Alias::run(); }
        void qualified() { api::Alias::run(); }
        void wrong() { third::Alias::run(); }
      }
      using Global = api::Impl;
      using Invisible = Impl;
      void target() { Global::run(); }
      void nestedNamespace() { api::inner::Selected::run(); }
      void both() { api::Alias::run(); other::Alias::run(); }
      void outside() { Alias::run(); }
      void invisibleTarget() { Invisible::run(); }

      namespace closed {}using Adjacent = api::Impl;
      void afterBrace() { Adjacent::run(); }
      void wrongOwner() { closed::Adjacent::run(); }

      namespace versioned {
        inline namespace v1 { struct Impl { static void run(); }; using Alias = Impl; }
        void inlineAlias() { Alias::run(); }
      }
      void versioned::v1::Impl::run() {}
    `,
  });

  const instances = useFixture('cpp-alias-instances', {
    'main.cpp': `
      namespace api { struct Impl { void run(); }; using Alias = Impl; }
      void api::Impl::run() {}
      using Global = api::Impl;
      void throughAlias() { Global value; value.run(); }
      void throughNamespace() { api::Alias value; value.run(); }
      void unqualifiedInstance() { Alias value; value.run(); }
    `,
  });

  const headers = useFixture('cpp-alias-headers', {
    'impl.h': 'struct Impl { static void run(); }; using Global = Impl;\n',
    'api.h': 'namespace api { struct Impl { static void run(); }; using Alias = Impl; }\n',
    'main.cpp': `
      void earlyInstance() { Global value; value.run(); }
      #include "impl.h"
      void Impl::run() {}
      void included() { Global::run(); }
      namespace api { void beforeInclude() { Alias::run(); } }
      #include "api.h"
      void api::Impl::run() {}
      void qualifiedHeader() { api::Alias::run(); }
      namespace api { void afterInclude() { Alias::run(); } }
      void beforeUsing() { Alias::run(); }
      using api::Alias;
      void afterUsing() { Alias::run(); }
    `,
  });

  const subscript = useFixture('cpp-alias-index-results', {
    'main.cpp': `
      struct Value { void run() &&; };
      using Plain = Value;
      using Frozen = const Value;
      template<class T> struct Box { T operator[](int); };
      void mutableResult(Box<Plain> box) { box[0].run(); }
      void constResult(Box<Frozen> box) { box[0].run(); }

      struct Readable { void run() const &&; };
      using Device = volatile Readable;
      void combined(Box<const Device> box) { box[0].run(); }

      struct Scalar { void run() &&; };
      namespace lib {
        using Scalar = int;
        struct Store { Scalar operator[](int); };
      }
      void unrelated(lib::Store store) { store[0].run(); }
    `,
  });

  const reversed = useFixture('cpp-alias-include-order', {
    'Alias.hpp': 'using Alias = Item;\n',
    'Item.hpp': 'struct Item { static void run(); };\n',
    'main.cpp': `
      #include "Alias.hpp"
      #include "Item.hpp"
      void lateHeader() { Alias::run(); }
    `,
  });

  const nestedIncludes = useFixture('cpp-alias-nested-includes', {
    'Alias.hpp': '#pragma once\nusing Alias = Item;\n',
    'Middle.hpp': '#pragma once\n#include "Alias.hpp"\n',
    'Other.hpp': '#include "Alias.hpp"\n',
    'main.cpp': `
      struct Item { static void run(); };
      #include "Middle.hpp"
      #include "Other.hpp"
      void viaMiddle() { Alias::run(); }
    `,
    // The name bucket is larger than the immediate includer's closure.
    'unrelated.cpp': 'struct Item { static void run(); };\n',
    'another.cpp': 'struct Item { static void run(); };\n',
  });

  const includeCycle = useFixture('cpp-alias-include-cycle', {
    'Alias.hpp': '#pragma once\n#include "Middle.hpp"\nusing Alias = Item;\n',
    'Middle.hpp': '#pragma once\n#include "Alias.hpp"\n',
    'main.cpp': `
      #include "Middle.hpp"
      struct Item { static void run(); };
      void tooLate() { Alias::run(); }
    `,
  });

  const factories = useFixture('cpp-alias-return-declarators', {
    'main.cpp': `
      struct Item { void run(); };
      using Alias = Item;
      Alias *firstPtr(), lastValue();
      Alias firstValue(), *lastPtr();
      void afterPointer() { auto x = lastValue(); x.run(); }
      void afterValue() { auto x = lastPtr(); x->run(); }
      void wrongArrow() { auto x = lastValue(); x->run(); }
      void wrongDot() { auto x = lastPtr(); x.run(); }
    `,
  });

  const namespaceHeaders = {
    'Chosen.hpp': 'namespace N::X { struct Item { static void run(); }; }\n',
    'Shared.hpp': `
      namespace X { struct Item { static void run(); }; }
      namespace N {
        namespace selected = X;
        using Alias = selected::Item;
        static void inShared() { Alias::run(); }
        static void directInShared() { selected::Item::run(); }
      }
    `,
    'Forward.hpp': '#include "Shared.hpp"\n',
    'one.cpp':
      '#include "Chosen.hpp"\n#include "Forward.hpp"\nvoid fromOne() { N::selected::Item::run(); }\n',
  };
  const sameNamespace = useFixture('cpp-namespace-alias-agreement', {
    ...namespaceHeaders,
    'two.cpp': '#include "Chosen.hpp"\n#include "Shared.hpp"\n',
  });
  const splitNamespace = useFixture('cpp-namespace-alias-conflict', {
    ...namespaceHeaders,
    'two.cpp': '#include "Shared.hpp"\nvoid fromTwo() { N::selected::Item::run(); }\n',
  });

  const agreed = useFixture('cpp-alias-include-agreement', {
    'Type.hpp': 'struct Item { static void run(); };\n',
    'Alias.hpp': 'using Alias = Item;\ninline void fromHeader() { Alias::run(); }\n',
    'Middle.hpp': '#include "Alias.hpp"\n',
    'one.cpp': '#include "Type.hpp"\n#include "Alias.hpp"\n',
    'two.cpp': '#include "Type.hpp"\n#include "Middle.hpp"\n',
  });

  const conflicting = useFixture('cpp-alias-include-conflict', {
    'Alias.hpp': `
      using Alias = Item;
      using Object = Alias;
      [[maybe_unused]] static void inHeader() { Alias::run(); }
    `,
    'one.cpp': `
      struct Item { static void run(); };
      #include "Alias.hpp"
      void firstContext() { Alias::run(); }
      void typedFirst(Object& x) { x.run(); }
    `,
    'Middle.hpp': '#include "Alias.hpp"\n',
    'two.cpp': `
      struct Item { static void run(); };
      #include "Middle.hpp"
      void secondContext() { Alias::run(); }
      void typedSecond(Object& x) { x.run(); }
    `,
    'late.cpp': `
      #include "Middle.hpp"
      struct Item { static void run(); };
      void lateContext() { Alias::run(); }
    `,
  });

  const unnamedUsing = useFixture('cpp-alias-unnamed-using', {
    'Names.hpp': `
      namespace api {
        namespace {
          int run() { return 1; }
          struct Impl { static void run() {} };
          using View = Impl;
        }
      }
    `,
    'main.cpp': `
      #include "Names.hpp"
      int namedImport() { using api::run; return run(); }
      int importAll() { using namespace api; return run(); }
      using api::View;
      void importedAlias() { View::run(); }
      namespace local { namespace { int run(int) { return 2; } } }
      namespace local { int run() { return 3; } }
      int hiddenOverload() { using local::run; return run(1); }
      int nominatedOverload() { using namespace local; return run(1); }
    `,
    'other.cpp': 'namespace api {} int missingInclude() { using api::run; return run(); }',
  });

  const headerAliases = useFixture('cpp-alias-include-context', {
    'Alias.hpp': `
      #pragma once
      namespace Alias = Source;
      namespace Redirect = Alias;
      namespace Wrapper {
        namespace Forward = ::Source;
        namespace Chain = Forward;
      }
    `,
    'Middle.hpp': '#include "Alias.hpp"\n',
    'early.cpp': `
      namespace Source { struct Item { static void run(); }; }
      struct Item { static void run(); };
      #include "Middle.hpp"
      using Early = Alias::Item;
      using Chained = Redirect::Item;
      using Wrapped = Wrapper::Forward::Item;
      using Unqualified = Forward::Item;
      namespace Relay = Wrapper::Chain;
      void validHeaderAlias() { Early::run(); }
      void validHeaderChain() { Chained::run(); }
      void validHeaderDirect() { Alias::Item::run(); }
      void throughWrapper() { Wrapped::run(); }
      void throughRelay() { Relay::Item::run(); }
      void leakedAlias() { Unqualified::run(); }
    `,
    'late.cpp': `
      #include "Alias.hpp"
      namespace Source { struct Item { static void run(); }; }
      using Late = Alias::Item;
      using LateWrapped = Wrapper::Forward::Item;
      void lateHeaderAlias() { Late::run(); }
      void lateHeaderDirect() { Alias::Item::run(); }
      void lateWrapper() { LateWrapped::run(); }
    `,
  });

  const forwarding = useFixture('cpp-alias-include-order', {
    'A.hpp': 'namespace First = Source;\n',
    'B.hpp': 'namespace Second = First;\n',
    'Forward.hpp': '#include "A.hpp"\n#include "B.hpp"\n',
    'Reverse.hpp': '#include "B.hpp"\n#include "A.hpp"\n',
    'early.cpp': `
      namespace Source { struct Item { static void run(); }; }
      #include "Forward.hpp"
      using namespace Second;
      using Inside = Item;
      void viaForwarder() { Inside::run(); }
      void viaSecond() { Second::Item::run(); }
    `,
    'late.cpp': `
      namespace Source { struct Item { static void run(); }; }
      #include "Reverse.hpp"
      using Late = Second::Item;
      void reversedHeaders() { Late::run(); }
    `,
  });

  const protectedPath = useFixture('cpp-alias-protected-path', {
    'main.cpp': `
      struct Root { friend struct Derived; void run(); };
      struct Middle : protected Root {};
      struct Sibling : Middle {};
      using Base = Middle;
      struct Derived : Middle {
        void viaFriend(Derived& d) { d.run(); }
        void throughMiddle(Base& b) { b.run(); }
        void throughSibling(Sibling& s) { s.run(); }
        void explicitRoot(Base& b) { b.Root::run(); }
      };
      struct Further : Middle {
        void viaOwnObject(Further& d) { d.run(); }
        void throughBase(Base& b) { b.run(); }
        void explicitMiddle(Base& b) { b.Middle::run(); }
      };
      struct Hidden { private: friend struct Outside; void run(); };
      struct Closed : private Hidden {};
      struct Outside : Closed { void noGrant(Outside& d) { d.run(); } };
    `,
  });

  const globalFriends = useFixture('cpp-alias-friend-collision', {
    'main.cpp': `
      struct Impl { static void run(); };
      struct Auditor;
      class Host {
        friend struct Auditor;
        using Key = Impl;
        static void run();
      };
      struct Auditor {
        static void granted() { Host::run(); }
        static void grantedAlias() { Host::Key::run(); }
      };
      namespace Other {
        struct Auditor {
          static void denied() { Host::run(); }
          static void deniedAlias() { Host::Key::run(); }
        };
      }
      namespace Outer {
        struct Peer;
        namespace Inner {
          class Host { friend struct Peer; static void run(); };
          using Private = Host;
          struct Peer { static void innerFriend() { Private::run(); } };
        }
        struct Peer { static void outerPeer() { Inner::Private::run(); } };
      }
    `,
  });

  const detachedAccess = useFixture('cpp-detached-member-access', {
    'main.cpp': `
      struct Base { protected: void run(); };
      struct Child : Base { void member(Child&); void invalid(Base&); };
      void Child::member(Child& obj) { obj.run(); }
      void Child::invalid(Base& obj) { obj.run(); }
      void external(Child& obj) { obj.run(); }
      struct Outer;
      void tooEarly() { Outer::Nested::run(); }
      struct Outer {
        void inside() { Outer::Nested::run(); }
        struct Nested { static void run(); };
        struct Reader { void read(); };
      private:
        using Secret = Nested;
      };
      void Outer::Reader::read() { Outer::Secret::run(); }
      struct Reader { void deniedRead(); };
      void Reader::deniedRead() { Outer::Secret::run(); }
    `,
  });

  const argumentsAndFriends = useFixture('cpp-arguments-and-friends', {
    'main.cpp': `
      struct Impl { static void run(); };
      template<class> using Fixed = Impl;
      template<int> using Value = Impl;
      void literalForType() { Fixed<42>::run(); }
      void builtinForValue() { Value<int>::run(); }
      void classForValue() { Value<Impl>::run(); }
      void pointerForValue() { Value<int*>::run(); }
      using Wrong = Fixed<42>;
      void throughWrong() { Wrong::run(); }
      void objectWrong() { Fixed<42> f; f.run(); }
      struct Reader { void read(); void read(int); void sibling(); };
      class Host {
        friend void Reader::read();
        using Key = Impl;
      };
      void Reader::read() { Host::Key::run(); }
      void Reader::read(int) { Host::Key::run(); }
      void Reader::sibling() { Host::Key::run(); }
      namespace unrelated { struct Reader { void read() { Host::Key::run(); } }; }
      template<int N> struct Size { void run(); };
      struct Four : Size<4> {};
      void wrongValue(Four& f) { f.Size<0x40>::run(); }
      template<auto N> struct Tag { void run(); };
      struct Number : Tag<4> {};
      void wrongDeduced(Number& x) { x.Tag<4u>::run(); }
      template<class T> struct Base { void run(); };
      template<class T> struct R : Base<T&&> {};
      void wrongRef(R<int&>& x) { x.Base<int&&>::run(); }
      template<class T, class F = int> struct Box {};
      void nestedForValue() { Value<Box<char>>::run(); }
      struct Item : Base<Box<char>> {};
      void wrongNested(Item& i) { i.Base<Box<char, long>>::run(); }
    `,
  });

  const qualifiedSubobjects = useFixture('cpp-qualified-subobjects', {
    'main.cpp': `
      template<class T> struct Base { void run(); };
      template<class T> struct Middle : Base<T> {};
      struct L : Middle<int> {};
      struct R : Middle<float> {};
      struct D : L, R {};
      void absent(D& d) { d.Base<long>::run(); }
      struct Same : Middle<int> {};
      struct Ambiguous : L, Same {};
      void repeated(Ambiguous& a) { a.Base<int>::run(); }
      struct Public : Base<int> {};
      struct Hidden : private Base<float> {};
      struct Allowed : Public, Hidden {};
      void hiddenSpecialization(Allowed& a) { a.Base<float>::run(); }
      struct X : virtual Base<int> {};
      struct Y : Base<int> {};
      struct Mixed : X, Y {};
      void virtualAndOwn(Mixed& m) { m.Base<int>::run(); }
      template<class T> struct Fixed : Base<int> {};
      struct Both : Fixed<int>, Fixed<float> {};
      void separateParents(Both& b) { b.Base<int>::run(); }
      struct V1 : virtual Fixed<int> {};
      struct V2 : virtual Fixed<float> {};
      struct Virtual : V1, V2 {};
      void separateVirtualParents(Virtual& b) { b.Base<int>::run(); }
      using P = int*;
      struct Ptr : Base<P> {};
      void wrongPointee(Ptr& p) { p.Base<const int*>::run(); }
      void wrongConst(Ptr& p) { p.Base<int* const>::run(); }
      void wrongPointer(Ptr& p) { p.Base<int>::run(); }
      using Q = const P;
      struct C : Base<Q> {};
      void aliasConst(C& c) { c.Base<const int*>::run(); }
      namespace api { struct Thing {}; using Pointer = Thing*; }
      struct Thing {};
      struct Foreign : Base<api::Pointer> {};
      void shadow(Foreign& p) { p.Base<Thing*>::run(); }
      template<class T> struct Ref : Base<const T> {};
      void wrongCv(Ref<int&>& r) { r.Base<const int&>::run(); }
    `,
  });

  const injected = useFixture('cpp-injected-template-qualifier', {
    'main.cpp': `
      template<class T> struct Base { void run(); };
      namespace other { template<class T> struct Base { void unrelated(); }; }
      template<class T> struct Fixed : Base<int> {
        void fixedThis() { this->run(); }
      };
      template<class T> struct Derived : Base<T> {
        void openThis() { this->run(); }
      };
      using Key = Base<int>;
      void namedAlias(Derived<int>& d) { d.Key::run(); }
      void concrete(Derived<int>& d) { d.Base<int>::run(); }
      void ordinaryMember(Derived<int>& d) { d.run(); }
    `,
  });

  it('keeps the global base when another namespace injects the same class name', () => {
    const result = injected();
    expect(result.scopeExtractionFailures).toEqual([]);
    expect(findDanglingEdges(result)).toEqual([]);
    for (const caller of ['fixedThis', 'openThis', 'namedAlias', 'concrete', 'ordinaryMember']) {
      expect(runTarget(result, caller)).toEqual([
        expect.stringMatching(/^Method:main\.cpp:Base\.run#0/),
      ]);
    }
  });

  const specializationErrors = useFixture('cpp-template-specialization-errors', {
    'main.cpp': `
      struct A { void run(); };
      struct L : A {};
      struct R : A {};
      struct Twin : L, R {};
      using Two = Twin;
      void ordinary() { Twin t; t.run(); }
      void ordinaryAlias(Two& t) { t.run(); }
      void ambiguousOwner(Twin& t) { t.A::run(); }
      struct Virtual : virtual A {};
      struct Mixed : L, Virtual {};
      void mixedBase(Mixed& m) { m.run(); }

      template<class T> struct Base { void run(); };
      struct Array : Base<int[4]> {};
      void wrongExtent(Array& a) { a.Base<int[0x5]>::run(); }
      template<auto N> struct Deduced { void run(); };
      struct Flag : Deduced<true> {};
      void wrongType(Flag& a) { a.Deduced<1>::run(); }
      template<int N> struct Number {};
      struct Wrap : Base<Number<4>> {};
      void wrongBinary(Wrap& w) { w.Base<Number<0b101>>::run(); }

      template<class T> struct Box { static void run(); };
      using Key = Box<int>;
      using Other = Box<float>;
      void wrongAlias(Key& k) { k.Other::run(); }
      void wrongQualifier(Key& k) { k.Box<float>::run(); }
      using Bare = Box; void bare() { Bare::run(); }
      using Missing = Box<>; void tooFew() { Missing::run(); }
      using Extra = Box<int, int>; void tooMany() { Extra::run(); }
      using Value = Box<1>; void wrongKind() { Value::run(); }

      template<class T> struct Full { static void run(); };
      using Alias = Full<int>;
      using Chain = Alias;
      template<> struct Full<int> { static void other(); };
      void replaced() { Alias::run(); }
      void replacedChain(Chain& c) { c.run(); }
      template<class T> struct Part { static void run(); };
      template<class T> struct Part<T*> { static void other(); };
      using Pointer = Part<int*>;
      void partial() { Pointer::run(); }
      namespace api { template<class T> struct External { static void run(); }; }
      template<> struct api::External<double> { static void other(); };
      using Outside = api::External<double>;
      void external() { Outside::run(); }
      template<class T> struct Open { static void run(); };
      template<> struct Open<int>;
      using Forward = Open<int>;
      void incompleteSpecialization() { Forward::run(); }
    `,
  });

  const templateBase = useFixture('cpp-qualified-template-base', {
    'main.cpp': `
      template<class T> struct Base { void run() {} };
      struct Derived : Base<int> { void run() {} };
      using Object = Derived;
      void differentArgument(Object& d) { d.Base<float>::run(); }
      void wrongCount(Derived& d) { d.Base<int, int>::run(); }
      void missingArgument(Derived& d) { d.Base<>::run(); }
      void wrongSelf(Base<int>& b) { b.Base<long>::run(); }
      template<class T> struct Child : Base<T> {};
      using T = long;
      void shadowParameter(Child<int>& d) { d.Base<T>::run(); }
      template<class A, class B> struct Middle : Child<B> {};
      void wrongAncestor(Middle<int, char>& d) { d.Base<int>::run(); }
      namespace api {
        struct Key {};
        struct Item : Base<Key> {};
      }
      struct Key {};
      void shadowArgument(api::Item& d) { d.Base<Key>::run(); }
      void shadowObject(Base<Key>& d) { struct Key {}; d.Base<Key>::run(); }
      struct Locked : private Base<int> {};
      void lockedBase(Locked& d) { d.Base<int>::run(); }
      struct Plain { void run(); };
      void notTemplate(Plain& p) { p.Plain<int>::run(); }
      template<char C> struct Symbol { void run() {} };
      template<int N> struct Sized { void run() {} };
      struct Packet : Symbol<'x'>, Sized<sizeof("a::b")> {};
      void differentCharacter(Packet& p) { p.Symbol< 'y' >::run(); }
      void differentString(Packet& p) { p.Sized<sizeof("a :: b")>::run(); }
      template<class T, char C> struct Code { void run() {} };
      template<class T> struct Tagged : Code<T, ','> {};
      void mixedShadow(Tagged<int>& d) { d.Code<T, ','>::run(); }
    `,
  });

  const qualifiedFriends = useFixture('cpp-alias-qualified-friends', {
    'main.cpp': `
      namespace Outer {
        struct Inspector;
        namespace detail {
          class Secret {
            friend struct Outer::Inspector;
            static void run();
          };
          struct Inspector { static void impostor() { Secret::run(); } };
        }
        struct Inspector { static void permittedFriend() { detail::Secret::run(); } };
      }
    `,
  });

  const directive = useFixture('cpp-alias-directive', {
    'main.cpp': `
      namespace api { struct Impl { static void run(); }; }
      void api::Impl::run() {}
      using namespace api;
      void beforeDirectiveMember() { Alias::run(); }
      namespace api { using Alias = Impl; }
      void afterDirectiveMember() { Alias::run(); }
      namespace a { struct X { static int run(); }; }
      namespace a::c { struct X { static int run(); }; }
      namespace a::b::d { using namespace a::c; using Ambiguous = X; }
      int ambiguousCommon() { return a::b::d::Ambiguous::run(); }
    `,
  });

  const rejected = useFixture('cpp-alias-rejected', {
    'main.cpp': `
      struct Left { static void run(); };
      struct Right { static void run(); };
      using Duplicate = Left;
      using Duplicate = Right;
      typedef const class { void run() const {} } PrivateValue;
      void noPrivateCall(PrivateValue& value) { value.run(); }
      using Pointer = Left*;
      using Reference = Left&;
      namespace Alias { void run(); }
      void ambiguous() { Duplicate::run(); }
      void pointer() { Pointer::run(); }
      void reference() { Reference::run(); }
      void pointerDot(Pointer value) { value.run(); }
      void referenceArrow(Reference value) { value->run(); }
      using DoublePointer = Pointer*;
      void extraPointer(DoublePointer value) { value->run(); }
      using Object = Left;
      template<class> using FixedPtr = Left*;
      void pointerParameter(Pointer* p) { p->run(); }
      void pointerLocal(Pointer value) { Pointer* p = &value; p->run(); }
      void pointerNew() { auto p = new Pointer(); p->run(); delete p; }
      Pointer* address(Pointer& p) { return &p; }
      void pointerResult(Pointer value) { auto p = address(value); p->run(); }
      struct Owner { Pointer* p; void pointerField() { p->run(); } };
      void pointerTemplate(FixedPtr<Right*>* p) { p->run(); }
      void qualifiedPointers(Object* const* p) { p->run(); }
      void pointerToReference(Reference* p) { p->run(); }
      void dotOnPointer(Object* p) { p.run(); }
      void arrowOnValue(Object v) { v->run(); }
      struct Holder : Left {
        using Parent = Left;
        using Unrelated = Right;
        using Ptr = Left*;
        using Scalar = int;
        static void run();
      };
      using Scalar = Left;
      using Item = Holder;
      void qualifiedBase(Holder& v) { v.Parent::run(); }
      void invalidBase(Holder& v) { v.Unrelated::run(); }
      void pointerQualifier(Holder& v) { v.Ptr::run(); }
      void hiddenBase(Holder& v) { v.Scalar::run(); }
      void misspelledBase(Holder& v) { v.Missing::run(); }
      void invalidAccess(Item v) { v->Parent::run(); }
      void invalidClassDot(Holder* v) { v.Parent::run(); }
      void invalidClassArrow(Holder v) { v->Parent::run(); }
      namespace repeated_path {
        struct Root { using Base = Root; void run(); };
        struct First : Root {};
        struct Second : Root {};
        struct Repeated : First, Second { void run(); };
        void ambiguousInstance(Repeated& v) { v.Base::run(); }
        struct Import : First, Second { using Root::run; };
        using Alias = Import;
        void repeatedBaseImport(Alias& v) { v.run(); }
        struct Hidden : private Root {};
        struct Protected : protected Root {};
        using Key = Root;
        void privateBase(Hidden& v) { v.Key::run(); }
        void protectedBase(Protected& v) { v.Key::run(); }
        struct Secret { protected: static void run(); };
        struct Via : Secret {};
        void protectedStatic(Via& v) { v.Secret::run(); }
        struct LeftName { using T = Left; };
        struct RightName { using T = Right; };
        struct Different : LeftName, RightName {};
        void differentInherited() { Different::T::run(); }
      }
      void hiddenNamespace() { using Alias = int; Alias::run(); }
      void lateAlias() { Later::run(); }
      using Later = Left;
      using Cycle = Cycle;
      void recursiveAlias() { Cycle::run(); }

      // GCC and Clang reject this lookup. The virtual Root subobject
      // is distinct from the non-virtual Root inside Override.
      struct Root { using Pick = Left; };
      struct Override : Root { using Pick = Right; };
      struct Shared : virtual Root {};
      struct Mixed : Override, Shared {};
      void distinctBases() { Mixed::Pick::run(); }

      struct First { void run(int); };
      struct Second { void run(int); };
      struct Both : First, Second {};
      struct Derived : Both { using Both::run; void run(double); };
      using Invalid = Derived;
      void ambiguousUsing(Invalid value) { value.run(1); }

      namespace Nested {
        using Choice = Left;
        namespace Source { using Choice = Right; }
        using namespace Source;
        using Conflict = Choice;
      }
      void ambiguousDirective() { Nested::Conflict::run(); }

      namespace Late {
        namespace Source { using Choice = Right; }
        using namespace Source;
        using Choice = Left;
        using Conflict = Choice;
      }
      void lateConflict() { Late::Conflict::run(); }

      struct Item { static void run(); };
      void incompleteLocal() { struct Item; using Local = Item; Local::run(); }
    `,
  });

  const incomplete = useFixture('cpp-alias-incomplete', {
    'main.cpp': `
      struct Future;
      using Alias = Future;
      void early() { Alias::run(); }
      struct Future { static void run(); };
      void late() { Alias::run(); }
      struct T { static void run(); };
      template<class T> using Select = T;
      void dependent() { Select<Future>::run(); }
      template<class> using Fixed = T;
      void badArity() { Fixed<int, int>::run(); }
      template<int N, class = void> using Value = T;
      void missingValue() { Value<>::run(); }
      void extraValue() { Value<1, int, char>::run(); }
      using Good = Value<1>;
      using Bad = Value<1, int, char>;
      using Missing = Value<>;
      using Unspecialized = Value;
      using Dependent = Select<Future>;
      void goodChain() { Good::run(); }
      void badChain() { Bad::run(); }
      void missingChain() { Missing::run(); }
      void noArguments() { Unspecialized::run(); }
      void dependentChain() { Dependent::run(); }
      template<class T, int N> using Mixed = T;
      void mixedDependent() { Mixed<Future, 1>::run(); }
      template<int N> requires (N > 0) using Positive = T;
      void constrained() { Positive<0>::run(); }
    `,
    // A common declaration can be completed in a different file in each
    // translation unit. Cache the declared name, never the first consumer.
    'Forward.hpp': 'struct Future; using Partial = Future; typedef Partial Handle;\n',
    'Left.hpp': 'struct Future { static void run(); };\n',
    'Right.hpp': 'struct Future { static void run(); };\n',
    'left.cpp': `
      #include "Forward.hpp"
      #include "Left.hpp"
      void left() { Handle::run(); }
    `,
    'right.cpp': `
      #include "Forward.hpp"
      extern Handle& handle;
      #include "Right.hpp"
      void right() { handle.run(); }
    `,
  });

  const selectionErrors = useFixture('cpp-template-selection-errors', {
    'main.cpp': `
      // [class.friend] Unqualified elaborated friends stop at the nearest namespace.
      struct Client;
      namespace N {
        class Safe { friend class Client; void run(); };
        namespace {
          class Hidden { friend class Client; void run(); };
        }
      }
      struct Client {
        void outerFriend(N::Safe& v) { v.run(); }
        void anonymousFriend(N::Hidden& v) { v.run(); }
      };

      template<auto> struct Number { void run(); };
      struct Unsigned : Number<-1u> {};
      void signedInstead(Unsigned& d) { d.Number<-1>::run(); }
      void wrongSuffix(Unsigned& d) { d.Number<-1ull>::run(); }
      struct Letter : Number<'\\x41'> {};
      void notAChar(Letter& d) { d.Number<65>::run(); }
      template<int> struct Code { void run(); };
      struct Numeric : Code<'\\101'> {};
      void otherEscape(Numeric& d) { d.Code<'\\x42'>::run(); }

      template<class> struct Box { static void run(); };
      template<> struct Box<float> {};
      using Replaced = Box<float>;
      using Indirect = Replaced;
      void selectedSpecialization() { Replaced::run(); }
      void indirectSpecialization() { Indirect::run(); }
      template<> struct Box<int> {};
      using AlsoReplaced = Box<signed int>;
      void equivalentType() { AlsoReplaced::run(); }

      struct Target { static void run(); };
      template<class> using Typed = Target;
      template<bool> using Flag = Target;
      constexpr int count = 1, bound = 3;
      void valueInTypeSlot() { Typed<count < bound>::run(); }
      void extraOperand() { Flag<count < 3, false>::run(); }

      namespace east { template<class T> struct Base { void run(); }; }
      namespace west { template<class T> struct Base { void run(); }; }
      template<class T> struct Both : east::Base<T>, west::Base<T> {
        void ambiguousBases() { this->run(); }
      };
      template struct Both<int>;
    `,
  });

  const lookupErrors = useFixture('cpp-template-lookup-errors', {
    'main.cpp': `
      struct F;
      struct Outer {
        class F;
        class X { friend class F; void run(); };
        class F {};
      };
      struct F {
        void unrelated(Outer::X& x) { x.run(); }
      };
      namespace N {
        struct Enclosing {
          class X { friend class F; void run(); };
        };
      }
      void outsider(N::Enclosing::X& x) { x.run(); }

      template<class T> struct Parent { void run(); };
      template<class T> struct Child : Parent<const T> {};
      using Row = int[4];
      using Ptr = int*[4];
      void dropConst(Child<Row>& x) { x.Parent<int[4]>::run(); }
      void wrongWidth(Child<Row>& x) { x.Parent<const int[5]>::run(); }
      void wrongElement(Child<Row>& x) { x.Parent<const long[4]>::run(); }
      void pointAtConst(Child<Ptr>& x) { x.Parent<const int*[4]>::run(); }
      void innerExtent(Child<int[4][2]>& x) { x.Parent<const int[4][3]>::run(); }
      void reordered(Child<int[4][2]>& x) { x.Parent<const int[2][4]>::run(); }

      struct Owner { static constexpr int value = 4; using Inner = int; };
      Owner obj;
      struct Target { static void run(); };
      template<int> using Fixed = Target;
      template<class> using Typed = Target;
      void typeInValueSlot() { Fixed<decltype(obj)>::run(); }
      void parenthesizedType() { Fixed<decltype((obj))>::run(); }
      void expressionInTypeSlot() { Typed<decltype(0)(4)>::run(); }
      void nestedInValueSlot() { Fixed<decltype(obj)::Inner>::run(); }
      void memberInTypeSlot() { Typed<decltype(obj)::value>::run(); }
    `,
  });

  const impl = 'Method:main.cpp:Impl.run#0';
  const api = 'Method:main.cpp:api.Impl.run#0';
  const header = 'Method:api.h:api.Impl.run#0';
  it.each([
    ['direct', simple, [impl]],
    ['viaUsing', simple, [impl]],
    ['viaTypedef', simple, [impl]],
    ['chain', simple, [impl]],
    ['localLater', simple, [impl]],
    ['nested', simple, ['Method:main.cpp:Outer.Inner.run#0']],
    ['instance', simple, ['Method:main.cpp:Item.run#0']],
    ['anonymousUnion', simple, ['Method:main.cpp:Handle.run#0']],
    ['noMutation', simple, []],
    ['noAliasMutation', simple, []],
    ['noPrivateCall', rejected, []],
    ['noFieldMutation', simple, []],
    ['noPrivateField', simple, []],
    ['namedImport', unnamedUsing, ['Function:Names.hpp:run#0']],
    ['importAll', unnamedUsing, ['Function:Names.hpp:run#0']],
    ['importedAlias', unnamedUsing, ['Method:Names.hpp:api.@anon1.Impl.run#0']],
    ['hiddenOverload', unnamedUsing, []],
    ['nominatedOverload', unnamedUsing, ['Function:main.cpp:run#1~int']],
    ['missingInclude', unnamedUsing, []],
    ['viaField', simple, ['Method:main.cpp:Item.run#0']],
    ['privateField', simple, []],
    ['wrongFieldAccess', simple, []],
    ['throughRef', simple, ['Method:main.cpp:Item.run#0']],
    ['tooDeep', simple, []],
    ['tooDeepRef', simple, []],
    ['sameInherited', simple, [impl]],
    ['inside', simple, [impl]],
    ['privateStatic', simple, []],
    ['namedStatic', simple, [impl]],
    ['privateInstance', simple, []],
    ['privateAlias', simple, []],
    ['privateStaticViaDerived', simple, []],
    ['exposedStatic', simple, [impl]],
    ['privateUsing', simple, []],
    ['protectedViaDerived', simple, []],
    ['publicViaDerived', simple, ['Method:main.cpp:Item.run#0']],
    ['nestedAlias', simple, ['Method:main.cpp:Vendor.Inner.Tool.run#0']],
    ['noLeak', simple, []],
    ['byDirective', simple, ['Method:main.cpp:Vendor.Inner.Tool.run#0']],
    ['noImplicitImport', simple, []],
    ['permitted', simple, ['Method:main.cpp:LockedMethod.run#0']],
    ['directPrivate', simple, []],
    ['receiverPrivate', simple, []],
    ['insideLegacy', simple, [impl]],
    ['privateName', simple, []],
    ['privateLegacy', simple, []],
    ['privateObjectName', simple, []],
    ['exportedName', simple, [impl]],
    ['noObject', simple, []],
    ['privateFirstName', simple, []],
    ['qualifiedFirstName', simple, [impl]],
    ['fromBody', simple, ['Method:main.cpp:Item.run#0']],
    ['noThis', simple, []],
    ['hiddenInherited', simple, []],
    ['reopenedInherited', simple, [impl]],
    ['throughUsing', simple, [impl]],
    ['hiddenAgain', simple, []],
    ['baseToken', simple, [impl]],
    ['inheritedToken', simple, [impl]],
    ['detachedToken', simple, [impl]],
    ['privateToken', simple, []],
    ['outsideToken', simple, []],
    ['inspect', simple, ['Method:main.cpp:Storage.Host.run#0']],
    ['denied', simple, []],
    ['nestedAccess', simple, ['Method:main.cpp:Grant.run#0']],
    ['allowed', simple, ['Method:main.cpp:Grant.run#0']],
    ['unrelated', simple, []],
    ['local', classes, [impl]],
    ['qualifiedDespiteClass', classes, [api]],
    ['detached', classes, [impl]],
    ['inside', namespaces, [api]],
    ['reopened', namespaces, [api]],
    ['unqualified', namespaces, []],
    ['qualified', namespaces, [api]],
    ['wrong', namespaces, []],
    ['target', namespaces, [api]],
    ['nestedNamespace', namespaces, [api]],
    ['both', namespaces, [api, 'Method:main.cpp:other.Other.run#0']],
    ['outside', namespaces, []],
    ['invisibleTarget', namespaces, []],
    ['afterBrace', namespaces, [api]],
    ['wrongOwner', namespaces, []],
    ['inlineAlias', namespaces, ['Method:main.cpp:versioned.v1.Impl.run#0']],
    ['throughAlias', instances, [api]],
    ['throughNamespace', instances, [api]],
    ['unqualifiedInstance', instances, []],
    ['mutableResult', subscript, ['Method:main.cpp:Value.run#0~receiver:none-rvalue']],
    ['constResult', subscript, []],
    ['combined', subscript, []],
    ['unrelated', subscript, []],
    ['earlyInstance', headers, []],
    ['included', headers, ['Method:impl.h:Impl.run#0']],
    ['beforeInclude', headers, []],
    ['qualifiedHeader', headers, [header]],
    ['afterInclude', headers, [header]],
    ['beforeUsing', headers, []],
    ['afterUsing', headers, [header]],
    ['lateHeader', reversed, []],
    ['viaMiddle', nestedIncludes, ['Method:main.cpp:Item.run#0']],
    ['tooLate', includeCycle, []],
    ['fromHeader', agreed, ['Method:Type.hpp:Item.run#0']],
    ['afterPointer', factories, ['Method:main.cpp:Item.run#0']],
    ['afterValue', factories, ['Method:main.cpp:Item.run#0']],
    ['wrongArrow', factories, []],
    ['wrongDot', factories, []],
    ['inShared', sameNamespace, ['Method:Chosen.hpp:N.X.Item.run#0']],
    ['inShared', splitNamespace, []],
    ['directInShared', sameNamespace, ['Method:Chosen.hpp:N.X.Item.run#0']],
    ['directInShared', splitNamespace, []],
    ['fromOne', splitNamespace, ['Method:Chosen.hpp:N.X.Item.run#0']],
    ['fromTwo', splitNamespace, ['Method:Shared.hpp:X.Item.run#0']],
    ['inHeader', conflicting, []],
    ['firstContext', conflicting, ['Method:one.cpp:Item.run#0']],
    ['secondContext', conflicting, ['Method:two.cpp:Item.run#0']],
    ['typedFirst', conflicting, ['Method:one.cpp:Item.run#0']],
    ['typedSecond', conflicting, ['Method:two.cpp:Item.run#0']],
    ['lateContext', conflicting, []],
    ['validHeaderAlias', headerAliases, ['Method:early.cpp:Source.Item.run#0']],
    ['validHeaderChain', headerAliases, ['Method:early.cpp:Source.Item.run#0']],
    ['validHeaderDirect', headerAliases, ['Method:early.cpp:Source.Item.run#0']],
    ['throughWrapper', headerAliases, ['Method:early.cpp:Source.Item.run#0']],
    ['throughRelay', headerAliases, ['Method:early.cpp:Source.Item.run#0']],
    ['leakedAlias', headerAliases, []],
    ['lateHeaderAlias', headerAliases, []],
    ['lateHeaderDirect', headerAliases, []],
    ['lateWrapper', headerAliases, []],
    ['viaForwarder', forwarding, ['Method:early.cpp:Source.Item.run#0']],
    ['viaSecond', forwarding, ['Method:early.cpp:Source.Item.run#0']],
    ['reversedHeaders', forwarding, []],
    ['viaFriend', protectedPath, ['Method:main.cpp:Root.run#0']],
    ['throughMiddle', protectedPath, []],
    ['throughSibling', protectedPath, []],
    ['explicitRoot', protectedPath, ['Method:main.cpp:Root.run#0']],
    ['viaOwnObject', protectedPath, ['Method:main.cpp:Root.run#0']],
    ['throughBase', protectedPath, []],
    ['explicitMiddle', protectedPath, []],
    ['noGrant', protectedPath, []],
    ['granted', globalFriends, ['Method:main.cpp:Host.run#0']],
    ['grantedAlias', globalFriends, ['Method:main.cpp:Impl.run#0']],
    ['denied', globalFriends, []],
    ['deniedAlias', globalFriends, []],
    ['innerFriend', globalFriends, ['Method:main.cpp:Outer.Inner.Host.run#0']],
    ['outerPeer', globalFriends, []],
    ['member', detachedAccess, ['Method:main.cpp:Base.run#0']],
    ['invalid', detachedAccess, []],
    ['external', detachedAccess, []],
    ['tooEarly', detachedAccess, []],
    ['inside', detachedAccess, ['Method:main.cpp:Outer.Nested.run#0']],
    ['read', detachedAccess, ['Method:main.cpp:Outer.Nested.run#0']],
    ['deniedRead', detachedAccess, []],
    ['differentArgument', templateBase, []],
    ['wrongCount', templateBase, []],
    ['missingArgument', templateBase, []],
    ['wrongSelf', templateBase, []],
    ['shadowParameter', templateBase, []],
    ['wrongAncestor', templateBase, []],
    ['shadowArgument', templateBase, []],
    ['shadowObject', templateBase, []],
    ['lockedBase', templateBase, []],
    ['notTemplate', templateBase, []],
    ['differentCharacter', templateBase, []],
    ['differentString', templateBase, []],
    ['mixedShadow', templateBase, []],
    ['literalForType', argumentsAndFriends, []],
    ['builtinForValue', argumentsAndFriends, []],
    ['classForValue', argumentsAndFriends, []],
    ['pointerForValue', argumentsAndFriends, []],
    ['nestedForValue', argumentsAndFriends, []],
    ['throughWrong', argumentsAndFriends, []],
    ['objectWrong', argumentsAndFriends, []],
    ['sibling', argumentsAndFriends, []],
    ['wrongValue', argumentsAndFriends, []],
    ['wrongDeduced', argumentsAndFriends, []],
    ['wrongRef', argumentsAndFriends, []],
    ['wrongNested', argumentsAndFriends, []],
    ['absent', qualifiedSubobjects, []],
    ['repeated', qualifiedSubobjects, []],
    ['hiddenSpecialization', qualifiedSubobjects, []],
    ['virtualAndOwn', qualifiedSubobjects, []],
    ['separateParents', qualifiedSubobjects, []],
    ['separateVirtualParents', qualifiedSubobjects, []],
    ['wrongPointee', qualifiedSubobjects, []],
    ['wrongConst', qualifiedSubobjects, []],
    ['wrongPointer', qualifiedSubobjects, []],
    ['aliasConst', qualifiedSubobjects, []],
    ['shadow', qualifiedSubobjects, []],
    ['wrongCv', qualifiedSubobjects, []],
    ['ordinary', specializationErrors, []],
    ['ordinaryAlias', specializationErrors, []],
    ['ambiguousOwner', specializationErrors, []],
    ['mixedBase', specializationErrors, []],
    ['wrongExtent', specializationErrors, []],
    ['wrongType', specializationErrors, []],
    ['wrongBinary', specializationErrors, []],
    ['wrongAlias', specializationErrors, []],
    ['wrongQualifier', specializationErrors, []],
    ['bare', specializationErrors, []],
    ['tooFew', specializationErrors, []],
    ['tooMany', specializationErrors, []],
    ['wrongKind', specializationErrors, []],
    ['replaced', specializationErrors, []],
    ['replacedChain', specializationErrors, []],
    ['partial', specializationErrors, []],
    ['external', specializationErrors, []],
    ['incompleteSpecialization', specializationErrors, []],
    ['outerFriend', selectionErrors, []],
    ['anonymousFriend', selectionErrors, []],
    ['signedInstead', selectionErrors, []],
    ['wrongSuffix', selectionErrors, []],
    ['notAChar', selectionErrors, []],
    ['otherEscape', selectionErrors, []],
    ['selectedSpecialization', selectionErrors, []],
    ['indirectSpecialization', selectionErrors, []],
    ['equivalentType', selectionErrors, []],
    ['valueInTypeSlot', selectionErrors, []],
    ['extraOperand', selectionErrors, []],
    ['ambiguousBases', selectionErrors, []],
    ['unrelated', lookupErrors, []],
    ['outsider', lookupErrors, []],
    ['dropConst', lookupErrors, []],
    ['wrongWidth', lookupErrors, []],
    ['wrongElement', lookupErrors, []],
    ['pointAtConst', lookupErrors, []],
    ['innerExtent', lookupErrors, []],
    ['reordered', lookupErrors, []],
    ['typeInValueSlot', lookupErrors, []],
    ['parenthesizedType', lookupErrors, []],
    ['expressionInTypeSlot', lookupErrors, []],
    ['nestedInValueSlot', lookupErrors, []],
    ['memberInTypeSlot', lookupErrors, []],
    ['permittedFriend', qualifiedFriends, ['Method:main.cpp:Outer.detail.Secret.run#0']],
    ['impostor', qualifiedFriends, []],
    ['beforeDirectiveMember', directive, []],
    ['afterDirectiveMember', directive, [api]],
    ['ambiguousCommon', directive, []],
    ['ambiguous', rejected, []],
    ['pointer', rejected, []],
    ['reference', rejected, []],
    ['pointerDot', rejected, []],
    ['referenceArrow', rejected, []],
    ['extraPointer', rejected, []],
    ['pointerParameter', rejected, []],
    ['pointerLocal', rejected, []],
    ['pointerNew', rejected, []],
    ['pointerResult', rejected, []],
    ['pointerField', rejected, []],
    ['pointerTemplate', rejected, []],
    ['qualifiedPointers', rejected, []],
    ['pointerToReference', rejected, []],
    ['dotOnPointer', rejected, []],
    ['arrowOnValue', rejected, []],
    ['qualifiedBase', rejected, ['Method:main.cpp:Left.run#0']],
    ['invalidBase', rejected, []],
    ['pointerQualifier', rejected, []],
    ['hiddenBase', rejected, []],
    ['misspelledBase', rejected, []],
    ['invalidAccess', rejected, []],
    ['invalidClassDot', rejected, []],
    ['invalidClassArrow', rejected, []],
    ['ambiguousInstance', rejected, []],
    ['repeatedBaseImport', rejected, []],
    ['privateBase', rejected, []],
    ['protectedBase', rejected, []],
    ['protectedStatic', rejected, []],
    ['differentInherited', rejected, []],
    ['hiddenNamespace', rejected, []],
    ['lateAlias', rejected, []],
    ['recursiveAlias', rejected, []],
    ['distinctBases', rejected, []],
    ['ambiguousUsing', rejected, []],
    ['ambiguousDirective', rejected, []],
    ['lateConflict', rejected, []],
    ['incompleteLocal', rejected, []],
    ['early', incomplete, []],
    ['late', incomplete, ['Method:main.cpp:Future.run#0']],
    ['left', incomplete, ['Method:Left.hpp:Future.run#0']],
    ['right', incomplete, ['Method:Right.hpp:Future.run#0']],
    ['dependent', incomplete, []],
    ['badArity', incomplete, []],
    ['missingValue', incomplete, []],
    ['extraValue', incomplete, []],
    ['goodChain', incomplete, ['Method:main.cpp:T.run#0']],
    ['badChain', incomplete, []],
    ['missingChain', incomplete, []],
    ['noArguments', incomplete, []],
    ['dependentChain', incomplete, []],
    ['mixedDependent', incomplete, []],
    ['constrained', incomplete, []],
  ] as const)('publishes only the visible run declarations for %s', (caller, run, expected) => {
    const result = run();
    expect(result.scopeExtractionFailures).toEqual([]);
    if (expected.length === 0) {
      expect([
        ...getNodesByLabel(result, 'Function'),
        ...getNodesByLabel(result, 'Method'),
      ]).toContain(caller);
    }
    expect(findDanglingEdges(result)).toEqual([]);
    expect(runTarget(result, caller)).toEqual(expected);
  });

  it('limits private alias friendship to the declared member overload', () => {
    const result = argumentsAndFriends();
    expect(result.scopeExtractionFailures).toEqual([]);
    expect(findDanglingEdges(result)).toEqual([]);
    expect(
      getRelationships(result, 'CALLS')
        .filter((edge) => edge.target === 'run')
        .map((edge) => [edge.rel.sourceId, edge.rel.targetId]),
    ).toEqual([['Method:main.cpp:Reader.read#0', 'Method:main.cpp:Impl.run#0']]);
  });

  const param = useFixture('cpp-alias-dependent', {
    'main.cpp': `
      struct Impl { void run(); static void make(); };
      using Alias = Impl;
      template<class Alias> void caller(Alias x) { x.run(); Alias::make(); }
    `,
  });
  it('does not bind dependent instance or static calls to an outer alias', () => {
    const result = param();
    expect(result.scopeExtractionFailures).toEqual([]);
    expect(getNodesByLabel(result, 'Function')).toContain('caller');
    expect(getRelationships(result, 'CALLS').filter((edge) => edge.source === 'caller')).toEqual(
      [],
    );
  });

  const project = fileURLToPath(
    new URL('../../../../../test/fixtures/compiler-conformance/cpp-alias-header/', import.meta.url),
  );

  it('reuses the declaration and include evidence on repeated typed calls', async () => {
    const { populateCppTypeAliasScopes, cppAliasReceiverOwner } =
      await import('../../../../../dist/core/ingestion/languages/cpp/type-aliases.js');
    let hits = 0;
    const result = await runPipelineFromRepo(project, () => {}, {
      onScopeResolved({ parsedFiles, indexes }) {
        const input = parsedFiles.find((file) => file.filePath === 'Caller.cpp');
        const type = input?.scopes
          .flatMap((scope) => [...scope.typeBindings.values()])
          .find((ref) => ref.rawName === 'api::Alias');
        if (!type) throw new Error('Missing typed receiver');
        // Use real scopes and count reads instead of asserting elapsed time.
        let scopeReads = 0;
        let importReads = 0;
        const files = parsedFiles.map((file) => ({
          ...file,
          get scopes() {
            scopeReads++;
            return file.scopes;
          },
        }));
        const measured = {
          ...indexes,
          get imports() {
            importReads++;
            return indexes.imports;
          },
        };
        populateCppTypeAliasScopes(files, measured);
        const owner = cppAliasReceiverOwner(type, measured);
        expect(owner?.filePath).toBe('Types.hpp');
        expect(scopeReads > 0 && importReads > 0).toBe(true);
        scopeReads = importReads = 0;
        for (let i = 0; i < 128; i++) {
          if (cppAliasReceiverOwner(type, measured)?.nodeId === owner?.nodeId) hits++;
        }
        expect([scopeReads, importReads]).toEqual([0, 0]);
      },
    });
    expect(result.scopeExtractionFailures).toEqual([]);
    expect(hits).toBe(128);
  });

  it('keeps header aliases usable after releasing parsed files', async () => {
    const store = await mkdtemp(join(tmpdir(), 'cpp-alias-store-'));
    try {
      for (const mode of ['0', '1']) {
        stubEnv('GITNEXUS_DISK_SCOPE_INDEX', mode);
        const result = await runPipelineFromRepo(project, () => {}, {
          parsedFileStorePath: join(store, mode),
        });
        expect(result.scopeExtractionFailures).toEqual([]);
        expect(
          getRelationships(result, 'CALLS')
            .map((edge) => edge.source + ' -> ' + edge.rel.targetId)
            .sort(),
        ).toEqual([
          'arrow -> Method:Types.hpp:api.Impl.read#0',
          'chained -> Method:Types.hpp:api.Impl.id#0',
          'constant -> Method:Types.hpp:api.Impl.read#0',
          'dot -> Method:Types.hpp:api.Impl.read#0',
          'early -> Method:Types.hpp:api.Impl.id#0',
          'later -> Method:Types.hpp:api.Impl.id#0',
          'localQualified -> Method:Types.hpp:api.Impl.read#0',
          'pointer -> Method:Types.hpp:api.Impl.read#0',
          'reference -> Method:Types.hpp:api.Impl.read#0',
        ]);
      }
    } finally {
      restoreEnv();
      await rm(store, { recursive: true, force: true });
    }
  });
});

it('restricts a common alias name to the headers of its translation unit', async () => {
  const { populateCppTypeAliasScopes, cppAliasReceiverOwner } =
    await import('../../../../../dist/core/ingestion/languages/cpp/type-aliases.js');
  const root = await mkdtemp(join(tmpdir(), 'cpp-alias-units-'));
  const units = 12;
  try {
    const files: Record<string, string> = { 'Shared.hpp': 'using Local = Source;\n' };
    for (let i = 0; i < units; i++) {
      files[`H${i}.hpp`] = `namespace api { struct C${i} { int run(); }; using Handle = C${i}; }\n`;
      files[`U${i}.cpp`] = `#include "H${i}.hpp"
struct Source { int run(); };
#include "Shared.hpp"
int f${i}(api::Handle h) { return h.run(); }
int shared${i}(Local x) { return x.run(); }
`;
    }
    writeFixtureRepo(root, files);
    let warmReads = -1;
    const result = await runPipelineFromRepo(root, () => {}, {
      onScopeResolved({ parsedFiles, indexes }) {
        let reads = 0;
        const measured = {
          ...indexes,
          get imports() {
            reads++;
            return indexes.imports;
          },
        };
        populateCppTypeAliasScopes(parsedFiles, measured);
        const refs = parsedFiles.flatMap((file) =>
          file.scopes.flatMap((scope) =>
            [...scope.typeBindings.values()].filter(
              (ref) => ref.rawName === 'api::Handle' || ref.rawName === 'Local',
            ),
          ),
        );
        expect(refs.length).toBe(2 * units);
        const lookup = () => refs.map((ref) => cppAliasReceiverOwner(ref, measured)?.filePath);
        const expected = lookup();
        expect(new Set(expected).size).toBe(2 * units);
        refs.reverse();
        reads = 0;
        expect(lookup()).toEqual(expected.reverse());
        warmReads = reads;
      },
    });
    expect(result.scopeExtractionFailures).toEqual([]);
    for (let i = 0; i < units; i++) {
      expect(runTarget(result, `f${i}`)).toEqual([`Method:H${i}.hpp:api.C${i}.run#0`]);
      expect(runTarget(result, `shared${i}`)).toEqual([`Method:U${i}.cpp:Source.run#0`]);
    }
    expect(warmReads).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
