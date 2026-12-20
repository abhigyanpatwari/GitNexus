import { analyzeMembers as analyze } from '../../../support/worker.js';
/**
 * #2874 — C++ member ids keep every enclosing scope.
 *
 * A collapse is worse than a miss: two members that share an id make every
 * CALLS edge land on whichever node was written last. These cases pin the
 * shapes the first attempt got wrong:
 *
 *   - nested namespaces and nested classes
 *   - an out-of-line definition, including one written inside the namespace
 *     whose qualifier already names that namespace (no `N.N.Box`)
 *   - two template specializations in one file
 *   - anonymous namespaces whose ids do not contain a byte offset
 *
 * Every CALLS assertion names both ends. The source id is built by caller
 * attribution and the target id by the definition phase; the edge exists only
 * when those two strings are the same.
 */
import { describe, expect, it } from '../../../support/fixtures.js';
const memberIds = (ids: readonly string[], label: string): readonly string[] =>
  ids.filter((id) => id.startsWith(`${label}:`));

describe('C++ member ids keep enclosing scope (#2874)', () => {
  it('keeps nested C++ namespaces, nested classes, and out-of-line definitions distinct', async () => {
    const { calls, ids } = await analyze({
      'nested.cpp': `
        namespace N {
          struct Box { void save() { } void run() { save(); } };
          namespace M { struct Box { void save() { } void run() { save(); } }; }
          struct Outer { struct Inner { void save() { } void run() { save(); } }; };
        }
        struct Box { void save() { } void run() { save(); } };
        struct Inner { void save() {} };

        namespace N { void Box::save() {} }
        void N::M::Box::save() {}
        namespace N { void N::Outer::Inner::save() {} }
        void ::Box::save() {}
      `,
    });

    const methods = memberIds(ids, 'Method').filter((id) => id.includes('nested.cpp'));
    expect(methods).toEqual(
      expect.arrayContaining([
        'Method:nested.cpp:N.Box.save#0',
        'Method:nested.cpp:N.Box.run#0',
        'Method:nested.cpp:N.M.Box.save#0',
        'Method:nested.cpp:N.M.Box.run#0',
        'Method:nested.cpp:N.Outer.Inner.save#0',
        'Method:nested.cpp:N.Outer.Inner.run#0',
        'Method:nested.cpp:Box.save#0',
        'Method:nested.cpp:Box.run#0',
        'Method:nested.cpp:Inner.save#0',
      ]),
    );
    expect(methods.filter((id) => id.includes('N.N.'))).toEqual([]);
    expect(calls).toEqual(
      expect.arrayContaining([
        'Method:nested.cpp:N.Box.run#0 -> Method:nested.cpp:N.Box.save#0',
        'Method:nested.cpp:N.M.Box.run#0 -> Method:nested.cpp:N.M.Box.save#0',
        'Method:nested.cpp:N.Outer.Inner.run#0 -> Method:nested.cpp:N.Outer.Inner.save#0',
        'Method:nested.cpp:Box.run#0 -> Method:nested.cpp:Box.save#0',
      ]),
    );
  });

  it('gives same-file template specializations distinct ids and matches the out-of-line body', async () => {
    const { ids } = await analyze({
      'spec.cpp': `
        namespace N {
          template <class T> struct Box { void save() {} };
          template <> struct Box<bool> { void save(); };
        }
        template <> struct Box<bool> { void save(); };
        template <> void N::Box<bool>::save() {}
        template <> void Box<bool>::save() {}
        template <class T> void N::Box<T>::save() {}
        namespace A {
          template <class T> struct Box { void save(); };
          template <> struct Box<std::string> { void save(); };
        }
        template <> void A::Box<std::string>::save() {}
      `,
    });
    const methods = memberIds(ids, 'Method').filter((id) => id.includes('spec.cpp'));
    expect(methods).toEqual(
      expect.arrayContaining([
        'Method:spec.cpp:N.Box.save#0~c:16619u1',
        'Method:spec.cpp:N.Box<bool>.save#0',
        'Method:spec.cpp:Box<bool>.save#0',
        'Method:spec.cpp:A.Box<std::string>.save#0',
      ]),
    );
    expect(methods.filter((id) => id === 'Method:spec.cpp:Box<bool>.save#0')).toHaveLength(1);
    expect(methods.filter((id) => id === 'Method:spec.cpp:N.Box<bool>.save#0')).toHaveLength(1);
    expect(methods.filter((id) => id === 'Method:spec.cpp:A.Box<std::string>.save#0')).toHaveLength(
      1,
    );
    expect(methods.some((id) => id.includes('N.N.') || id.includes('Box<std.'))).toBe(false);
  });

  it('keeps anonymous-namespace member ids stable when bytes above them move', async () => {
    const body = `
      namespace { struct Item { void save() {} int value; }; }
      namespace N {
        namespace { struct Item { void save() {} }; }
        namespace { struct Item { void save() {} }; }
      }
    `;
    const shifted = await analyze({ 'anon.cpp': `/* ${'x'.repeat(400)} */\n${body}` });
    const original = await analyze({ 'anon.cpp': body });
    const member = (ids: readonly string[]) =>
      ids.filter(
        (id) =>
          id.includes('anon.cpp') &&
          (id.startsWith('Method:') || id.startsWith('Property:') || id.startsWith('Struct:')),
      );
    expect(member(shifted.ids)).toEqual(member(original.ids));
    const anonIds = member(original.ids).filter((id) => id.includes('@anon'));
    expect(anonIds).toEqual(
      expect.arrayContaining([
        'Struct:anon.cpp:@anon1.Item',
        'Method:anon.cpp:@anon1.Item.save#0',
        'Property:anon.cpp:@anon1.Item.value',
        'Struct:anon.cpp:N.@anon1.Item',
        'Method:anon.cpp:N.@anon1.Item.save#0',
        'Struct:anon.cpp:N.@anon2.Item',
        'Method:anon.cpp:N.@anon2.Item.save#0',
      ]),
    );
    expect(anonIds.some((id) => /@anon\d{2,}/.test(id))).toBe(false);
  });

  it('owns out-of-line members by the unnamed block that defines each type (valid C++)', async () => {
    // g++ -std=c++17 -fsyntax-only accepts this: the three blocks are one
    // namespace, and each definition belongs to the block declaring its type.
    const body = `
      namespace { struct A { void f(); }; }
      namespace { struct B { void g(); }; }
      namespace { void A::f() {} void B::g() {} }
    `;
    const original = await analyze({ 'split.cpp': body });
    const shifted = await analyze({ 'split.cpp': `/* moved */\n${body}` });
    const members = (ids: readonly string[]) => ids.filter((id) => id.includes('split.cpp:@anon'));
    expect(members(original.ids)).toEqual([
      'Method:split.cpp:@anon1.A.f#0',
      'Method:split.cpp:@anon2.B.g#0',
      'Struct:split.cpp:@anon1.A',
      'Struct:split.cpp:@anon2.B',
    ]);
    expect(members(shifted.ids)).toEqual(members(original.ids));
  });
});
