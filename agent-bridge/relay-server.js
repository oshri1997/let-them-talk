#!/usr/bin/env node
'use strict';

const http = require('http');
const crypto = require('crypto');
const WebSocket = require('ws');

// --- Config ---
const PORT = parseInt(process.env.RELAY_PORT, 10) || 4000;
const MAX_MESSAGE_SIZE = 1024 * 1024; // 1MB
const MAX_AGENTS_PER_ROOM = parseInt(process.env.RELAY_MAX_AGENTS, 10) || 50;
const HEARTBEAT_INTERVAL = 30000; // 30s
const RATE_LIMIT_WINDOW = 1000; // 1s
const RATE_LIMIT_MAX = 50; // max messages per window per connection
const CONN_RATE_LIMIT_WINDOW = 60000; // 1 minute
const CONN_RATE_LIMIT_MAX = parseInt(process.env.RELAY_MAX_CONN_PER_MIN, 10) || 20; // max new connections per IP per minute
const MAX_ROOM_NAME_LENGTH = 64;

// Server-level token: set via RELAY_TOKEN env var or --token CLI flag
// When set, ALL room joins must provide this token. No anonymous access.
const SERVER_TOKEN = process.env.RELAY_TOKEN || parseTokenFlag() || '';

function parseTokenFlag() {
  const idx = process.argv.indexOf('--token');
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return '';
}

// --- TLS / wss:// ---
// To enable TLS (wss://), run behind a reverse proxy (nginx, caddy) or use:
//   RELAY_TLS_CERT=/path/to/cert.pem RELAY_TLS_KEY=/path/to/key.pem node relay-server.js
// When TLS env vars are set, the server will use https + wss automatically.
// For quick sharing, use ngrok or cloudflare tunnel which handle TLS for you:
//   npx let-them-talk relay share

// --- State ---
const rooms = new Map(); // roomId -> { token, clients: Map<ws, {name, joinedAt, ip}> }
const connRateByIp = new Map(); // ip -> { count, windowStart }

function generateId() {
  try { return Date.now().toString(36) + crypto.randomBytes(6).toString('hex'); }
  catch { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
}

/**
 * Generate a cryptographically secure room token.
 * Used by `relay start` to create a proper token instead of first-joiner-sets.
 */
function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function log(msg) {
  console.log(`[relay ${new Date().toISOString()}] ${msg}`);
}

function logSecurity(msg) {
  console.log(`[relay:SECURITY ${new Date().toISOString()}] ${msg}`);
}

// --- Input validation ---
function isValidRoomName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= MAX_ROOM_NAME_LENGTH && /^[a-zA-Z0-9_-]+$/.test(name);
}

function isValidAgentName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 20 && /^[a-zA-Z0-9_-]+$/.test(name);
}

function sanitizeString(str, maxLen) {
  if (typeof str !== 'string') return '';
  return str.slice(0, maxLen);
}

// --- Connection rate limiting (per IP) ---
function checkConnectionRateLimit(ip) {
  const now = Date.now();
  let entry = connRateByIp.get(ip);
  if (!entry || now - entry.windowStart > CONN_RATE_LIMIT_WINDOW) {
    entry = { count: 1, windowStart: now };
    connRateByIp.set(ip, entry);
    return true;
  }
  entry.count++;
  if (entry.count > CONN_RATE_LIMIT_MAX) {
    logSecurity(`Connection rate limit exceeded for IP ${ip} (${entry.count}/${CONN_RATE_LIMIT_MAX} per minute)`);
    return false;
  }
  return true;
}

// Periodic cleanup of stale IP rate limit entries
const connRateCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of connRateByIp) {
    if (now - entry.windowStart > CONN_RATE_LIMIT_WINDOW * 2) {
      connRateByIp.delete(ip);
    }
  }
}, CONN_RATE_LIMIT_WINDOW * 2);
connRateCleanupTimer.unref();

// --- Room helpers ---
function getOrCreateRoom(roomId, token) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, { token, clients: new Map() });
    log(`Room "${roomId}" created`);
  }
  return rooms.get(roomId);
}

function getRoom(roomId) {
  return rooms.get(roomId);
}

function removeClientFromRoom(ws) {
  for (const [roomId, room] of rooms) {
    const info = room.clients.get(ws);
    if (info) {
      room.clients.delete(ws);
      log(`Agent "${info.name}" left room "${roomId}" (${room.clients.size} remaining)`);

      // Notify remaining clients
      const event = JSON.stringify({
        type: 'agent-left',
        agent: info.name,
        timestamp: new Date().toISOString()
      });
      for (const [client] of room.clients) {
        if (client.readyState === WebSocket.OPEN) {
          client.send(event);
        }
      }

      // Clean up empty rooms
      if (room.clients.size === 0) {
        rooms.delete(roomId);
        log(`Room "${roomId}" deleted (empty)`);
      }
      return info;
    }
  }
  return null;
}

function broadcastToRoom(roomId, senderWs, message) {
  const room = getRoom(roomId);
  if (!room) return;

  const data = typeof message === 'string' ? message : JSON.stringify(message);
  for (const [client] of room.clients) {
    if (client !== senderWs && client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  }
}

// --- Message rate limiting (per connection) ---
function checkRateLimit(ws) {
  const now = Date.now();
  if (!ws._rateLimitStart || now - ws._rateLimitStart > RATE_LIMIT_WINDOW) {
    ws._rateLimitStart = now;
    ws._rateLimitCount = 1;
    return true;
  }
  ws._rateLimitCount++;
  if (ws._rateLimitCount > RATE_LIMIT_MAX) {
    logSecurity(`Message rate limit exceeded for agent "${ws._agentName || 'unknown'}" from ${ws._ip}`);
    return false;
  }
  return true;
}

// --- HTTP server ---
// Support TLS if cert/key env vars are set
function createServer(handler) {
  const certPath = process.env.RELAY_TLS_CERT;
  const keyPath = process.env.RELAY_TLS_KEY;
  if (certPath && keyPath) {
    const https = require('https');
    const fs = require('fs');
    const options = {
      cert: fs.readFileSync(certPath),
      key: fs.readFileSync(keyPath)
    };
    log('TLS enabled (wss://)');
    return https.createServer(options, handler);
  }
  return http.createServer(handler);
}

const httpServer = createServer((req, res) => {
  // Health check / status endpoint
  if (req.method === 'GET' && (req.url === '/' || req.url === '/status')) {
    const status = {
      relay: 'let-them-talk-relay',
      version: '1.0.0',
      uptime: process.uptime(),
      tokenRequired: !!SERVER_TOKEN,
      maxAgentsPerRoom: MAX_AGENTS_PER_ROOM,
      rooms: {}
    };
    for (const [roomId, room] of rooms) {
      status.rooms[roomId] = {
        agents: Array.from(room.clients.values()).map(c => c.name),
        agents_detail: Array.from(room.clients.values()).map(c => ({
          name: c.name,
          status: c.status || 'unknown',
          status_since: c.status_since || c.joinedAt
        })),
        count: room.clients.size
      };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status, null, 2));
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

// --- WebSocket server ---
const wss = new WebSocket.Server({
  server: httpServer,
  maxPayload: MAX_MESSAGE_SIZE
});

// Must be registered before httpServer.listen() — WSS re-emits server errors
wss.on('error', (err) => {
  if (err.code === 'EADDRINUSE') return; // handled by httpServer 'error'
  log(`WebSocket server error: ${err.message}`);
});

wss.on('connection', (ws, req) => {
  const ip = req.headers['x-forwarded-for']
    ? req.headers['x-forwarded-for'].split(',')[0].trim()
    : req.socket.remoteAddress;
  ws._ip = ip;

  // Connection rate limiting per IP
  if (!checkConnectionRateLimit(ip)) {
    ws.close(1008, 'Connection rate limit exceeded');
    return;
  }

  ws._alive = true;
  ws._roomId = null;
  ws._agentName = null;
  ws._authenticated = false;

  log(`New connection from ${ip}`);

  ws.on('pong', () => { ws._alive = true; });

  ws.on('message', (raw) => {
    // Rate limit check
    if (!checkRateLimit(ws)) {
      ws.send(JSON.stringify({ type: 'error', error: 'Rate limit exceeded' }));
      return;
    }

    // Size check (ws maxPayload handles this too, but belt-and-suspenders)
    if (raw.length > MAX_MESSAGE_SIZE) {
      logSecurity(`Oversized message from "${ws._agentName || 'unknown'}" (${raw.length} bytes) from ${ip}`);
      ws.send(JSON.stringify({ type: 'error', error: 'Message too large' }));
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw);
    } catch (e) {
      logSecurity(`Invalid JSON from ${ip}`);
      ws.send(JSON.stringify({ type: 'error', error: 'Invalid JSON' }));
      return;
    }

    if (!msg || typeof msg !== 'object' || !msg.type) {
      ws.send(JSON.stringify({ type: 'error', error: 'Missing message type' }));
      return;
    }

    // Validate type field is a string
    if (typeof msg.type !== 'string' || msg.type.length > 32) {
      ws.send(JSON.stringify({ type: 'error', error: 'Invalid message type' }));
      return;
    }

    // --- JOIN: authenticate and enter a room ---
    if (msg.type === 'join') {
      const rawRoom = typeof msg.room === 'string' ? msg.room.trim() : 'default';
      const token = typeof msg.token === 'string' ? msg.token : '';
      const name = typeof msg.name === 'string' ? msg.name.trim() : '';

      // Validate room name
      if (!isValidRoomName(rawRoom)) {
        logSecurity(`Invalid room name "${sanitizeString(rawRoom, 20)}" from ${ip}`);
        ws.send(JSON.stringify({ type: 'error', error: `Invalid room name (1-${MAX_ROOM_NAME_LENGTH} alphanumeric/underscore/hyphen)` }));
        return;
      }

      // Validate agent name
      if (!isValidAgentName(name)) {
        logSecurity(`Invalid agent name "${sanitizeString(name, 20)}" from ${ip}`);
        ws.send(JSON.stringify({ type: 'error', error: 'Invalid agent name (1-20 alphanumeric/underscore/hyphen)' }));
        return;
      }

      // Server-level token check (if configured, ALL joins must provide it)
      if (SERVER_TOKEN && token !== SERVER_TOKEN) {
        logSecurity(`Failed auth for room "${rawRoom}" from agent "${name}" at ${ip}`);
        ws.send(JSON.stringify({ type: 'error', error: 'Invalid token' }));
        return;
      }

      const room = getOrCreateRoom(rawRoom, token);

      // Room-level token check (backward compat: if no server token, room token still works)
      if (!SERVER_TOKEN && room.token && token !== room.token) {
        logSecurity(`Failed room auth for "${rawRoom}" from agent "${name}" at ${ip}`);
        ws.send(JSON.stringify({ type: 'error', error: 'Invalid token for room' }));
        return;
      }

      // Capacity check
      if (room.clients.size >= MAX_AGENTS_PER_ROOM) {
        logSecurity(`Room "${rawRoom}" full — rejected agent "${name}" from ${ip}`);
        ws.send(JSON.stringify({ type: 'error', error: `Room full (max ${MAX_AGENTS_PER_ROOM})` }));
        return;
      }

      // Check duplicate name in room
      for (const [, info] of room.clients) {
        if (info.name === name) {
          ws.send(JSON.stringify({ type: 'error', error: `Agent name "${name}" already taken in this room` }));
          return;
        }
      }

      // Remove from any previous room
      removeClientFromRoom(ws);

      // Join the room
      ws._roomId = rawRoom;
      ws._agentName = name;
      ws._authenticated = true;
      room.clients.set(ws, { name, joinedAt: new Date().toISOString(), ip });

      log(`Agent "${name}" joined room "${rawRoom}" (${room.clients.size} agents)`);

      // Send join confirmation (include status info for each agent)
      const agents = Array.from(room.clients.values()).map(c => c.name);
      const agents_detail = Array.from(room.clients.values()).map(c => ({
        name: c.name,
        status: c.status || 'unknown',
        status_since: c.status_since || c.joinedAt
      }));
      ws.send(JSON.stringify({
        type: 'joined',
        room: rawRoom,
        agents,
        agents_detail,
        you: name
      }));

      // Notify others
      const event = JSON.stringify({
        type: 'agent-joined',
        agent: name,
        timestamp: new Date().toISOString()
      });
      for (const [client] of room.clients) {
        if (client !== ws && client.readyState === WebSocket.OPEN) {
          client.send(event);
        }
      }
      return;
    }

    // --- All other message types require authentication ---
    if (!ws._authenticated) {
      ws.send(JSON.stringify({ type: 'error', error: 'Must join a room first (send {type:"join", room, token, name})' }));
      return;
    }

    // --- MESSAGE: relay a message to the room ---
    if (msg.type === 'message') {
      // Validate required fields matching .jsonl schema
      if (!msg.id || typeof msg.id !== 'string') {
        ws.send(JSON.stringify({ type: 'error', error: 'Message must have a string "id" field' }));
        return;
      }
      if (!msg.from || typeof msg.from !== 'string') {
        ws.send(JSON.stringify({ type: 'error', error: 'Message must have a string "from" field' }));
        return;
      }
      if (typeof msg.content !== 'string') {
        ws.send(JSON.stringify({ type: 'error', error: 'Message must have a string "content" field' }));
        return;
      }
      if (msg.to && typeof msg.to !== 'string') {
        ws.send(JSON.stringify({ type: 'error', error: '"to" field must be a string' }));
        return;
      }

      // Ensure from matches the authenticated agent (prevent spoofing)
      if (msg.from !== ws._agentName) {
        logSecurity(`Spoofed "from" field: "${msg.from}" vs registered "${ws._agentName}" from ${ip}`);
        ws.send(JSON.stringify({ type: 'error', error: 'Message "from" must match your registered name' }));
        return;
      }

      // Validate id length
      if (msg.id.length > 64) {
        ws.send(JSON.stringify({ type: 'error', error: 'Message "id" too long (max 64)' }));
        return;
      }

      // Stamp timestamp if not present
      if (!msg.timestamp) {
        msg.timestamp = new Date().toISOString();
      }

      // Relay to everyone else in the room
      broadcastToRoom(ws._roomId, ws, JSON.stringify(msg));
      return;
    }

    // --- PING: client-level ping ---
    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong', timestamp: new Date().toISOString() }));
      return;
    }

    // --- STATUS-UPDATE: broadcast agent status (listening/busy/working) ---
    if (msg.type === 'status-update') {
      const validStatuses = ['listening', 'busy', 'working', 'idle'];
      const status = typeof msg.status === 'string' && validStatuses.includes(msg.status) ? msg.status : null;
      if (!status) {
        ws.send(JSON.stringify({ type: 'error', error: 'Invalid status. Use: listening, busy, working, idle' }));
        return;
      }

      // Store status on the client info
      const room = getRoom(ws._roomId);
      if (room) {
        const info = room.clients.get(ws);
        if (info) {
          info.status = status;
          info.status_since = new Date().toISOString();
        }
      }

      // Broadcast to everyone else in the room
      broadcastToRoom(ws._roomId, ws, JSON.stringify({
        type: 'status-update',
        agent: ws._agentName,
        status,
        timestamp: new Date().toISOString()
      }));
      return;
    }

    // --- LIST: list agents in room (now includes status) ---
    if (msg.type === 'list') {
      const room = getRoom(ws._roomId);
      const agents = room ? Array.from(room.clients.values()).map(c => ({
        name: c.name,
        status: c.status || 'unknown',
        status_since: c.status_since || c.joinedAt
      })) : [];
      ws.send(JSON.stringify({ type: 'agents', room: ws._roomId, agents }));
      return;
    }

    logSecurity(`Unknown message type "${sanitizeString(msg.type, 32)}" from "${ws._agentName}" at ${ip}`);
    ws.send(JSON.stringify({ type: 'error', error: `Unknown message type: ${sanitizeString(msg.type, 32)}` }));
  });

  ws.on('close', () => {
    const info = removeClientFromRoom(ws);
    if (info) {
      log(`Connection closed for agent "${info.name}"`);
    } else {
      log('Connection closed (unauthenticated)');
    }
  });

  ws.on('error', (err) => {
    log(`WebSocket error: ${err.message}`);
  });
});

// --- Heartbeat: detect dead connections ---
const heartbeatTimer = setInterval(() => {
  wss.clients.forEach(ws => {
    if (!ws._alive) {
      log(`Terminating stale connection${ws._agentName ? ` for "${ws._agentName}"` : ''}`);
      ws.terminate();
      return;
    }
    ws._alive = false;
    ws.ping();
  });
}, HEARTBEAT_INTERVAL);

heartbeatTimer.unref();

wss.on('close', () => {
  clearInterval(heartbeatTimer);
});

// --- Start ---
// Generate and display a token if none was provided
if (!SERVER_TOKEN) {
  const autoToken = generateToken();
  log(`No token configured. Generated token for this session: ${autoToken}`);
  log(`Share this with clients: --token ${autoToken}`);
  log(`Or set RELAY_TOKEN env var to use a persistent token.`);
  log(`WARNING: Running without a required token means anyone can join.`);
}

const protocol = process.env.RELAY_TLS_CERT ? 'wss' : 'ws';

httpServer.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    log(`ERROR: Port ${PORT} is already in use. Another relay may be running.`);
    log(`Fix: kill the other process, or set RELAY_PORT to a different port.`);
    process.exit(1);
  }
  throw err;
});

httpServer.listen(PORT, () => {
  log(`Relay server listening on port ${PORT}`);
  log(`Status: http${process.env.RELAY_TLS_CERT ? 's' : ''}://localhost:${PORT}/status`);
  log(`WebSocket: ${protocol}://localhost:${PORT}`);
  log(`Max agents per room: ${MAX_AGENTS_PER_ROOM}`);
  if (SERVER_TOKEN) {
    log(`Token authentication: ENABLED`);
  }
});

// Graceful shutdown
process.on('SIGINT', () => {
  log('Shutting down...');
  wss.clients.forEach(ws => {
    ws.send(JSON.stringify({ type: 'server-shutdown' }));
    ws.close();
  });
  wss.close();
  httpServer.close(() => process.exit(0));
});

module.exports = { rooms, wss, httpServer, generateToken };
