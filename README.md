## MisExtender

MisExtender is a Deno companion process for Miscreated Lua mods using dual
named pipes and NDJSON envelopes.

Detailed usage docs:

- Deno server/runtime: `docs/deno-server.md`
- Lua client usage (`_G.MisExtender`): `docs/lua-client.md`
- Wire protocol reference: `docs/protocol.md`
- Testing (unit + real Lua E2E): `docs/testing.md`

Quick commands:

- Run server in dev: `deno task dev`
- Run tests: `deno task test`

When the server starts, it now prints startup/listening/connection/shutdown logs
to make runtime state visible in the console window.
