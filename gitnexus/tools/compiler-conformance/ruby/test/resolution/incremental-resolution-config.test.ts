import { it } from '../../../support/fixtures.js';
import {
  checkConfigChanges,
  withIgnoredConfig,
  type ConfigCase,
} from '../../../support/incremental.js';

const gem = (directory: string, version: number) => ({
  [directory + '/client.gemspec']: `Gem::Specification.new do |s|
  s.name = "client"
  s.version = "1.0.${version}"
  s.summary = "Demo"
  s.authors = ["Demo"]
  s.require_paths = ["lib"]
  s.files = ["lib/client.rb"]
end
`,
  [directory + '/lib/client.rb']: `class Client
  def self.work
    ${version}
  end
end
`,
});

function gemfileCase(caller: string): ConfigCase {
  return {
    name: 'Gemfile path dependency from ' + caller,
    files: {
      Gemfile: "gem 'client', path: 'libA'\n",
      ...gem('libA', 1),
      ...gem('libB', 2),
      [caller]: "require 'client'\ndef main\n  Client.work\nend\n",
    },
    edit: { Gemfile: "gem 'client', path: 'libB'\n" },
    importsFrom: caller,
    caller: 'Method:' + caller + ':main#0',
    before: ['Method:libA/lib/client.rb:Client.work#0'],
    after: ['Method:libB/lib/client.rb:Client.work#0'],
  };
}

const cases = [gemfileCase('main.rb'), ...withIgnoredConfig(gemfileCase('Rakefile'))];

it.each(cases)('$name matches a cold rebuild', checkConfigChanges, 180_000);
