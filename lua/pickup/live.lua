-- Live transfers: a "room" pairs one sender and one recipient so their
-- browsers can open a WebRTC data channel and send files directly (DTLS,
-- end-to-end encrypted). This module only relays signalling messages (SDP
-- offers/answers, ICE candidates, a wrapped key for the fallback); file data
-- never passes through the server on the direct path.
--
-- Rooms live in the `pickup_live` shared dict, so both WebSocket ends may be
-- served by different nginx workers: each side has an inbox queue
-- (q:<room>:s / q:<room>:r) that the other side pushes into and its own
-- connection loop drains.
local cjson = require "cjson.safe"
local pconfig = require "pickup.config"
local rand = require "common.rand"
local crypto = require "common.crypto"
local logger = require "common.logger"
local ngx = ngx

local _M = {}

local MAX_MSG = 64 * 1024          -- one signalling message
local MAX_MSGS_PER_MIN = 600
local PRESENCE_TTL = 6             -- seconds; refreshed by the connection loop
local POLL = 0.2                   -- seconds between inbox checks

local function dict() return ngx.shared.pickup_live end

-- ------------------------------------------------------------------ rooms --

function _M.get(room)
    if type(room) ~= "string" or not room:match("^[%w]+$") or #room > 40 then return nil end
    local raw = dict() and dict():get("room:" .. room)
    return raw and cjson.decode(raw) or nil
end

local function save(r)
    local ttl = math.max(1, r.expires_at - ngx.time())
    dict():set("room:" .. r.id, cjson.encode(r), ttl)
end

function _M.code_taken(code)
    return dict() ~= nil and dict():get("code:" .. code) ~= nil
end

function _M.by_code(code)
    local id = dict() and dict():get("code:" .. code)
    return id and _M.get(id) or nil
end

-- Create a room for `subject`. files: { {size=n}, ... } (names stay in the
-- browser). Returns the room table or nil, error_code, status.
function _M.create(subject, files)
    if pconfig.p2p_max_bytes <= 0 then return nil, "live_disabled", 403 end
    if type(files) ~= "table" or #files == 0 then return nil, "no_files", 400 end
    if #files > pconfig.max_files then return nil, "too_many_files", 400 end
    local total = 0
    for _, f in ipairs(files) do
        local n = tonumber(type(f) == "table" and f.size)
        if not n or n < 0 then return nil, "invalid_file", 400 end
        total = total + n
    end
    if total > pconfig.p2p_max_bytes then return nil, "too_large_for_live", 413 end

    local metadata = require "image.metadata"
    local code
    for _ = 1, 50 do
        local cand = rand.digits(pconfig.code_length)
        if not _M.code_taken(cand)
           and not metadata.row("SELECT 1 AS x FROM shares WHERE code=?", cand) then
            local ok = dict():add("code:" .. cand, "pending", pconfig.live_ttl)
            if ok then code = cand break end
        end
    end
    if not code then return nil, "no_free_code", 503 end

    local now = ngx.time()
    local r = {
        id = rand.base62(16), code = code, owner = subject.hash, owner_name = subject.name or "",
        token = rand.hex(16), created_at = now, expires_at = now + pconfig.live_ttl,
        file_count = #files, total_bytes = total,
    }
    dict():set("code:" .. code, r.id, pconfig.live_ttl)
    save(r)
    return r
end

-- The sender fell back to an (end-to-end encrypted) server share: remember
-- it so late recipients are sent there, and tell a waiting recipient now.
function _M.set_fallback(r, slug)
    r.slug = slug
    save(r)
    _M.push(r.id, "r", { t = "fallback", url = "/p/" .. slug })
end

function _M.close(r)
    dict():delete("room:" .. r.id)
    dict():delete("code:" .. r.code)
end

-- --------------------------------------------------------------- messages --

local function qkey(room, role) return "q:" .. room .. ":" .. role end

function _M.push(room, role, msg)
    local d = dict()
    local key = qkey(room, role)
    local len, err = d:rpush(key, type(msg) == "string" and msg or cjson.encode(msg))
    if not len then
        logger.warn("live_push_failed", { error = err })
        return false
    end
    d:expire(key, pconfig.live_ttl)
    return true
end

local function present(room, role)
    return dict():get("p:" .. room .. ":" .. role) ~= nil
end

-- ------------------------------------------------------------- websocket --

local function verify_sender(r, key)
    return type(key) == "string" and crypto.const_eq(key, r.token)
end

-- GET /ws/live/<room>?role=s&k=<token> (sender) or ?role=r (recipient).
function _M.ws()
    local room_id = ngx.var.uri:match("^/ws/live/([%w]+)$")
    local r = _M.get(room_id)
    if not r then return ngx.exit(404) end
    local role = ngx.var.arg_role
    if role == "s" then
        if not verify_sender(r, ngx.var.arg_k) then return ngx.exit(403) end
    elseif role ~= "r" then
        return ngx.exit(400)
    end
    local peer = role == "s" and "r" or "s"
    local me_key = "p:" .. r.id .. ":" .. role

    -- One connection per role: a second recipient is turned away.
    local conn_id = rand.hex(8)
    if not dict():add(me_key, conn_id, PRESENCE_TTL) then
        if role == "r" then
            local wb = require("resty.websocket.server"):new({ timeout = 5000, max_payload_len = MAX_MSG })
            if wb then
                wb:send_text(cjson.encode({ t = "busy" }))
                wb:send_close(1000, "busy")
            end
            return ngx.exit(ngx.OK)
        end
        dict():set(me_key, conn_id, PRESENCE_TTL)  -- sender reconnected: take over
    end

    local wb, err = require("resty.websocket.server"):new({ timeout = POLL * 1000, max_payload_len = MAX_MSG })
    if not wb then
        dict():delete(me_key)
        logger.warn("live_ws_handshake_failed", { error = err })
        return ngx.exit(400)
    end

    local function send(obj)
        return wb:send_text(type(obj) == "string" and obj or cjson.encode(obj))
    end

    send({ t = "hello", role = role, peer_present = present(r.id, peer),
           files = r.file_count, total = r.total_bytes })
    if r.slug and role == "r" then send({ t = "fallback", url = "/p/" .. r.slug }) end
    _M.push(r.id, peer, { t = "peer-joined" })

    local window_start, count = ngx.now(), 0
    local last_ping = ngx.now()
    while true do
        -- Our own presence (and stop if someone else took over the slot).
        local holder = dict():get(me_key)
        if holder ~= conn_id and holder ~= nil then break end
        dict():set(me_key, conn_id, PRESENCE_TTL)

        local data, typ, rerr = wb:recv_frame()
        if not data then
            if not (rerr and rerr:find("timeout", 1, true)) then break end
        elseif typ == "close" then
            break
        elseif typ == "ping" then
            wb:send_pong()
        elseif typ == "text" then
            count = count + 1
            if ngx.now() - window_start > 60 then window_start, count = ngx.now(), 1 end
            if count > MAX_MSGS_PER_MIN then break end
            local msg = cjson.decode(data)
            if type(msg) == "table" and (msg.t == "signal" or msg.t == "key" or msg.t == "status") then
                _M.push(r.id, peer, data)
            end
        end

        -- Deliver whatever the peer queued for us.
        while true do
            local m = dict():lpop(qkey(r.id, role))
            if not m then break end
            local ok = send(m)
            if not ok then break end
        end

        if ngx.now() - last_ping > 20 then
            wb:send_ping()
            last_ping = ngx.now()
        end
        if not _M.get(r.id) then
            send({ t = "closed" })
            break
        end
    end

    if dict():get(me_key) == conn_id then dict():delete(me_key) end
    _M.push(r.id, peer, { t = "peer-left" })
    wb:send_close()
    return ngx.exit(ngx.OK)
end

-- Public view for the sender (token included) or the recipient page.
function _M.to_json(r, with_token)
    local shares = require "pickup.shares"
    local out = {
        room = r.id, code = r.code, expires_at = r.expires_at,
        expires_in = math.max(0, r.expires_at - ngx.time()),
        file_count = r.file_count, total_bytes = r.total_bytes,
        url = shares.public_url("/l/" .. r.id),
        qr_url = shares.public_url("/l/" .. r.id .. "/qr.svg"),
        ws_path = "/ws/live/" .. r.id,
        ice_servers = { { urls = pconfig.stun_urls } },
    }
    -- cjson encodes an empty table as {}, but RTCPeerConnection needs [].
    -- Use the array metatable: cjson.empty_array (a lightuserdata sentinel)
    -- encodes to nothing on arm64 LuaJIT and produced invalid JSON there.
    if #pconfig.stun_urls == 0 then
        out.ice_servers = setmetatable({}, cjson.array_mt)
    end
    if with_token then out.token = r.token end
    return out
end

return _M
