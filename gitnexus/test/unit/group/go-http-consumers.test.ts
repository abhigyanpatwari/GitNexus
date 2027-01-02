/**
 * Group HTTP-contract layer: net/http consumers that build a request with
 * `http.NewRequest` or `http.NewRequestWithContext`.
 */
import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import Go from 'tree-sitter-go';
import { GO_HTTP_PLUGIN } from '../../../src/core/group/extractors/http-patterns/go.js';

const parser = new Parser();

function consumers(call: string, httpImport = '"net/http"', setup = '') {
  parser.setLanguage(Go);
  const src = `package main

import (
\t"context"
\t${httpImport}
)

func send(ctx context.Context, cfg *Config, verb string, url string, body io.Reader) {
\t${setup}req, err := ${call}
}
`;
  return GO_HTTP_PLUGIN.scan(parser.parse(src), undefined, 'client.go')
    .filter((d) => d.role === 'consumer')
    .map(({ method, path, line }) => ({ method, path, line }));
}

describe('Go net/http request consumers', () => {
  it.each([
    ['http.NewRequestWithContext(ctx, "", "/api/users", nil)', 'GET'],
    ['http.NewRequest("PUT", "/api/users", body)', 'PUT'],
    ['http.NewRequest("put", "/api/users", body)', 'PUT'],
    ['http.NewRequest(http.MethodPatch, "/api/users", body)', 'PATCH'],
    ['http.NewRequest(http.MethodHead, "/api/users", nil)', 'HEAD'],
    ['http.Head("/api/users")', 'HEAD'],
    ['http.NewRequest(/* verb */ "PUT", "/api/users", body)', 'PUT'],
    ['http.NewRequest("PUT", `/api/users`, body)', 'PUT'],
    ['http.NewRequestWithContext(ctx, "DELETE", "/api/users", nil)', 'DELETE'],
    ['http.NewRequestWithContext(ctx, http.MethodGet, "/api/users", nil)', 'GET'],
    [
      'http.NewRequestWithContext(context.Background(), http.MethodPost, "/api/users", body)',
      'POST',
    ],
  ])('reads %s', (call, method) => {
    expect(consumers(call)).toEqual([{ method, path: '/api/users', line: 9 }]);
  });

  it('uses the imported package for both the factory and the method', () => {
    const call = 'h.NewRequestWithContext(ctx, h.MethodGet, "/api/users", nil)';
    expect(consumers(call, 'h "net/http"')).toEqual([
      { method: 'GET', path: '/api/users', line: 9 },
    ]);
    expect(consumers(call, 'h "net/http"', 'h := cfg; ')).toEqual([]);
    expect(
      consumers(
        'http.NewRequestWithContext(ctx, "POST", "/api/users", nil)',
        'http "net/http/httptest"',
      ),
    ).toEqual([]);
  });

  it('reports the line of the URL when the arguments are on their own lines', () => {
    const call =
      'http.NewRequestWithContext(\n\t\tctx,\n\t\thttp.MethodPost,\n\t\t"/api/users",\n\t\tbody,\n\t)';
    expect(consumers(call)).toEqual([{ method: 'POST', path: '/api/users', line: 12 }]);
  });

  it.each([
    ['a method in a variable', 'http.NewRequestWithContext(ctx, verb, "/api/users", nil)'],
    ['a field that is not a method constant', 'http.NewRequest(cfg.MethodName, "/api/users", nil)'],
    ['a method constant of another value', 'http.NewRequest(cfg.MethodPost, "/api/users", nil)'],
    ['a URL in a variable', 'http.NewRequestWithContext(ctx, "POST", url, nil)'],
    ['a URL that is built from parts', 'http.NewRequest("POST", url+"/api/users", nil)'],
    ['a test request', 'httptest.NewRequest("POST", "/api/users", nil)'],
  ])('skips %s', (_label, call) => {
    expect(consumers(call)).toEqual([]);
  });
});
