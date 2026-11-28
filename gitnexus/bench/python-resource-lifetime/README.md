# Python resource lifetimes

The fixture in `test/fixtures/fastapi-resource-lifetime` has a route that registers a listener on a session supplied by a yielding FastAPI dependency. Follow the handler’s existing `CALLS` edge to the provider, then inspect the provider’s lifetime facts.

```cypher
MATCH (f:Function)-[o:CodeRelation]->(r:CodeElement)-[c:CodeRelation]->(s:CodeElement)
WHERE o.type IN ['OWNS_RESOURCE', 'MANAGES_CONTEXT'] AND c.type = 'CLEANUP_AT'
RETURN f.name, o.type, r.name, r.startLine, s.name, s.startLine, s.endLine
```

For explicit cleanup, follow the ownership edge's `reason` to see the evidence. The Python provider resolves the acquisition and the exact `close()` or `aclose()` call on the yielded binding. It currently recognizes a concrete class constructed directly or returned by a single-return factory. The selected method must set its receiver’s `closed` or `_closed` flag to `True` unconditionally. A coroutine method additionally requires an `await`. The edge uses the receiver-call confidence of 0.85. Code outside the index can replace the method or keep a separate handle alive.

An indexed write to the method on the class, an ancestor, or the instance returned by the yielding function makes ownership unknown. This includes writes through imported names and `setattr`. A write whose receiver cannot be resolved also makes ownership unknown for matching methods.

When the implementation, construction or dispatch remains uncertain, the function retains a `CONTAINS` edge to the attempted cleanup call. Query its source line to inspect it. For a single `with` or `async with` item, `MANAGES_CONTEXT` identifies the manager expression and the cleanup site spans the suite whose exit invokes the context protocol. The value a manager yields can be borrowed.

From `gitnexus/`, run `npm run build` and `node bench/python-resource-lifetime/measure.mjs`. The benchmark times extraction on already-parsed functions at three corpus sizes, checks the expected number of syntactic candidates, and reports median milliseconds after warmup.
