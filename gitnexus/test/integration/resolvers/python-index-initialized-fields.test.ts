import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
import { pythonProvider } from '../../../src/core/ingestion/languages/python.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import {
  decodeReceiverChain,
  hasRejectedIndexOperand,
} from '../../../src/core/ingestion/utils/receiver-chain-codec.js';

const source = `class User:
 def save(self): return 'User.save'
class Other:
 def save(self): return 'Other.save'
class Custom(list):
 def __getitem__(self,k): return User()
class Holder:
 values:list[User]
 def __init__(self): self.values=[User()]
 def get(self)->list[User]: return self.values
class MapHolder:
 def __init__(self): self.values={0:User()}
 def get(self): return self.values
class Alternate:
 def __init__(self): self.values=Custom()
 def get(self): return self.values
def wrong_field():
 h=Holder()
 return h.values['x'].save()
def wrong_result():
 h=Holder()
 return h.get()[lambda:0].save()
def wrong_map():
 h=MapHolder()
 return h.get()[[]].save()
def good_result():
 h=Holder()
 return h.get()[0].save()
def good_custom():
 h=Alternate()
 return h.values['x'].save()
def good_shadow(Holder=Alternate):
 h=Holder()
 return h.get()['x'].save()
`;
const fixture = useFixture(
  'python-index-initialized-fields',
  { 'views.py': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('refuses keys on the concrete display initialized by the local constructor', () => {
  const g = fixture();
  const saves = getRelationships(g, 'CALLS').filter((e) => e.target === 'save');
  for (const name of ['wrong_field', 'wrong_result', 'wrong_map']) {
    expect(
      saves.some((e) => e.source === name),
      name,
    ).toBe(false);
    const line = source.split('\n').findIndex((s) => s.includes('def ' + name)) + 3;
    expect(
      g.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'save' && o.range.startLine === line,
      ),
      name,
    ).toBe(true);
  }
  expect(saves.some((e) => e.source === 'good_result')).toBe(true);
  const sites = extractParsedFile(pythonProvider, source, 'views.py')?.referenceSites;
  for (const name of ['good_custom', 'good_shadow']) {
    const line = source.split('\n').findIndex((s) => s.includes('def ' + name)) + 3;
    const site = sites?.find((s) => s.name === 'save' && s.atRange.startLine === line);
    const chain = decodeReceiverChain(site?.receiverChain);
    expect(chain, name).toBeDefined();
    expect(chain && hasRejectedIndexOperand(chain), name).toBe(false);
  }
});
