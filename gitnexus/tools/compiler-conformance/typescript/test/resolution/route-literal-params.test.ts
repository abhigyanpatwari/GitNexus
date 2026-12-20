import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

// A request written with a literal id reaches the route that declares the id as a
// parameter (`/users/:id`, `/items/{item_id}`); a static route of the same shape
// wins, and a request whose `[param]` would stand for a static segment of the
// route takes no literal there.
describe('a literal request path reaches a parameterized route', () => {
  const result = useFixture('route-literal-params', {
    'server.ts': `
      import express from 'express';
      const app = express();
      function getMe() {}
      function getUser() {}
      function addUser() {}
      app.post('/users/new', addUser);
      app.get('/users/me', getMe);
      app.get('/users/:id', getUser);
      export { app };
    `,
    'main.py': `
from fastapi import FastAPI

app = FastAPI()


@app.get("/items/{item_id}")
def read_item(item_id: str):
    return {"id": item_id}
`,
    'client-read.ts': "export const read = () => fetch('/users/new');",
    'client-write.ts': "export const create = () => fetch('/users/new', { method: 'POST' });",
    'client-user.ts': `export const loadUser = () => fetch('/users/42');`,
    'client-me.ts': `export const loadMe = () => fetch('/users/me');`,
    'client-item.ts': `export const loadItem = () => fetch('/items/abc');`,
    'client-section.ts': 'export const loadSection = (section: string) => fetch(`/${section}/42`);',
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

  it('prefers a compatible parameter over a static route with a different verb', () => {
    expect(fetched('client-read.ts')).toEqual(['/users/:id']);
    expect(fetched('client-write.ts')).toEqual(['/users/new']);
  });

  it('prefers the static route of the same shape', () => {
    expect(fetched('client-me.ts')).toEqual(['/users/me']);
  });

  it('does not let a [param] stand for a static segment while a literal fills the id', () => {
    expect(fetched('client-section.ts')).toEqual([]);
  });
});
