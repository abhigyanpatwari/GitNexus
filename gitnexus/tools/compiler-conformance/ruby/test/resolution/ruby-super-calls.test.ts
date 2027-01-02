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
  def in_rescue; super; rescue StandardError; nil; end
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
