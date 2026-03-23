# Lua Client Usage (`_G.MisExtender`)

```lua
local MisExtenderLib = require("MisExtender")
_G.MisExtender = MisExtenderLib.IpcClient()
```

## Contract

- Wire envelope is `{ kind, data, meta }`.
- App correlation id is `data.id`.
- Mod-facing API is `On(kind, handler)`.
- Mod handler receives tuple-style payload: `{ id, data }`.

Example:

```lua
_G.MisExtender:On("discord_help", function(payload)
    local id, data = unpack(payload)
    -- id is app correlation id, data is reconstructed payload
end)
```

## Main loop

```lua
function OnUpdate()
    _G.MisExtender:Update(os.clock(), {
        maxInboundMessages = 8,
        maxOutboundMessages = 8,
        pollInboundWhenIdle = true
    })
end
```

The client is single-threaded. `Update` is the pump.

## Sending requests

```lua
local id = _G.MisExtender:SendRequest("ping", { from = "modA" }, {
    timeoutSeconds = 15
})
```

`SendRequest` ensures `data.id` is present automatically.

## Global hooks (infrastructure)

- `OnConnect(handler)`
- `OnDisconnect(handler)`
- `OnError(handler)`
- `OnMessageSent(handler)` (raw envelope)
- `OnMessageReceived(handler)` (raw envelope)

These hooks are for lifecycle/transport logic. Mod reactions should use `On(kind, ...)`.

## Poll + multipart internals

- Polling uses internal kind `__poll` with `meta.internal=true`.
- Multipart chunking/reassembly is automatic in `IpcClient`.
- Mod handlers only see fully reassembled payloads.

## Constructor options

- `defaultTimeoutSeconds` (default `30`)
- `serverPipeName` (default `\\\\.\\pipe\\MisExtenderServerPipe`)
- `clientPipeName` (default `\\\\.\\pipe\\MisExtenderClientPipe`)
- `maxFrameBytes` (default `4096`)
- `jsonCodec` with `encode(value)` and `decode(line)`
