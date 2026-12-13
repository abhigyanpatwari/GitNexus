import { describe, it, expect } from 'vitest';
import { getNodesByLabel, getRelationships, useFixture } from './helpers.js';

// A request written with a literal id reaches the route that declares the id as a
// parameter (`/users/:id`, `/items/{item_id}`); a static route of the same shape
// wins, and a route that opens with a parameter (a router mounted at a prefix the
// index does not know) takes no literal.
describe('a literal request path reaches a parameterized route', () => {
  const result = useFixture('route-literal-params', {
    'server.ts': `
      import express from 'express';
      const app = express();
      const sessions = express.Router();
      function getMe() {}
      function getUser() {}
      function listSessions() {}
      app.get('/users/me', getMe);
      app.get('/users/:id', getUser);
      sessions.get('/:projectId/sessions', listSessions);
      export { app, sessions };
    `,
    'main.py': `
from fastapi import FastAPI

app = FastAPI()


@app.get("/items/{item_id}")
def read_item(item_id: str):
    return {"id": item_id}
`,
    'client-user.ts': `export const loadUser = () => fetch('/users/42');`,
    'client-me.ts': `export const loadMe = () => fetch('/users/me');`,
    'client-item.ts': `export const loadItem = () => fetch('/items/abc');`,
    'client-sessions.ts': `export const loadSessions = () => fetch('/42/sessions');`,
  });

  const fetched = (file: string) =>
    getRelationships(result(), 'FETCHES')
      .filter((edge) => edge.sourceFilePath === file)
      .map((edge) => edge.target)
      .sort();

  it('links a literal id to the route parameter that serves it', () => {
    expect(fetched('client-user.ts')).toEqual(['/users/:id']);
    expect(fetched('client-item.ts')).toEqual(['/items/{item_id}']);
  });

  it('prefers the static route of the same shape', () => {
    expect(fetched('client-me.ts')).toEqual(['/users/me']);
  });

  it('gives a route opening with a parameter no literal', () => {
    expect(getNodesByLabel(result(), 'Route')).toContain('/:projectId/sessions');
    expect(fetched('client-sessions.ts')).toEqual([]);
  });
});
