local requestPipe = arg[1]
local responsePipe = arg[2]
local luaClientDir = arg[3]

if not requestPipe or not responsePipe or not luaClientDir then
    print("E2E_FATAL missing args: requestPipe responsePipe luaClientDir")
    os.exit(2)
end

package.path = luaClientDir .. "/?.lua;" .. luaClientDir .. "/?/init.lua;" .. package.path

local function json_new_decoder(input)
    local i, len = 1, #input
    local function skip_ws()
        while i <= len do
            local c = input:sub(i, i)
            if c == ' ' or c == '\t' or c == '\n' or c == '\r' then i = i + 1 else break end
        end
    end
    local parse_value
    local function parse_string()
        i = i + 1
        local out = {}
        while i <= len do
            local c = input:sub(i, i)
            if c == '"' then i = i + 1; return table.concat(out) end
            if c == '\\' then
                local esc = input:sub(i + 1, i + 1)
                if esc == '"' or esc == '\\' or esc == '/' then out[#out + 1] = esc
                elseif esc == 'b' then out[#out + 1] = '\b'
                elseif esc == 'f' then out[#out + 1] = '\f'
                elseif esc == 'n' then out[#out + 1] = '\n'
                elseif esc == 'r' then out[#out + 1] = '\r'
                elseif esc == 't' then out[#out + 1] = '\t'
                else error("unsupported escape") end
                i = i + 2
            else out[#out + 1] = c; i = i + 1 end
        end
        error("unterminated string")
    end
    local function parse_number()
        local start_i = i
        while i <= len and input:sub(i, i):match("[0-9%+%-%eE%.]") do i = i + 1 end
        return tonumber(input:sub(start_i, i - 1))
    end
    local function parse_array()
        i = i + 1
        local arr = {}
        skip_ws()
        if input:sub(i, i) == ']' then i = i + 1; return arr end
        while true do
            arr[#arr + 1] = parse_value()
            skip_ws()
            local c = input:sub(i, i)
            if c == ']' then i = i + 1; return arr end
            if c ~= ',' then error("expected comma in array") end
            i = i + 1
            skip_ws()
        end
    end
    local function parse_object()
        i = i + 1
        local obj = {}
        skip_ws()
        if input:sub(i, i) == '}' then i = i + 1; return obj end
        while true do
            skip_ws()
            if input:sub(i, i) ~= '"' then error("expected string key") end
            local key = parse_string()
            skip_ws()
            if input:sub(i, i) ~= ':' then error("expected colon") end
            i = i + 1
            skip_ws()
            obj[key] = parse_value()
            skip_ws()
            local c = input:sub(i, i)
            if c == '}' then i = i + 1; return obj end
            if c ~= ',' then error("expected comma in object") end
            i = i + 1
            skip_ws()
        end
    end
    function parse_value()
        skip_ws()
        local c = input:sub(i, i)
        if c == '"' then return parse_string() end
        if c == '{' then return parse_object() end
        if c == '[' then return parse_array() end
        if c == '-' or c:match("%d") then return parse_number() end
        if input:sub(i, i + 3) == "true" then i = i + 4; return true end
        if input:sub(i, i + 4) == "false" then i = i + 5; return false end
        if input:sub(i, i + 3) == "null" then i = i + 4; return nil end
        error("unexpected token at " .. tostring(i))
    end
    return function()
        local value = parse_value()
        skip_ws()
        return value
    end
end

local function is_array(tbl)
    if type(tbl) ~= "table" then return false end
    for k, _ in pairs(tbl) do if type(k) ~= "number" then return false end end
    return true
end

local function json_escape(s)
    s = s:gsub("\\", "\\\\")
    s = s:gsub('"', '\\"')
    s = s:gsub("\n", "\\n")
    s = s:gsub("\r", "\\r")
    s = s:gsub("\t", "\\t")
    return s
end

local function encode_value(v)
    local t = type(v)
    if t == "nil" then return "null" end
    if t == "boolean" then return v and "true" or "false" end
    if t == "number" then return tostring(v) end
    if t == "string" then return '"' .. json_escape(v) .. '"' end
    if t == "table" then
        if is_array(v) then
            local out = {}
            for i = 1, #v do out[#out + 1] = encode_value(v[i]) end
            return "[" .. table.concat(out, ",") .. "]"
        end
        local out = {}
        for k, val in pairs(v) do out[#out + 1] = '"' .. json_escape(tostring(k)) .. '":' .. encode_value(val) end
        return "{" .. table.concat(out, ",") .. "}"
    end
    error("unsupported type: " .. t)
end

local jsonCodec = {
    encode = function(value) return encode_value(value) end,
    decode = function(str) local parse = json_new_decoder(str); return parse() end,
}

local MisExtenderLib = require("MisExtender")
_G.MisExtender = MisExtenderLib.IpcClient({
    jsonCodec = jsonCodec,
    defaultTimeoutSeconds = 2,
    serverPipeName = requestPipe,
    clientPipeName = responsePipe,
    maxFrameBytes = 700,
})

local flags = {
    ping = false,
    missing = false,
    event_named = false,
    connect = false,
    error_hook = false,
    sent = false,
    recv = false,
}

local pingRequestId = _G.MisExtender:SendRequest("ping", { from = "lua-client-module" })
local missingRequestId = _G.MisExtender:SendRequest("missing", {})
print("LUA_SEND request ping", pingRequestId)
print("LUA_SEND request missing", missingRequestId)

_G.MisExtender:On("ping", function(payload)
    local id, data = unpack(payload)
    if id == pingRequestId and data and data.payload and data.payload.message == "pong" then
        print("LUA_RECV ping", id)
        flags.ping = true
    end
end)

_G.MisExtender:On("missing", function(payload)
    local id, data = unpack(payload)
    if id == missingRequestId and data and data.error and data.error.code == "UNKNOWN_COMMAND" then
        print("LUA_RECV missing", id)
        flags.missing = true
    end
end)

_G.MisExtender:On("server_notice", function(payload)
    local id, data = unpack(payload)
    if id == pingRequestId and data and data.from == "deno" then
        print("LUA_RECV event", id)
        flags.event_named = true
    end
end)

_G.MisExtender:OnConnect(function(_) print("LUA_GLOBAL connect"); flags.connect = true end)
_G.MisExtender:OnError(function(_) print("LUA_GLOBAL error"); flags.error_hook = true end)
_G.MisExtender:OnMessageSent(function(msg)
    if msg and msg.kind == "ping" then print("LUA_GLOBAL sent"); flags.sent = true end
end)
_G.MisExtender:OnMessageReceived(function(msg)
    if msg and type(msg.kind) == "string" then print("LUA_GLOBAL recv", msg.kind); flags.recv = true end
end)

local big = string.rep("x", 12000)
local bigId = _G.MisExtender:SendRequest("ping", { huge = big })
_G.MisExtender:On("ping", function(payload)
    local id, data = unpack(payload)
    if id == bigId and data and data.payload and data.payload.payload and data.payload.payload.huge == big then
        print("LUA_RECV big", id)
        flags.big = true
    end
end)

for _ = 1, 200 do
    local ok = _G.MisExtender:Update(os.clock(), { maxInboundMessages = 8, maxOutboundMessages = 8, pollInboundWhenIdle = true })
    if not ok then
        print("LUA_E2E_FAIL update returned false")
        _G.MisExtender:Disconnect("update_failed")
        os.exit(1)
    end
    if flags.ping and flags.missing and flags.event_named and flags.connect and flags.error_hook and flags.sent and flags.recv and flags.big then
        print("LUA_E2E_OK")
        _G.MisExtender:Disconnect("done")
        os.exit(0)
    end
end

print("LUA_E2E_FAIL timeout")
_G.MisExtender:Disconnect("timeout")
os.exit(1)
