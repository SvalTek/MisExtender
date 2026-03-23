# Deno Server Usage

## Runtime behavior

- Opens two named pipes:
  - request in: `\\\\.\\pipe\\MisExtenderServerPipe`
  - response out: `\\\\.\\pipe\\MisExtenderClientPipe`
- Reads NDJSON envelopes in `{ kind, data, meta }` format.
- Routes requests by `kind` to registered commands.
- Queues outbound app envelopes and serves them through internal poll (`__poll`).

## Internal transport

- `__poll` is reserved and internal.
- Poll request/response use `meta.internal=true`.
- Outbound queue drain is bounded by poll `data.max`.

## Multipart

- If encoded envelope exceeds `maxFrameBytes`, server chunks payload into multipart frames.
- Chunk metadata lives in `meta` (`multipart`, `part`, `total`, `chunk`).
- Lua client reassembles before mod-facing dispatch.

## Command modules

Each command class:

- required:
  - `name: string` (semantic `kind`)
  - `execute(ctx)`
- optional lifecycle hooks:
  - `init`, `beforeExecute`, `onSuccess`, `onError`, `afterExecute`, `dispose`

`ctx` includes:

- `requestId` (`data.id`)
- `kind`
- `data`
- `emit(kind, data, requestId?)`

## Build & run

```bash
deno task dev
deno task test
deno task build
```
