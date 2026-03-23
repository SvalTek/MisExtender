--[[
 MisExtender Lua client (single-threaded pump model).
 Contract:
   - wire envelope: { kind, data, meta }
   - app correlation id: data.id
   - mod-facing callbacks: On(kind, function({id, data}) ... end)
]]

local Class = require("BaseClass")

local IPC_SERVER_PIPE_NAME = "\\\\.\\pipe\\MisExtenderServerPipe"
local IPC_CLIENT_PIPE_NAME = "\\\\.\\pipe\\MisExtenderClientPipe"
local INTERNAL_POLL_KIND = "__poll"
local DEFAULT_POLL_MAX_MESSAGES = 8
local DEFAULT_MAX_FRAME_BYTES = 4096

local function now_seconds()
    return os.clock()
end

local function shallow_copy(tbl)
    local out = {}
    for k, v in pairs(tbl) do
        out[k] = v
    end
    return out
end

local function default_json_codec()
    if json and json.encode and json.decode then
        return { encode = json.encode, decode = json.decode }
    end
    if JSON and JSON.encode and JSON.decode then
        return { encode = JSON.encode, decode = JSON.decode }
    end
    return nil
end

local EventHandler = Class "EventHandler" {
    callback = nil,
    once = false,
    paused = false,
}

function EventHandler:new(callback, once)
    self.callback = callback
    self.once = once or false
    self.paused = false
end

function EventHandler:Call(data, ...)
    if self.paused then
        return
    end
    self.callback(data, ...)
end

local EventManager = Class "EventManager" {
    events = nil
}

function EventManager:new()
    self.events = {}
end

function EventManager:_ensure_group(eventName)
    local group = self.events[eventName]
    if not group then
        group = { handlers = {}, paused = false }
        self.events[eventName] = group
    end
    return group
end

function EventManager:Register(eventName, callback, once)
    local group = self:_ensure_group(eventName)
    table.insert(group.handlers, EventHandler(callback, once))
end

function EventManager:Unregister(eventName, callback)
    local group = self.events[eventName]
    if not group then
        return
    end
    for i = #group.handlers, 1, -1 do
        if group.handlers[i].callback == callback then
            table.remove(group.handlers, i)
            return
        end
    end
end

function EventManager:Emit(eventName, data, ...)
    local group = self.events[eventName]
    if not group or group.paused then
        return
    end
    for i = #group.handlers, 1, -1 do
        local handler = group.handlers[i]
        handler:Call(data, ...)
        if handler.once then
            table.remove(group.handlers, i)
        end
    end
end

local IpcClient = Class "IpcClient" {
    serverPipe = nil,
    clientPipe = nil,
    serverPipeName = nil,
    clientPipeName = nil,
    events = nil,
    connected = false,
    outboundQueue = nil,
    pendingRequests = nil,
    requestCounter = 0,
    defaultTimeoutSeconds = 30,
    jsonCodec = nil,
    maxFrameBytes = DEFAULT_MAX_FRAME_BYTES,
    multipartInbound = nil,
}

function IpcClient:new(options)
    options = options or {}
    self.events = EventManager()
    self.connected = false
    self.outboundQueue = {}
    self.pendingRequests = {}
    self.multipartInbound = {}
    self.requestCounter = 0
    self.defaultTimeoutSeconds = options.defaultTimeoutSeconds or 30
    self.jsonCodec = options.jsonCodec or default_json_codec()
    self.serverPipeName = options.serverPipeName or IPC_SERVER_PIPE_NAME
    self.clientPipeName = options.clientPipeName or IPC_CLIENT_PIPE_NAME
    self.maxFrameBytes = options.maxFrameBytes or DEFAULT_MAX_FRAME_BYTES
end

function IpcClient:_emit(eventName, data, ...)
    self.events:Emit(eventName, data, ...)
end

function IpcClient:_build_request_id(nowValue)
    self.requestCounter = self.requestCounter + 1
    local millis = math.floor((nowValue or now_seconds()) * 1000)
    return string.format("req-%d-%d", millis, self.requestCounter)
end

function IpcClient:Connect()
    if self.connected then
        return true
    end
    if not self.jsonCodec then
        self:_emit("connection_failed", {
            code = "BAD_ENVELOPE",
            message = "No JSON codec found (expected json or JSON global).",
        })
        return false
    end

    self.serverPipe = io.open(self.serverPipeName, "w")
    if not self.serverPipe then
        self:_emit("connection_failed", {
            code = "INTERNAL_ERROR",
            message = "Failed to open server request pipe.",
        })
        return false
    end

    self.clientPipe = io.open(self.clientPipeName, "r")
    if not self.clientPipe then
        self.serverPipe:close()
        self.serverPipe = nil
        self:_emit("connection_failed", {
            code = "INTERNAL_ERROR",
            message = "Failed to open client response pipe.",
        })
        return false
    end

    self.connected = true
    self:_emit("connection_opened", { connected = true })
    return true
end

function IpcClient:Disconnect(reason)
    if self.serverPipe then
        pcall(function() self.serverPipe:close() end)
        self.serverPipe = nil
    end
    if self.clientPipe then
        pcall(function() self.clientPipe:close() end)
        self.clientPipe = nil
    end
    if self.connected then
        self.connected = false
        self:_emit("connection_closed", {
            reason = reason or "disconnected",
        })
    end
end

function IpcClient:SendRequest(kind, data, opts)
    opts = opts or {}
    if type(kind) ~= "string" or kind == "" then
        error("SendRequest requires non-empty kind string", 2)
    end

    local timestamp = opts.nowSeconds or now_seconds()
    local requestId = opts.requestId or self:_build_request_id(timestamp)
    local timeoutSeconds = opts.timeoutSeconds or self.defaultTimeoutSeconds

    local payload = {}
    if type(data) == "table" then
        payload = shallow_copy(data)
    elseif data ~= nil then
        payload.payload = data
    end
    payload.id = requestId

    local envelope = {
        kind = kind,
        data = payload,
    }

    self.pendingRequests[requestId] = {
        id = requestId,
        kind = kind,
        createdAt = timestamp,
        timeoutSeconds = timeoutSeconds,
    }
    table.insert(self.outboundQueue, envelope)

    return requestId
end

function IpcClient:_split_envelope_for_wire(envelope)
    local encoded = self.jsonCodec.encode(envelope)
    if #encoded <= self.maxFrameBytes then
        return { envelope }
    end

    local dataJson = self.jsonCodec.encode(envelope.data)
    local base = {
        kind = envelope.kind,
        data = { id = envelope.data.id },
        meta = {
            internal = envelope.meta and envelope.meta.internal == true or false,
            multipart = true,
            part = 0,
            total = 1,
            chunk = "",
        },
    }
    local baseLen = #self.jsonCodec.encode(base)
    local chunkSize = math.max(128, self.maxFrameBytes - baseLen - 2)

    local chunks = {}
    local index = 0
    for i = 1, #dataJson, chunkSize do
        index = index + 1
        chunks[index] = dataJson:sub(i, i + chunkSize - 1)
    end

    local frames = {}
    for i = 1, #chunks do
        frames[i] = {
            kind = envelope.kind,
            data = { id = envelope.data.id },
            meta = {
                internal = envelope.meta and envelope.meta.internal == true or false,
                multipart = true,
                part = i - 1,
                total = #chunks,
                chunk = chunks[i],
                error = envelope.meta and envelope.meta.error or nil,
            },
        }
    end
    return frames
end

function IpcClient:_write_envelope(envelope)
    if not self.serverPipe or not self.jsonCodec then
        return false
    end
    local frames = self:_split_envelope_for_wire(envelope)
    for i = 1, #frames do
        local encoded = self.jsonCodec.encode(frames[i])
        local ok = pcall(function()
            self.serverPipe:write(encoded)
            self.serverPipe:write("\n")
            self.serverPipe:flush()
        end)
        if not ok then
            self:_emit("connection_error", {
                code = "INTERNAL_ERROR",
                message = "Failed writing to request pipe.",
            })
            self:Disconnect("write_failed")
            return false
        end
        self:_emit("__message_sent", frames[i])
    end
    return true
end

function IpcClient:FlushOutbound(maxMessages)
    maxMessages = maxMessages or 64
    if not self.connected then
        return 0
    end

    local sent = 0
    while sent < maxMessages and #self.outboundQueue > 0 do
        local envelope = table.remove(self.outboundQueue, 1)
        if not self:_write_envelope(envelope) then
            break
        end
        sent = sent + 1
    end
    return sent
end

function IpcClient:_multipart_key(envelope)
    local id = envelope.data and envelope.data.id or ""
    return tostring(envelope.kind) .. "|" .. tostring(id)
end

function IpcClient:_reassemble_if_needed(envelope)
    local meta = envelope.meta
    if type(meta) ~= "table" or meta.multipart ~= true then
        return envelope
    end

    local part = tonumber(meta.part or -1)
    local total = tonumber(meta.total or 0)
    local chunk = meta.chunk
    if not part or not total or type(chunk) ~= "string" or part < 0 or total <= 0 then
        return nil
    end

    local key = self:_multipart_key(envelope)
    local state = self.multipartInbound[key]
    if not state then
        state = {
            kind = envelope.kind,
            total = total,
            received = 0,
            parts = {},
            meta = shallow_copy(meta),
        }
        self.multipartInbound[key] = state
    end
    if not state.parts[part + 1] then
        state.parts[part + 1] = chunk
        state.received = state.received + 1
    end

    if state.received < state.total then
        return nil
    end

    self.multipartInbound[key] = nil
    local dataJson = table.concat(state.parts, "")
    local ok, decodedData = pcall(self.jsonCodec.decode, dataJson)
    if not ok or type(decodedData) ~= "table" then
        return nil
    end
    local cleanedMeta = shallow_copy(state.meta)
    cleanedMeta.multipart = nil
    cleanedMeta.part = nil
    cleanedMeta.total = nil
    cleanedMeta.eof = nil
    cleanedMeta.chunk = nil
    return {
        kind = state.kind,
        data = decodedData,
        meta = cleanedMeta,
    }
end

function IpcClient:_dispatch_mod_message(envelope)
    if envelope.meta and envelope.meta.internal == true then
        return
    end
    local id = envelope.data and envelope.data.id or nil
    local payload = shallow_copy(envelope.data or {})
    payload.id = nil
    self:_emit(envelope.kind, { id, payload })
    if envelope.meta and envelope.meta.error then
        local err = payload.error
        if type(err) == "table" then
            self:_emit("error", err)
        else
            self:_emit("error", { code = "COMMAND_ERROR", message = "unknown error" })
        end
    end
end

function IpcClient:_handle_incoming_envelope(decoded)
    self:_emit("__message_received", decoded)

    local envelope = self:_reassemble_if_needed(decoded)
    if not envelope then
        return
    end
    self:_dispatch_mod_message(envelope)
end

function IpcClient:_poll_and_drain(maxMessages)
    maxMessages = maxMessages or DEFAULT_POLL_MAX_MESSAGES
    if not self.connected or not self.clientPipe then
        return 0
    end

    local pollId = self:_build_request_id(now_seconds())
    local pollEnvelope = {
        kind = INTERNAL_POLL_KIND,
        data = { id = pollId, max = maxMessages },
        meta = { internal = true },
    }
    if not self:_write_envelope(pollEnvelope) then
        return 0
    end

    local decoded = nil
    for _ = 1, 256 do
        local ok, line = pcall(function()
            return self.clientPipe:read("*line")
        end)
        if not ok then
            self:_emit("connection_error", {
                code = "INTERNAL_ERROR",
                message = "Read failure on response pipe.",
            })
            self:Disconnect("read_failed")
            return 0
        end
        if line == nil then
            self:Disconnect("read_closed")
            return 0
        end

        local decodeOk, parsed = pcall(self.jsonCodec.decode, line)
        if not decodeOk or type(parsed) ~= "table" then
            self:_emit("protocol_error", {
                code = "BAD_ENVELOPE",
                message = "Failed to decode poll response JSON envelope.",
                details = { line = line },
            })
            return 0
        end
        self:_emit("__message_received", parsed)
        decoded = self:_reassemble_if_needed(parsed)
        if decoded then
            break
        end
    end

    if not decoded then
        self:_emit("protocol_error", {
            code = "BAD_ENVELOPE",
            message = "Poll response did not complete multipart reassembly.",
        })
        return 0
    end

    if decoded.kind ~= INTERNAL_POLL_KIND then
        self:_emit("protocol_error", {
            code = "BAD_ENVELOPE",
            message = "Unexpected envelope while polling.",
            details = decoded,
        })
        return 0
    end

    local result = decoded.data
    if type(result) ~= "table" or result.id ~= pollId then
        self:_emit("protocol_error", {
            code = "BAD_ENVELOPE",
            message = "Poll response envelope mismatch.",
            details = decoded,
        })
        return 0
    end

    local messages = result.messages
    if type(messages) ~= "table" then
        self:_emit("protocol_error", {
            code = "BAD_ENVELOPE",
            message = "Poll response missing messages array.",
            details = decoded,
        })
        return 0
    end

    local drained = 0
    for i = 1, #messages do
        if type(messages[i]) == "table" then
            self:_handle_incoming_envelope(messages[i])
            drained = drained + 1
        end
    end

    return drained
end

function IpcClient:PumpIncoming(maxMessages)
    return self:_poll_and_drain(maxMessages)
end

function IpcClient:CheckTimeouts(nowValue)
    local timestamp = nowValue or now_seconds()
    local expired = {}

    for requestId, pending in pairs(self.pendingRequests) do
        local elapsed = timestamp - pending.createdAt
        if elapsed >= pending.timeoutSeconds then
            table.insert(expired, requestId)
        end
    end

    for _, requestId in ipairs(expired) do
        local pending = self.pendingRequests[requestId]
        self.pendingRequests[requestId] = nil
        self:_emit("error", {
            code = "TIMEOUT_CLIENT_SIDE",
            message = "No response received before timeout.",
            details = {
                timeoutSeconds = pending.timeoutSeconds,
                kind = pending.kind,
                id = pending.id,
            },
        })
    end
end

function IpcClient:Update(nowValue, opts)
    opts = opts or {}
    if not self.connected then
        if not self:Connect() then
            return false
        end
    end

    self:FlushOutbound(opts.maxOutboundMessages or 64)

    local maxInboundMessages = opts.maxInboundMessages or DEFAULT_POLL_MAX_MESSAGES
    local hasPendingRequests = next(self.pendingRequests) ~= nil
    local pollInboundWhenIdle = opts.pollInboundWhenIdle == true
    if maxInboundMessages > 0 and (hasPendingRequests or pollInboundWhenIdle) then
        self:_poll_and_drain(maxInboundMessages)
    end

    self:CheckTimeouts(nowValue)
    return true
end

function IpcClient:On(kind, handler)
    self.events:Register(kind, handler, false)
end

function IpcClient:Once(kind, handler)
    self.events:Register(kind, handler, true)
end

function IpcClient:Off(kind, handler)
    self.events:Unregister(kind, handler)
end

function IpcClient:OnConnect(handler)
    self:On("connection_opened", handler)
end

function IpcClient:OnDisconnect(handler)
    self:On("connection_closed", handler)
end

function IpcClient:OnMessageSent(handler)
    self:On("__message_sent", handler)
end

function IpcClient:OnMessageReceived(handler)
    self:On("__message_received", handler)
end

function IpcClient:OnError(handler)
    self:On("error", handler)
    self:On("connection_error", handler)
    self:On("connection_failed", handler)
    self:On("protocol_error", handler)
end

local MisExtender = {
    IpcClient = IpcClient,
    EventManager = EventManager,
}

return MisExtender
