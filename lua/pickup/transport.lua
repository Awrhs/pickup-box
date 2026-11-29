-- Transport encryption policy: pickup-box only serves over HTTPS.
-- Plain HTTP is accepted for localhost (development) or when
-- PICKUP_ALLOW_HTTP=true (testing only); everything else gets an error page.
local pconfig = require "pickup.config"
local ngx = ngx

local _M = {}

local LOCAL = { localhost = true, ["127.0.0.1"] = true, ["[::1]"] = true, ["::1"] = true }
local trust_xff = os.getenv("TRUST_X_FORWARDED_FOR") == "true" or os.getenv("TRUST_X_FORWARDED_FOR") == "1"

function _M.secure()
    if pconfig.allow_http or ngx.var.scheme == "https" then return true end
    if trust_xff then
        local proto = (ngx.var.http_x_forwarded_proto or ""):lower()
        if proto:match("^https") then return true end
    end
    local host = (ngx.var.host or ""):lower()
    return LOCAL[host] == true or host:match("%.localhost$") ~= nil
end

local EXEMPT = { ["/healthz"] = true, ["/readyz"] = true, ["/metrics"] = true }

-- Called from the server-level rewrite phase.
function _M.enforce()
    if EXEMPT[ngx.var.uri] or _M.secure() then return end
    ngx.status = 403
    ngx.header["Content-Type"] = "text/html; charset=utf-8"
    ngx.header["Cache-Control"] = "no-store"
    ngx.say([[<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">]]
        .. [[<title>需要 HTTPS</title><body style="font-family:system-ui;max-width:520px;margin:60px auto;padding:0 16px">]]
        .. [[<h1>需要 HTTPS</h1><p>为了保证文件传输加密，本服务只能通过 HTTPS 访问。]]
        .. [[请使用 https:// 开头的地址；管理员请为服务配置域名（PICKUP_DOMAIN）。</p></body>]])
    return ngx.exit(403)
end

return _M
