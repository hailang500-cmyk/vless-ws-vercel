# vless-ws-vercel

VLESS over WebSocket as a single Vercel serverless function. Hand-written
from the VLESS spec and RFC 6455, zero dependencies, no template.

## Files

- `api/index.js` — HTTP status page + WebSocket upgrade + VLESS header
  parse + TCP relay. TCP only; UDP/MUX refused.
- `vercel.json` — region `hnd1` (Tokyo, Japan first), max duration 10s (Hobby limit).

## Config

Set the environment variable in Vercel (never commit it):

- `UUID` — the VLESS user id.

## Limits

A Vercel Hobby function lives at most 10 seconds per invocation, so
long-lived sessions get cut. Short fetches through the tunnel work.

## Client

Standard VLESS client: `vless://<uuid>@<host>:443?encryption=none&security=tls&type=ws&path=%2F#name`
