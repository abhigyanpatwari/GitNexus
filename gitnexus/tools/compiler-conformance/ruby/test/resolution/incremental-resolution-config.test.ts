import { it } from '../../../support/fixtures.js';
import { checkConfigChanges, type ConfigCase } from '../../../support/incremental.js';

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

const cases: ConfigCase[] = [
  {
    name: 'Gemfile path dependency',
    files: {
      Gemfile: "gem 'client', path: 'libA'\n",
      ...gem('libA', 1),
      ...gem('libB', 2),
      'main.rb': "require 'client'\ndef main\n  Client.work\nend\n",
    },
    edit: { Gemfile: "gem 'client', path: 'libB'\n" },
    importsFrom: 'main.rb',
    caller: 'Method:main.rb:main#0',
    before: ['Method:libA/lib/client.rb:Client.work#0'],
    after: ['Method:libB/lib/client.rb:Client.work#0'],
  },
];

it.each(cases)('$name matches a cold rebuild', checkConfigChanges, 180_000);
