# Protocol Reference (NDJSON)

MisExtender uses newline-delimited JSON envelopes over named pipes.
Each line is one JSON object:

```json
{ "kind": "ping", "data": { "id": "req-1", "from": "lua" }, "meta": {} }
```

## Envelope Shape

- `kind` (string): semantic message name (`ping`, `server_notice`, etc.)
- `data` (object): message payload; app correlation id is `data.id`
- `meta` (object, optional): transport/internal metadata

Only one app id is used: `data.id`.

## Pipe Direction

- Request pipe (`Lua -> Deno`): command requests
- Response pipe (`Deno -> Lua`): responses and server push events

There is no request/response/event wire `type` field.

## Internal Poll

Lua drains queued outbound messages with an internal poll message:

```json
{
  "kind": "__poll",
  "data": { "id": "poll-1", "max": 8 },
  "meta": { "internal": true }
}
```

Poll reply:

```json
{
  "kind": "__poll",
  "data": {
    "id": "poll-1",
    "messages": [
      { "kind": "server_notice", "data": { "id": "req-1", "from": "deno" } },
      { "kind": "ping", "data": { "id": "req-1", "payload": { "message": "pong" } } }
    ]
  },
  "meta": { "internal": true }
}
```

Internal kinds (`meta.internal=true`) are transport-only and are not for mod logic.

## Multipart Transport

When an encoded NDJSON frame exceeds the configured max frame size, the sender
splits it into multipart frames. Chunk metadata is stored in `meta`:

- `meta.multipart = true`
- `meta.part` (0-based index)
- `meta.total` (part count)
- `meta.chunk` (string data segment)

Lua reassembles multipart messages internally before dispatching to mod-facing handlers.

## Canonical Error Codes

- `BAD_ENVELOPE`
- `UNKNOWN_COMMAND`
- `COMMAND_ERROR`
- `INTERNAL_ERROR`
- `TIMEOUT_CLIENT_SIDE`
