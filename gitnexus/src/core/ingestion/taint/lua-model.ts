/**
 * Built-in Lua taint model (Lua stdlib + OpenResty `ngx` sources, sinks, and sanitizers).
 */

import type { SourceSinkSanitizerSpec } from './source-sink-config.js';

export const LUA_TAINT_MODEL: SourceSinkSanitizerSpec = {
  sources: [
    { type: 'call-result', kind: 'remote-input', receivers: ['io'], methods: ['read'] },
    { type: 'call-result', kind: 'remote-input', receivers: ['os'], methods: ['getenv'] },
    {
      type: 'call-result',
      kind: 'remote-input',
      receivers: ['ngx.req'],
      methods: ['get_uri_args', 'get_post_args', 'get_headers', 'get_body_data'],
    },
    { type: 'member-read', kind: 'remote-input', objects: ['ngx'], properties: ['var'] },
  ],
  sinks: [
    { name: 'execute', kind: 'command-injection', args: [0], receivers: ['os'] },
    { name: 'popen', kind: 'command-injection', args: [0], receivers: ['io'] },
    { name: 'open', kind: 'path-traversal', args: [0], receivers: ['io'] },
    { name: 'say', kind: 'xss', receivers: ['ngx'] },
    { name: 'print', kind: 'xss', receivers: ['ngx'] },
    { name: 'load', kind: 'code-injection', args: [0], global: true },
    { name: 'loadstring', kind: 'code-injection', args: [0], global: true },
    { name: 'dofile', kind: 'code-injection', args: [0], global: true },
    { name: 'loadfile', kind: 'code-injection', args: [0], global: true },
  ],
  sanitizers: [
    { name: 'quote_sql_str', neutralizes: ['sql-injection'], module: 'ngx' },
    { name: 'escape_uri', neutralizes: ['xss', 'path-traversal'], module: 'ngx' },
  ],
};
