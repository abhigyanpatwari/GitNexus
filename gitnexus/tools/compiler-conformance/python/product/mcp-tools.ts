import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  getNodesByLabel,
  getNodesByLabelFull,
  getRelationships,
  useDirectoryFixture,
} from '../support/fixtures.js';
describe('Python @mcp.tool() detection', () => {
  const result = useDirectoryFixture('lang-resolution/python-mcp-tools');

  it('creates Tool nodes for @mcp.tool() decorated functions', () => {
    const tools = getNodesByLabel(result(), 'Tool');
    assert.ok(tools.includes('get_weather'));
    assert.ok(tools.includes('search_docs'));
    assert.ok(tools.includes('explicit_tool'));
  });

  it('uses handler functions for HANDLES_TOOL edges', () => {
    const edges = getRelationships(result(), 'HANDLES_TOOL');
    assert.ok(edges.length >= 2);

    const weatherEdge = edges.find((e) => e.target === 'get_weather');
    assert.ok(weatherEdge);
    assert.equal(weatherEdge.source, 'get_weather');
    assert.equal(weatherEdge.sourceLabel, 'Function');

    const searchEdge = edges.find((e) => e.target === 'search_docs');
    assert.ok(searchEdge);
    assert.equal(searchEdge.source, 'search_docs');
    assert.equal(searchEdge.sourceLabel, 'Function');
  });

  it('detects exactly 3 tools from the fixture', () => {
    const tools = getNodesByLabel(result(), 'Tool');
    assert.equal(tools.length, 3);
  });

  it('uses Python handler docstrings as tool descriptions', () => {
    const tools = getNodesByLabelFull(result(), 'Tool');
    const descriptions = new Map(tools.map((tool) => [tool.name, tool.properties.description]));

    assert.equal(descriptions.get('get_weather'), 'Get weather for a city.');
    assert.equal(descriptions.get('search_docs'), 'Search documentation.');
    assert.equal(descriptions.get('explicit_tool'), 'Explicit description');
  });

  it('links each tool only to flows rooted at its handler', () => {
    const edges = getRelationships(result(), 'ENTRY_POINT_OF').filter(
      (e) => e.sourceLabel === 'Tool' && e.targetLabel === 'Process',
    );

    const flowsByTool = new Map<string, string[]>();
    for (const edge of edges) {
      let flows = flowsByTool.get(edge.source);
      if (flows === undefined) {
        flows = [];
        flowsByTool.set(edge.source, flows);
      }
      flows.push(edge.target);
    }

    const weatherFlows = flowsByTool.get('get_weather') ?? [];
    const searchFlows = flowsByTool.get('search_docs') ?? [];

    assert.equal(weatherFlows.length, 1);
    assert.ok(weatherFlows[0].includes('Get_weather'));
    assert.ok(weatherFlows[0].includes('_format_weather'));
    assert.equal(searchFlows.length, 1);
    assert.ok(searchFlows[0].includes('Search_docs'));
    assert.ok(searchFlows[0].includes('_rank_docs'));
    assert.notDeepEqual(weatherFlows, searchFlows);
  });
});
