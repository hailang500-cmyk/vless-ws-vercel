#!/bin/sh
set -eu
UUID="${UUID:-}"
WS_PATH="${WS_PATH:-/tk-rail}"
PORT="${PORT:-8080}"
if [ -z "$UUID" ]; then echo "UUID env var is required" >&2; exit 1; fi
mkdir -p /etc/xray
cat > /etc/xray/config.json <<JSON
{
  "log": {"loglevel": "warning"},
  "inbounds": [{
    "port": ${PORT},
    "listen": "0.0.0.0",
    "protocol": "vless",
    "settings": {"clients": [{"id": "${UUID}", "level": 0}], "decryption": "none"},
    "streamSettings": {"network": "ws", "wsSettings": {"path": "${WS_PATH}"}}
  }],
  "outbounds": [
    {"protocol": "freedom", "tag": "direct"},
    {"protocol": "blackhole", "tag": "blocked"}
  ],
  "routing": {"rules": [{"type": "field", "ip": ["geoip:private"], "outboundTag": "blocked"}]}
}
JSON
exec /usr/local/bin/xray run -config /etc/xray/config.json
