'use strict';
/**
 * VLESS over WebSocket, single-file serverless function.
 * Hand-written from the VLESS spec + RFC 6455. No dependencies, no template.
 *
 * - HTTP GET (no Upgrade) -> tiny status page.
 * - WebSocket Upgrade    -> VLESS handshake, TCP relay, bidirectional pipe.
 *
 * Config (environment variable, never committed):
 *   UUID   VLESS user id (set it in Vercel, never commit the real value)
 *
 * Notes:
 * - TCP only. UDP (command 0x02) and MUX (0x03) are refused.
 * - Serverless functions have a hard max duration (10s on Vercel Hobby),
 *   so long-lived sessions will be cut. Short fetches work fine.
 */

const crypto = require('crypto');
const net = require('net');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const EXPECTED_UUID = (process.env.UUID || '').replace(/-/g, '').toLowerCase();
const DEBUG = !!process.env.VLESS_DEBUG;
function dbg(...a) { if (DEBUG) console.error('[vless]', ...a); }

/* ---------------- WebSocket framing (RFC 6455) ---------------- */

function wsFrame(payload) {
  // Server -> client: FIN=1, opcode=2 (binary), never masked.
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x82;
  return Buffer.concat([head, payload]);
}

function wsControl(opcode, payload) {
  const head = Buffer.from([0x80 | opcode, payload.length]);
  return Buffer.concat([head, payload]);
}

// Parse as many complete client frames as possible from `buf`.
// Returns { frames: [{opcode, payload}], rest: Buffer }.
// Client frames MUST be masked; unmasked frames are a protocol error.
function parseFrames(buf) {
  const frames = [];
  let off = 0;
  while (true) {
    if (buf.length - off < 2) break;
    const b0 = buf[off];
    const b1 = buf[off + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = off + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      len = Number(buf.readBigUInt64BE(p));
      p += 8;
    }
    if (!masked) throw new Error('unmasked client frame');
    if (buf.length - p < 4) break;
    const mask = buf.subarray(p, p + 4);
    p += 4;
    if (buf.length - p < len) break;
    const payload = Buffer.alloc(len);
    for (let i = 0; i < len; i++) payload[i] = buf[p + i] ^ mask[i % 4];
    frames.push({ fin, opcode, payload });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off) };
}

/* ---------------- VLESS header ---------------- */

// Returns { version, uuid, command, port, host, headerLen, payload }
// or null when `buf` does not yet hold a complete header.
function parseVless(buf) {
  if (buf.length < 1 + 16 + 1 + 1 + 2 + 1) return null;
  let p = 0;
  const version = buf[p++];
  const uuid = buf.subarray(p, p + 16).toString('hex');
  p += 16;
  const addonLen = buf[p++];
  p += addonLen;
  if (buf.length < p + 1 + 2 + 1) return null;
  const command = buf[p++];
  const port = buf.readUInt16BE(p);
  p += 2;
  const atyp = buf[p++];
  let host;
  if (atyp === 1) {
    if (buf.length < p + 4) return null;
    host = Array.from(buf.subarray(p, p + 4)).join('.');
    p += 4;
  } else if (atyp === 2) {
    if (buf.length < p + 1) return null;
    const n = buf[p++];
    if (buf.length < p + n) return null;
    host = buf.subarray(p, p + n).toString('utf8');
    p += n;
  } else if (atyp === 3) {
    if (buf.length < p + 16) return null;
    const parts = [];
    for (let i = 0; i < 16; i += 2) parts.push(buf.readUInt16BE(p + i).toString(16));
    host = parts.join(':');
    p += 16;
  } else {
    throw new Error('bad address type ' + atyp);
  }
  return { version, uuid, command, port, host, headerLen: p, payload: buf.subarray(p) };
}

/* ---------------- connection handling ---------------- */

function handleWebSocket(socket) {
  let inbound = Buffer.alloc(0); // raw frame bytes not yet parsed
  let headerBuf = Buffer.alloc(0); // pre-header payload bytes
  let tcp = null; // outbound net.Socket
  let headerDone = false;
  let dead = false;

  function kill() {
    if (dead) return;
    dead = true;
    dbg('kill');
    try { if (tcp) tcp.destroy(); } catch (_) {}
    try { socket.destroy(); } catch (_) {}
  }

  function sendFrame(buf) {
    if (dead) return;
    try { socket.write(wsFrame(buf)); } catch (_) { kill(); }
  }

  socket.on('error', kill);
  socket.on('close', kill);

  socket.on('data', (chunk) => {
    if (dead) return;
    dbg('ws data', chunk.length, 'bytes');
    try {
      inbound = Buffer.concat([inbound, chunk]);
      const { frames, rest } = parseFrames(inbound);
      inbound = rest;
      dbg('frames:', frames.length, frames.map(f => f.opcode + ':' + f.payload.length).join(','));
      for (const f of frames) {
        if (f.opcode === 8) { kill(); return; } // close
        if (f.opcode === 9) { // ping -> pong
          try { socket.write(wsControl(0x0a, f.payload)); } catch (_) { kill(); return; }
          continue;
        }
        if (f.opcode === 10) continue; // pong
        if (f.opcode !== 2 && f.opcode !== 1 && f.opcode !== 0) { kill(); return; }
        if (!headerDone) {
          // First data: must contain the full VLESS header.
          // Accumulate payload across frames until parseable.
          headerBuf = Buffer.concat([headerBuf, f.payload]);
          if (headerBuf.length > 512) { kill(); return; }
          const v = parseVless(headerBuf);
          if (!v) continue; // header split across frames, wait for more
          dbg('vless header ok', v.command, v.host + ':' + v.port, 'uuidMatch=', v.uuid === EXPECTED_UUID);
          if (v.uuid !== EXPECTED_UUID || !EXPECTED_UUID) { kill(); return; }
          if (v.command !== 1) { kill(); return; } // TCP only
          headerDone = true;
          headerBuf = Buffer.alloc(0);
          tcp = net.connect(v.port, v.host, () => {
            dbg('tcp connected', v.host + ':' + v.port);
            // VLESS response header: version 0x00, addon length 0x00.
            sendFrame(Buffer.from([0x00, 0x00]));
            if (v.payload.length) tcp.write(v.payload);
          });
          tcp.on('data', (d) => { dbg('tcp data', d.length); sendFrame(d); });
          tcp.on('error', (e) => { dbg('tcp error', e.message); kill(); });
          tcp.on('close', kill);
        } else if (tcp) {
          tcp.write(f.payload);
        }
      }
    } catch (_) {
      kill();
    }
  });
}

/* ---------------- serverless entry ---------------- */

module.exports = (req, res) => {
  const upgrade = (req.headers.upgrade || '').toLowerCase();
  if (upgrade === 'websocket') {
    const key = req.headers['sec-websocket-key'];
    if (!key) { res.writeHead(400); res.end(); return; }
    const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
    const socket = req.socket;
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
      );
    } catch (_) {
      res.writeHead(500); res.end(); return;
    }
    // Do not touch `res` after this: the raw socket is ours now.
    handleWebSocket(socket);
    return;
  }

  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><html><body><h1>ok</h1><p>vless-ws running</p></body></html>');
};
