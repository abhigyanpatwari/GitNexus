import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

// `super` calls the next version of the method it is written in. The source
// never repeats that method's name, so these calls had no edge at all.

const SOURCE = `
module Outer
  def mixed; end
  def deep; end
end

module Loud
  include Outer
  def shout; end
  def mixed; super; end
  def both; end
  def alone; super; end
end

module Late
  def both; end
end

module Early
  def guarded; end
  def wrapped; super; end
end

module Tools
  def make; end
  def twice; end
end

class Animal
  include Loud
  attr_reader :title
  def initialize(name); end
  def bare; end
  def empty_parens; end
  def with_arguments(food); end
  def without_parens(food); end
  def splat(a, b); end
  def brace_block; end
  def do_block; end
  def value; end
  def returned; end
  def condition; end
  def in_block; end
  def in_rescue; end
  def in_string; end
  def in_default; end
  def in_endless; end
  def name=(value); end
  def both; end
  def guarded; end
  def wrapped; end
  def more_arguments; end
  def singleton_only; end
  def chained; end
  def merge(x); end
  def defined_inside; end
  def through_class_new; end
  def other_object; end
  def nested; end
  def self.build(x); end
  def self.in_class_self; end
  def self.by_constant; end
  def self.instance_only; end
  def self.twice; end
end

class Middle < Animal
end

class Dog < Middle
  include Late
  include Loud
  prepend Early
  extend Tools

  def initialize(name); super; end
  def bare; super; end
  def empty_parens; super(); end
  def with_arguments(food); super(food); end
  def without_parens(food); super food; end
  def splat(*args); super(*args); end
  def brace_block; super { |x| x }; end
  def do_block
    super do |x|
      x
    end
  end
  def value; x = super; x; end
  def returned; return super; end
  def condition; super && true; end
  def in_block; [1].each { super() }; end
  def in_rescue; nil; rescue StandardError; super; end
  def in_string; "a #{super}"; end
  def in_default(x = super()); x; end
  def in_endless = super
  def name=(value); super; end
  def title; super; end
  def shout; super; end
  def deep; super; end
  def both; super; end
  def guarded; super; end
  def more_arguments; super(1, 2); end

  def self.build(x); super; end
  class << self
    def in_class_self; super; end
  end
  def Dog.by_constant; super; end
  def self.make; super; end
  def self.twice; super; end

  # No parent method of the same kind.
  def instance_only; super; end
  def self.singleton_only; super; end
  def missing; super; end

  # Calls a method on the returned value.
  def chained; super.merge(1); end

  # Not a method of Dog.
  def maker
    define_method(:defined_inside) { super() }
  end
  Other = Class.new(Object) do
    def through_class_new; super; end
  end
  TARGET = Object.new
  def TARGET.other_object; super; end
end

class Loner
  def missing; super; end
  def bare; super; end
end

class Framework < ActiveRecord::Base
  def bare; super; end
end

def bare; super; end
`;

/** Each `super` in Dog and the method it continues with. */
const LINKED: ReadonlyArray<readonly [string, string]> = [
  ['initialize', 'Animal.initialize'],
  ['bare', 'Animal.bare'],
  ['empty_parens', 'Animal.empty_parens'],
  ['with_arguments', 'Animal.with_arguments'],
  ['without_parens', 'Animal.without_parens'],
  ['splat', 'Animal.splat'],
  ['brace_block', 'Animal.brace_block'],
  ['do_block', 'Animal.do_block'],
  ['value', 'Animal.value'],
  ['returned', 'Animal.returned'],
  ['condition', 'Animal.condition'],
  ['in_block', 'Animal.in_block'],
  ['in_rescue', 'Animal.in_rescue'],
  ['in_string', 'Animal.in_string'],
  ['in_default', 'Animal.in_default'],
  ['in_endless', 'Animal.in_endless'],
  ['name=', 'Animal.name='],
  ['title', 'Animal.title'],
  ['more_arguments', 'Animal.more_arguments'],
  ['chained', 'Animal.chained'],
  // Modules.
  ['shout', 'Loud.shout'],
  ['deep', 'Outer.deep'],
  // Animal already has Loud, so only Late comes before Animal.
  ['both', 'Late.both'],
  // Early is prepended: it runs before Dog, never after it.
  ['guarded', 'Animal.guarded'],
  // Class-level methods.
  ['build', 'Animal.build'],
  ['in_class_self', 'Animal.in_class_self'],
  ['by_constant', 'Animal.by_constant'],
  ['make', 'Tools.make'],
  ['twice', 'Tools.twice'],
];

const UNLINKED = [
  'Dog.instance_only',
  'Dog.singleton_only',
  'Dog.missing',
  'Dog.maker',
  'Loner.missing',
  'Loner.bare',
  'Framework.bare',
  // Which class includes the module decides where these go.
  'Loud.alone',
  'Early.wrapped',
];

describe('Ruby super calls', () => {
  const result = useFixture('rb-super', { 'app.rb': SOURCE }, { skipGraphPhases: true });

  const shortId = (id: string): string => id.replace(/^.*app\.rb:/, '').replace(/#\d+$/, '');

  function targetsOf(method: string): string[] {
    // Without this, a method that is missing from the graph would look like one without calls.
    let exists = false;
    result().graph.forEachNode((node) => {
      if (node.label === 'Method' && shortId(node.id) === method) exists = true;
    });
    expect(exists, `${method} is in the graph`).toBe(true);
    return getRelationships(result(), 'CALLS')
      .filter((edge) => shortId(edge.rel.sourceId) === method)
      .map((edge) => shortId(edge.rel.targetId));
  }

  for (const [method, target] of LINKED)
    it(`links ${method} to ${target}`, () => {
      expect(targetsOf(`Dog.${method}`)).toEqual([target]);
    });

  it('links a module method to a module that it includes', () => {
    expect(targetsOf('Loud.mixed')).toEqual(['Outer.mixed']);
  });

  for (const method of UNLINKED)
    it(`does not guess for ${method}`, () => {
      expect(targetsOf(method)).toEqual([]);
    });

  it('adds no other call, including from a def that is not a method of Dog', () => {
    const fromSuper = getRelationships(result(), 'CALLS').filter((edge) =>
      ['bare', 'defined_inside', 'through_class_new', 'other_object', 'merge'].includes(
        edge.target,
      ),
    );
    expect(fromSuper.map((edge) => shortId(edge.rel.sourceId))).toEqual(['Dog.bare']);
  });
});

describe('Ruby super calls across files', () => {
  const result = useFixture('rb-super-files', {
    'lib/base.rb': 'class Base\n  def save; end\n  def self.load; end\nend\n',
    'lib/audit.rb': 'module Audit\n  def save; super; end\nend\n',
    'lib/other.rb': 'class Other\n  def save; end\n  def self.load; end\nend\n',
    'lib/user.rb': `require_relative 'base'
require_relative 'audit'
class User < Base
  include Audit
  def save; super; end
  def self.load; super; end
end
`,
  });

  it('follows the parent class and the module in their own files', () => {
    const calls = getRelationships(result(), 'CALLS')
      .filter((edge) => edge.sourceFilePath.endsWith('user.rb'))
      .map((edge) => `${edge.source} -> ${edge.targetFilePath}`)
      .sort();
    expect(calls).toEqual(['load -> lib/base.rb', 'save -> lib/audit.rb']);
  });
});

/** Modules and classes around one `super`, and the method that Ruby runs next. */
const ORDERS: ReadonlyArray<
  readonly [name: string, source: string, target: string | undefined, label?: 'Property']
> = [
  [
    'keeps the place of a module that two modules share',
    `module Shared; def go; end; end
module First; include Shared; def go; end; end
module Second; include Shared; end
class Host; include First; include Second; def go; super; end; end`,
    'First.go',
  ],
  [
    'puts the modules behind a shared one after it',
    `module Shared; end
module Tail; def go; end; end
module First; include Shared; end
module Second; include Tail; include Shared; end
module Other; def go; end; end
class Host; include Other; include First; include Second; def go; super; end; end`,
    'Tail.go',
  ],
  [
    'takes the first module of one include',
    `module First; def go; end; end
module Second; def go; end; end
class Host; include First, Second; def go; super; end; end`,
    'First.go',
  ],
  [
    'takes the module of the last include',
    `module First; def go; end; end
module Second; def go; end; end
class Host; include First; include Second; def go; super; end; end`,
    'Second.go',
  ],
  [
    'takes the first module of one extend',
    `module First; def go; end; end
module Second; def go; end; end
class Host; extend First, Second; def self.go; super; end; end`,
    'First.go',
  ],
  [
    'skips a module that the parent class extends too',
    `module Tools; def go; end; end
class Base; extend Tools; def self.go; end; end
class Host < Base; extend Tools; def self.go; super; end; end`,
    'Base.go',
  ],
  [
    'runs a module that the parent class prepends before the parent method',
    `module Early; def go; end; end
class Base; prepend Early; def go; end; end
class Host < Base; def go; super; end; end`,
    'Early.go',
  ],
  [
    'keeps the method around a singleton class header',
    `class Base; def go; end; end
class Host < Base; def go; class << (super); end; end; end`,
    'Base.go',
  ],
  [
    'continues a class-level method defined in another one',
    `class Base; def self.go; end; end
class Host < Base; def self.setup; def self.go; super; end; end; end`,
    'Base.go',
  ],
  ...['def self.go; super; end', 'def go; super; end'].map((nested): (typeof ORDERS)[number] => [
    `continues \`${nested}\` in a method of \`class << self\``,
    `class Base; def self.go; end; def go; end; end
class Host < Base; class << self; def setup; ${nested}; end; end; end`,
    'Base.go',
  ]),
  [
    'takes a reader that replaces an earlier method',
    `class Base; def go; end; attr_reader :go; end
class Host < Base; def go; super; end; end`,
    'Base.go',
    'Property',
  ],
  [
    'takes a method that replaces an earlier reader',
    `class Base; attr_reader :go; def go; end; end
class Host < Base; def go; super; end; end`,
    'Base.go',
  ],
  [
    'does not count `defined?` as a call',
    `class Base; def go; end; def self.go; end; def other; end; end
class Host < Base
def go; defined?(super); end
def self.go; defined? super; end
def other; defined?(super(1)); end
end`,
    undefined,
  ],
  [
    'finds the call that `defined?` guards',
    `class Base; def go; end; end
class Host < Base; def go; super if defined?(super); end; end`,
    'Base.go',
  ],
  [
    'finds a call that `defined?` needs for its question',
    `class Base; def go; end; end
class Host < Base; def go; defined?(super.size); end; end`,
    'Base.go',
  ],
  ...[
    'foo(super.size)',
    'super + 1',
    '!super',
    'super[0]',
    'super::SIZE',
    '[super.size]',
    'foo(*super.list)',
    'foo(size: super.size)',
    '(super.size)',
    'super.size.zero?',
  ].map((asked): (typeof ORDERS)[number] => [
    `finds the call that \`defined?(${asked})\` runs`,
    `class Base; def go; end; end
class Host < Base; def go; defined?(${asked}); end; end`,
    'Base.go',
  ]),
  ...[
    'super.size && 1',
    'super.size or 1',
    'super.size { 1 }',
    'foo(super.size) { 1 }',
    'foo(&super.size)',
    'x = super.size',
    'super.size; 1',
    'super(super.size)',
    '"#{super.size}"',
    'defined?(super.size)',
    'foo + super',
  ].map((asked): (typeof ORDERS)[number] => [
    `does not link \`defined?(${asked})\`, which runs no \`super\``,
    `class Base; def go; end; end
class Host < Base; def go; defined?(${asked}); end; end`,
    undefined,
  ]),
  [
    'takes the last of several methods with one name',
    `class Base; def go(x); end; def go; end; end
class Host < Base; def go; super(1); end; end`,
    'Base.go#0',
  ],
  [
    'links two methods with the same parameters by the one node they share',
    `class Base; def self.go; end; def self.go; end; end
class Host < Base; def self.go; super; end; end`,
    'Base.go',
  ],
  [
    'does not choose between definitions by the number of arguments',
    `class Base
def go; end
if ENV['A'] then def go(x); end end
end
class Host < Base; def go; super(); end; end`,
    undefined,
  ],
  ...[
    "while ENV['A'] do def go(x); end end",
    "def go(x); end until ENV['A']",
    'for i in LIST do def go(x); end end',
  ].map((later): (typeof ORDERS)[number] => [
    `does not know whether \`${later}\` runs`,
    `class Base
def go; end
${later}
end
class Host < Base; def go; super; end; end`,
    undefined,
  ]),
  ...[
    "if ENV['A'] then class << self; def go(x); end; end end",
    "class << self; if ENV['A'] then def go(x); end end; end",
  ].map((later): (typeof ORDERS)[number] => [
    `does not know whether the class-level \`${later}\` runs`,
    `class Base
def self.go; end
${later}
end
class Host < Base; def self.go; super; end; end`,
    undefined,
  ]),
  [
    'does not know whether a class is reopened in a branch',
    `class Base; def go; end; end
if ENV['A'] then class Base; def go(x); end; end end
class Host < Base; def go; super; end; end`,
    undefined,
  ],
  [
    'finds a method in an earlier part of a class that is opened twice',
    `class Grand; def go; end; end
class Base < Grand; def go; end; end
class Base; def stop; end; end
class Host < Base; def go; super; end; end`,
    'Base.go',
  ],
  [
    'takes the last method of a class that is opened twice',
    `class Base; def go; end; end
class Base; def go(x); end; end
class Host < Base; def go; super; end; end`,
    'Base.go#1',
  ],
  [
    'finds the parent class named by an earlier part of a class',
    `class Grand; def go; end; end
class Base < Grand; def stop; end; end
class Base; def run; end; end
class Host < Base; def go; super; end; end`,
    'Grand.go',
  ],
  ...[
    `class Host < Base; include Extra; def go; super; end; end
class Host; def stop; end; end`,
    `class Host < Base; include Extra; end
class Host; def go; super; end; end`,
    `class Host < Base; def go; super; end; end
class Host; include Extra; end`,
  ].map((host, part): (typeof ORDERS)[number] => [
    `knows the modules of every part of the calling class (${part + 1})`,
    `module Extra; def go; end; end
class Base; def go; end; end
${host}`,
    'Extra.go',
  ]),
  [
    'does not decide when a method that may not exist hides another one',
    `class Grand; def go; end; end
class Base < Grand; if ENV['A'] then def go; end end; end
class Host < Base; def go; super; end; end`,
    undefined,
  ],
  [
    'does not decide when a module method may not exist',
    `module Extra; if ENV['A'] then def go; end end; end
class Base; def go; end; end
class Host < Base; include Extra; def go; super; end; end`,
    undefined,
  ],
  [
    'takes a method that may not exist when there is no other one',
    `class Grand; def stop; end; end
class Base < Grand; if ENV['A'] then def go; end end; end
class Host < Base; def go; super; end; end`,
    'Base.go',
  ],
  ...['private def go(x); end', 'begin; def go(x); end; end'].map(
    (later): (typeof ORDERS)[number] => [
      `knows that \`${later}\` runs`,
      `class Base
def go; end
${later}
end
class Host < Base; def go; super; end; end`,
      'Base.go#1',
    ],
  ),
  [
    'does not decide for a module when a class puts another one behind it',
    `module First; def go; end; end
module Host; include First; def go; super; end; end
module Second; def go; end; end
class User; include First; include Second; include Host; end`,
    undefined,
  ],
  [
    'keeps the own modules of a module that a class prepends',
    `module First; def go; end; end
module Host; include First; def go; super; end; end
class User; include First; prepend Host; def go; end; end`,
    'First.go',
  ],
  [
    'does not decide for a module when a class extends another one behind it',
    `module First; def go; end; end
module Host; include First; def go; super; end; end
module Second; def go; end; end
class User; extend First; extend Second; extend Host; end`,
    undefined,
  ],
  [
    'decides for a module when each class gives the same answer',
    `module First; def go; end; end
module Host; include First; def go; super; end; end
module Other; def stop; end; end
class One; include First; include Other; include Host; end
class Two; include Host; def go; end; end`,
    'First.go',
  ],
  [
    'does not choose between methods in two branches',
    `class Base
if ENV['A'] then def go; end else def go; end end
end
class Host < Base; def go; super; end; end`,
    undefined,
  ],
  [
    'follows a heredoc whose class ends on the line of the opener',
    `class Base; def go; end; end
class Host < Base; def go; <<~TEXT; end; end
  #{super}
TEXT`,
    'Base.go',
  ],
  [
    'follows a heredoc to the method that opens it',
    `class Base; def go; end; end
class Host < Base
def go; <<~TEXT; end
  #{super}
TEXT
end`,
    'Base.go',
  ],
  [
    'follows a heredoc to a class-level method',
    `class Base; def self.go; end; end
class Host < Base
def self.go; <<~TEXT; end
  #{super}
TEXT
end`,
    'Base.go',
  ],
  [
    'does not take the class around the text of a heredoc',
    `class Base; def go; end; end
class Wrong; def go; end; end
class Outer < Wrong
class Host < Base; def go; <<~TEXT; end; end
  #{super}
TEXT
end`,
    'Base.go',
  ],
  [
    'does not take a method of one object for a class-level method',
    `class Base; def self.go; end; end
class Host < Base; def setup; def self.go; super; end; end; end`,
    undefined,
  ],
  [
    'does not take a method of one object in `class << self` for a class-level method',
    `class Base; def self.go; end; end
class Host < Base; def setup; class << self; def go; super; end; end; end; end`,
    undefined,
  ],
];

describe('Ruby super order', () => {
  const result = useFixture(
    'rb-super-order',
    Object.fromEntries(
      ORDERS.map(([, source], i) => [`case${i}.rb`, `module Case${i}\n${source}\nend\n`]),
    ),
    { skipGraphPhases: true },
  );

  it('names every method that a class can put after a module', () => {
    const index = ORDERS.findIndex(
      ([name]) => name === 'does not decide for a module when a class puts another one behind it',
    );
    const candidates = (result().resolutionOutcomes ?? []).flatMap((outcome) =>
      outcome.kind === 'suppressed' && outcome.filePath === `case${index}.rb`
        ? outcome.candidateIds
        : [],
    );
    const column = (text: string) =>
      ORDERS[index]![1].split('\n')[text === 'First' ? 0 : 2]!.indexOf('def');
    expect(candidates).toEqual([
      `def:case${index}.rb#2:${column('First')}:Method:go`,
      `def:case${index}.rb#4:${column('Second')}:Method:go`,
    ]);
  });

  ORDERS.forEach(([name, , target, label = 'Method'], i) => {
    const isHost = (id: string) => new RegExp(`:Case${i}\\.(Outer\\.)?Host\\.`).test(id);
    it(name, () => {
      let callers = 0;
      result().graph.forEachNode((node) => {
        if (node.label === 'Method' && isHost(node.id)) callers++;
      });
      expect(callers).toBeGreaterThan(0);
      const targets = getRelationships(result(), 'CALLS')
        .filter(({ rel }) => isHost(rel.sourceId))
        .map(({ rel }) => rel.targetId.replace(/:case\d+\.rb:/, ' '))
        // The parameters only matter where a case names them.
        .map((id) => (target?.includes('#') ? id : id.replace(/#\d+$/, '')));
      expect(targets).toEqual(target === undefined ? [] : [`${label} Case${i}.${target}`]);
    });
  });
});
