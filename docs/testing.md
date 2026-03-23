# Testing

MisExtender includes both fast unit tests and a real Lua subprocess E2E test.

## Run all tests

```bash
deno task test
```

This runs `deno test -A`, including:

- `main_test.ts` (protocol/runtime/unit tests)
- `e2e_test.ts` (integration runner)

## Real Lua E2E flow

`e2e_test.ts` does the following:

1. Starts the real server process via `deno run -A main.ts`.
2. Launches `lua e2e_test.lua ...` as a subprocess.
3. `e2e_test.lua`:
   - loads `lua_client/MisExtender.lua` via `require("MisExtender")`
   - instantiates `_G.MisExtender`
   - sends requests (`ping`, `missing`)
   - validates correlated `response`, `error`, and server-push `event`
   - prints send/receive markers and exits deterministically
4. Runner asserts Lua output markers and exit code.

## Requirements

- `lua` executable must be available on PATH for E2E.
- On machines without Lua runtime, the E2E test is skipped automatically.
