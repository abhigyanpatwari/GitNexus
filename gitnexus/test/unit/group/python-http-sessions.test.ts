import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import Python from 'tree-sitter-python';
import { PYTHON_HTTP_PLUGIN } from '../../../src/core/group/extractors/http-patterns/python.js';

const parser = new Parser();
parser.setLanguage(Python);

const consumers = (code: string) =>
  PYTHON_HTTP_PLUGIN.scan(parser.parse(code))
    .filter((d) => d.role === 'consumer')
    .map((d) => [d.framework, d.method, d.path]);

describe('Python HTTP sessions and clients', () => {
  it.each([
    [
      'a requests session in a variable',
      'import requests\ndef f():\n    s = requests.Session()\n    s.put("/api/users")\n',
      ['python-requests', 'PUT', '/api/users'],
    ],
    [
      'the older requests.session()',
      'import requests\ndef f():\n    s = requests.session()\n    s.get("/api/users")\n',
      ['python-requests', 'GET', '/api/users'],
    ],
    [
      'a requests session in a with block',
      'import requests\ndef f():\n    with requests.Session() as s:\n        s.get("/api/users")\n',
      ['python-requests', 'GET', '/api/users'],
    ],
    [
      'an imported Session with another name',
      'from requests import Session as Http\ndef f():\n    s = Http()\n    s.request("DELETE", "/api/users")\n',
      ['python-requests', 'DELETE', '/api/users'],
    ],
    [
      'a requests session in an attribute',
      'import requests as rq\nclass C:\n    def __init__(self):\n        self.http = rq.Session()\n    def f(self):\n        self.http.post("/api/users")\n',
      ['python-requests', 'POST', '/api/users'],
    ],
    [
      'an aiohttp session',
      'import aiohttp\nasync def f():\n    async with aiohttp.ClientSession() as s:\n        async with s.get("/api/users") as r:\n            return await r.json()\n',
      ['python-aiohttp', 'GET', '/api/users'],
    ],
    [
      'an imported aiohttp ClientSession',
      'from aiohttp import ClientSession\nasync def f():\n    s = ClientSession()\n    await s.patch("/api/users")\n',
      ['python-aiohttp', 'PATCH', '/api/users'],
    ],
    [
      'a synchronous httpx client',
      'import httpx\ndef f():\n    with httpx.Client() as c:\n        c.get("/api/users")\n',
      ['python-httpx', 'GET', '/api/users'],
    ],
    [
      'an asynchronous httpx client',
      'import httpx\nasync def f():\n    async with httpx.AsyncClient() as c:\n        await c.get("/api/users")\n',
      ['python-httpx', 'GET', '/api/users'],
    ],
  ])('finds the request of %s', (_label, code, expected) => {
    expect(consumers(code)).toEqual([expected]);
  });

  it.each([
    [
      'the class of another library',
      'from sqlalchemy.orm import Session\ndef f():\n    s = Session()\n    s.get("/api/users")\n',
    ],
    [
      'a class of the wrong library',
      'import requests\ndef f():\n    s = requests.ClientSession()\n    s.get("/api/users")\n',
    ],
    [
      'a library with a similar name',
      'from my_pkg.requests import Session\ndef f():\n    s = Session()\n    s.get("/api/users")\n',
    ],
    [
      'a session of another function',
      'import requests\ndef f():\n    s = requests.Session()\ndef g(s):\n    s.get("/api/users")\n',
    ],
    [
      'a name that is assigned again',
      'from requests import Session\ndef f():\n    Session = make_fake()\n    s = Session()\n    s.get("/api/users")\n',
    ],
  ])('skips %s', (_label, code) => {
    expect(consumers(code)).toEqual([]);
  });

  it.each([
    ['requests', 'Session'],
    ['httpx', 'Client'],
    ['httpx', 'AsyncClient'],
    ['aiohttp', 'ClientSession'],
  ])('tracks HEAD and OPTIONS on %s.%s', (module, factory) => {
    expect(
      consumers(`import ${module}
s = ${module}.${factory}()
s.head('/health')
s.options('/items')
cache.head('/unrelated')
`),
    ).toEqual([
      [`python-${module}`, 'HEAD', '/health'],
      [`python-${module}`, 'OPTIONS', '/items'],
    ]);
  });

  it('respects lambda parameters while retaining defaults and captured clients', () => {
    expect(
      consumers(`import requests
s = requests.Session()
shadow = lambda s: s.get('/cache')
nested = lambda s=None: lambda: s.get('/nested')
default = lambda s=s.get('/default'): s
outer = lambda event: s.get('/captured')
`),
    ).toEqual([
      ['python-requests', 'GET', '/default'],
      ['python-requests', 'GET', '/captured'],
    ]);
  });

  it('resolves client imports in the scope of each constructor', () => {
    expect(
      consumers(`import httpx as web
async def load():
    async with web.AsyncClient() as c:
        await c.get("/visited")
def send():
    import requests as web
    s = web.Session()
    s.post("/sent")
def other():
    s = web.Session()
    s.get("/not-requests")
`),
    ).toEqual([
      ['python-httpx', 'GET', '/visited'],
      ['python-requests', 'POST', '/sent'],
    ]);
  });
  it('tracks client assignments up to the call site', () => {
    expect(
      consumers(`import requests
import httpx
def f():
    s = {}
    s.get("/before")
    s = requests.Session()
    s.get("/valid")
    s = {}
    s.get("/after")
    s = httpx.Client()
    s.get("/again")
`),
    ).toEqual([
      ['python-requests', 'GET', '/valid'],
      ['python-httpx', 'GET', '/again'],
    ]);
  });
  it('does not treat a request body as a positional URL', () => {
    expect(
      consumers(`import requests
s = requests.Session()
s.request("POST", target, None, "/body")
s.request("POST", "/orders", None, "/other")
requests.request("GET", path, "/params")
`),
    ).toEqual([['python-requests', 'POST', '/orders']]);
  });
  it('includes imports of requests factories in the consumer prefilter', () => {
    expect(PYTHON_HTTP_PLUGIN.hasConsumerSignals?.('from requests import Session as Http')).toBe(
      true,
    );
  });

  it.each([
    [
      'a class reference before a class binding',
      `import httpx
class Api:
    c = httpx.Client()
    httpx = None
    c.get('/items')
`,
    ],
    [
      'a client initialised in another method',
      `import httpx
class Gateway:
    async def __aenter__(self):
        self.client = httpx.AsyncClient()
        return self
    async def load(self):
        await self.client.get('/items')
`,
    ],
    [
      'a class-body client',
      `import httpx
class Api:
    c = httpx.Client()
    reply = c.get('/items')
    def f(self):
        c.get('/wrong')
`,
    ],
    [
      'a later module import',
      `def read():
    c = Client()
    c.get('/items')
from httpx import Client
`,
    ],
    [
      'a later constructor',
      `import httpx
class Api:
    def read(self):
        self.client.get('/items')
    def __init__(self):
        self.client = httpx.Client()
`,
    ],
    [
      'an instance client across distinct receiver names',
      `import httpx
class Api:
    def __init__(self):
        self.client = httpx.Client()
    def read(this: 'Api'):
        this.client.get('/items')
        shadow = lambda this: this.client.get('/cache')
        this = fake
        this.client.get('/rebound')
    @staticmethod
    def static(other):
        other.client.get('/other')
    @classmethod
    def shared(cls):
        cls.client.get('/class')
`,
    ],
    [
      'an instance receiver only until that receiver is rebound',
      `import httpx
class Api:
    def __init__(self):
        self.client = httpx.Client()
    def load(self):
        self.client.get('/items')
        self = fake
        self.client.get('/cache')
    def loops(self, others):
        for self in others:
            self.client.get('/other')
    def local(self):
        self.client = httpx.Client()
        self = fake
        self.client.get('/local')
    def group(self, others):
        return [self.client.get('/member') for self in others]
`,
    ],
    [
      'a local client on a different object without changing the instance',
      `import httpx
class Api:
    def __init__(self):
        self = fake
        self.client = httpx.Client()
        self.client.get('/items')
    def read(self):
        self.client.get('/missing')
`,
    ],
    [
      'a client captured by a nested function without local shadowing',
      `import httpx
module_client = httpx.Client()
def outer():
    s = httpx.Client()
    def middle():
        def inner():
            s.get('/items')
            module_client.get('/module')
        inner()
    def shadow(s):
        s.get('/shadowed')
    def unbound():
        s.get('/unbound')
        s = cache
    def annotation():
        s: Cache
        s.get('/annotated')
    middle()
`,
    ],
    [
      'the captured client at a direct call before or after rebinding',
      `import httpx
def outer():
    s = httpx.Client()
    def before():
        s.get('/items')
    def after():
        s.get('/rebound')
    before()
    s = cache
    after()
`,
    ],
    [
      'instance clients captured by closures, excluding shadow parameters',
      `import httpx
class Api:
    def __init__(self):
        self.client = httpx.Client()
    def load(self):
        def run():
            self.client.get('/items')
        def local(self):
            self.client.get('/other')
        def replaced():
            self = fake
            self.client.get('/rebound')
        run()
`,
    ],
  ])('tracks %s in the right scope', (_, code) => {
    expect(consumers(code)).toEqual([['python-httpx', 'GET', '/items']]);
  });

  it.each(["c = c.get('/items')", "c = consume(c.get('/items'))", "c, _ = c.get('/items'), 1"])(
    'uses the previous client while evaluating %s',
    (assignment) => {
      expect(consumers(`import httpx\nc = httpx.Client()\n${assignment}\nc.get('/bad')\n`)).toEqual(
        [['python-httpx', 'GET', '/items']],
      );
    },
  );

  it('distinguishes loop and comprehension bindings from their iterables', () => {
    expect(
      consumers(`import requests
s = requests.Session()
cache = [s.get('/cache') for s in rows]
s.get('/real')
for s in s.get('/rows'):
    s.get('/field')
`),
    ).toEqual([
      ['python-requests', 'GET', '/real'],
      ['python-requests', 'GET', '/rows'],
    ]);
  });

  it('keeps an initialized client across annotations but clears it on assignment', () => {
    expect(
      consumers(`import httpx
c = httpx.AsyncClient()
c: httpx.AsyncClient
c.get('/module')
c: object = None
c.get('/cleared')
class Api:
    def __init__(self):
        self.client = httpx.Client()
        self.client: httpx.Client
    def read(self):
        self.client: httpx.Client
        self.client.get('/attribute')
def local():
    httpx: object
    c = httpx.Client()
    c.get('/unbound')
`),
    ).toEqual([
      ['python-httpx', 'GET', '/module'],
      ['python-httpx', 'GET', '/attribute'],
    ]);
  });

  it.each(['self.client = None', 'self.client: httpx.AsyncClient'])(
    'uses a unique async setup after a constructor placeholder %s',
    (placeholder) => {
      expect(
        consumers(`import httpx
class Api:
    def __init__(self):
        ${placeholder}
    async def __aenter__(self):
        self.client = httpx.AsyncClient()
        return self
    async def read(self):
        await self.client.get('/items')
`),
      ).toEqual([['python-httpx', 'GET', '/items']]);
    },
  );

  it('keeps a context-managed client until its exit method clears it', () => {
    expect(
      consumers(`import httpx
class Api:
    async def __aenter__(self):
        self.client = httpx.AsyncClient()
        return self
    async def read(self):
        await self.client.get('/active')
    async def __aexit__(self, *args):
        await self.client.post('/closing')
        self.client = None
        await self.client.get('/closed')
class Conflicting:
    def open(self):
        self.client = httpx.Client()
    def reset(self):
        self.client = None
    def read(self):
        self.client.get('/ambiguous')
`),
    ).toEqual([
      ['python-httpx', 'GET', '/active'],
      ['python-httpx', 'POST', '/closing'],
    ]);
  });

  it('does not infer a client from a later local or conflicting setup methods', () => {
    expect(
      consumers(`import httpx
def unbound():
    c = httpx.Client()
    httpx = None
    c.get('/local')
class Api:
    def setup(self):
        self.client = httpx.Client()
    def reset(self):
        self.client = {}
    def read(self):
        self.client.get('/ambiguous')
`),
    ).toEqual([]);
  });

  it.each(['def Session(): return {}', 'class Session: pass'])(
    'honours a local definition shadowing a client factory in %s',
    (definition) => {
      expect(
        consumers(`from requests import Session
def load():
    ${definition}
    s = Session()
    s.get('/cache')
`),
      ).toEqual([]);
    },
  );

  it('prefers same-method assignments over a constructor and skips class shadow aliases', () => {
    expect(
      consumers(`from requests import Session
class Api:
    Session = fake
    def read(self):
        self.client.get('/api')
        self.client = {}
        self.client.get('/local')
    def __init__(self):
        self.client=Session()
`),
    ).toEqual([['python-requests', 'GET', '/api']]);
  });
});
