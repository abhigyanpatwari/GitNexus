/**
 * A bare name that is a statement calls a method, in whichever body it stands,
 * unless a parameter or an earlier local has that name.
 */
import {
  describe,
  expect,
  getNodesByLabelFull,
  getRelationships,
  it,
  useFixture,
} from '../../../support/fixtures.js';

/** Test name, the parameters of the method, and its body. */
const CALLS: [string, string, string][] = [
  ['brace_block', 'list', 'list.each { helper }'],
  ['brace_block_with_parameter', 'list', 'list.each { |x| helper }'],
  ['last_in_brace_block', 'list', 'list.each { |x| puts x; helper }'],
  ['nested_brace_blocks', 'list', 'list.each { |x| x.each { helper } }'],
  ['stabby_lambda', '', '-> { helper }'],
  ['lambda_block', '', 'lambda { helper }'],
  ['block_of_super', '', 'super() { helper }'],
  ['if_branch', 'x', 'if x\n helper\n end'],
  ['else_branch', 'x', 'if x\n 1\n else\n helper\n end'],
  ['elsif_branch', 'x', 'if x\n 1\n elsif 2\n helper\n end'],
  ['unless_branch', 'x', 'unless x\n helper\n end'],
  ['when_branch', 'x', 'case x\n when 1\n helper\n end'],
  ['in_branch', 'x', 'case x\n in 1\n helper\n end'],
  ['while_body', 'x', 'while x\n helper\n end'],
  ['until_body', 'x', 'until x\n helper\n end'],
  ['for_body', 'x', 'for y in x\n helper\n end'],
  ['begin_body', '', 'begin\n helper\n end'],
  ['rescue_body', '', 'begin\n 1\n rescue\n helper\n end'],
  ['ensure_body', '', 'begin\n 1\n ensure\n helper\n end'],
  ['parentheses', '', '(helper)'],
  ['if_modifier', 'x', 'helper if x'],
  ['unless_modifier', 'x', 'helper unless x'],
  ['while_modifier', 'x', 'helper while x'],
  ['until_modifier', 'x', 'helper until x'],
  ['rescue_modifier', '', 'helper rescue nil'],
  ['before_the_local', 'x', 'if x\n helper\n end\n helper = 1'],
  ['after_a_block_parameter', 'list', 'list.each { |helper| 1 }\n list.each { helper }'],
];

const READS: [string, string, string][] = [
  ['parameter_in_brace_block', 'list, helper', 'list.each { helper }'],
  ['parameter_in_if', 'helper', 'if 1\n helper\n else\n helper\n end'],
  ['parameter_in_modifier', 'helper', 'helper if 1'],
  ['parameter_in_parentheses', 'helper', '(helper)'],
  ['local_in_brace_block', 'list', 'helper = 1\n list.each { helper }'],
  ['local_in_if', 'x', 'helper = 1\n if x\n helper\n end'],
  ['local_of_the_block', 'list', 'list.each { |x| helper = x; helper }'],
  ['block_parameter', 'list', 'list.each { |helper| helper }'],
  ['block_parameter_in_if', 'list', 'list.each { |helper| if 1 then helper end }'],
  ['lambda_parameter', '', '->(helper) { helper }'],
  ['for_variable', 'list', 'for helper in list\n helper\n end'],
  ['rescue_variable', '', 'begin\n 1\n rescue => helper\n helper\n end'],
  ['pattern_variable', 'x', 'case x\n in helper\n helper\n end'],
];

/** `it` and `_1` in a block without parameters are the block's own values. */
const IMPLICIT: [string, string, string[]][] = [
  ['it_in_brace_block', 'list.each { it }', []],
  ['it_in_do_block', 'list.each do\n it\n end', []],
  ['it_in_lambda', '-> { it }', []],
  ['it_in_if', 'list.each { if 1 then it end }', []],
  ['numbered', 'list.each { _1 }', []],
  ['numbered_in_class_header', 'list.each { class << (begin; _1; end); end }', []],
  ['numbered_in_heredoc', 'list.each do; puts <<~A; end\n#{begin; _1; end}\nA', []],
  ['it_in_nested_method', 'list.each { def inner; it; end }', []],
  ['it_with_parentheses', 'list.each { it() }', ['it']],
  ['it_after_a_block', 'list.each { 1 }; it', ['it']],
  ['it_beside_a_parameter', 'list.each { |x| it }', ['it']],
  ['it_beside_a_lambda_parameter', '->(x) { it }', ['it']],
  ['it_outside_a_block', 'it', ['it']],
];

const method = (name: string, parameters: string, body: string): string =>
  `  def ${name}(${parameters})\n    ${body}\n  end\n`;

const SOURCE = `class Host
  def helper; end
  def it; end
  def _1; end
  def self.build; end
${[...CALLS, ...READS].map((test) => method(...test)).join('')}
${IMPLICIT.map(([name, body]) => method(name, 'list', body)).join('')}
  def endless = helper
  def endless_parameter(helper) = helper
  def self.endless_class_method = build
end

class Other
  def helper; end
end
`;

describe('Ruby bare calls in every statement body', () => {
  const result = useFixture('rb-bare-calls', { 'host.rb': SOURCE }, { skipGraphPhases: true });

  const calls = (caller: string) => {
    // Without this, a method that is missing from the graph would look like one without calls.
    const methods = getNodesByLabelFull(result(), 'Method').map((node) => node.properties.name);
    expect(methods).toContain(caller);
    return getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId.startsWith(`Method:host.rb:Host.${caller}#`))
      .map(({ rel }) => rel.targetId.slice('Method:host.rb:'.length).replace(/#\d+$/, ''));
  };

  it.each(CALLS)('%s calls the method', (caller) => {
    expect(calls(caller)).toEqual(['Host.helper']);
  });

  it.each(READS)('%s reads the variable', (caller) => {
    expect(calls(caller)).toEqual([]);
  });

  it.each(IMPLICIT)('%s: %s', (caller, _body, expected) => {
    expect(calls(caller)).toEqual(expected.map((name) => `Host.${name}`));
  });

  it('calls the method from a def inside the block, which has no block value', () => {
    const targets = getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId.includes('.it_in_nested_method.inner@'))
      .map(({ rel }) => rel.targetId);
    expect(targets).toEqual(['Method:host.rb:Host.it#0']);
  });

  it('covers endless methods', () => {
    expect(calls('endless')).toEqual(['Host.helper']);
    expect(calls('endless_parameter')).toEqual([]);
    expect(calls('endless_class_method')).toEqual(['Host.build']);
  });
});

describe('Ruby bare calls and the number of arguments', () => {
  const result = useFixture(
    'rb-bare-call-arity',
    {
      'twice.rb': `class Twice
  def go(a); end
  def go; end
  def plain; go; end
  def parens; go(); end
  def in_block(list); list.each { go }; end
  def in_if(x); if x then go end; end
  def one; go(1); end
end
`,
    },
    { skipGraphPhases: true },
  );

  it.each([
    ['plain', 0],
    ['parens', 0],
    ['in_block', 0],
    ['in_if', 0],
    ['one', 1],
  ])('%s takes the definition with %i parameters', (caller, count) => {
    const targets = getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId.startsWith(`Method:twice.rb:Twice.${caller}#`))
      .map(({ rel }) => rel.targetId);
    expect(targets).toEqual([`Method:twice.rb:Twice.go#${count}`]);
  });
});
