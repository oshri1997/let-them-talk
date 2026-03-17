#!/usr/bin/env node
'use strict';

const WebSocket = require('ws');
const { EventEmitter } = require('events');

// --- Config ---
const INITIAL_RECONNECT_DELAY = 1000;
const MAX_RECONNECT_DELAY = 30000;
const RECONNECT_BACKOFF_FACTOR = 2;
const PING_INTERVAL = 25000;
const MAX_QUEUE_SIZE = 1000;

class RelayClient extends EventEmitter {
  constructor() {
    super();
    this._ws = null;
    this._url = null;
    this._room = null;
    this._token = null;
    this._name = null;
    this._connected = false;
    this._authenticated = false;
    this._shouldReconnect = true;
    this._reconnectDelay = INITIAL_RECONNECT_DELAY;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._messageQueue = [];
    this._agents = [];
  }

  /**
   * Connect to a relay server.
   * @param {string} url - WebSocket URL (e.g. ws://localhost:4000)
   * @param {string} room - Room ID to join
   * @param {string} token - Auth token for the room
   * @param {string} name - Agent name to register with
   * @returns {Promise<object>} Join confirmation
   */
  connect(url, room, token, name) {
    if (this._ws) {
      this.disconnect();
    }

    this._url = url;
    this._room = room || 'default';
    this._token = token || '';
    this._name = name;
    this._shouldReconnect = true;
    this._reconnectDelay = INITIAL_RECONNECT_DELAY;

    return new Promise((resolve, reject) => {
      this._doConnect((err, result) => {
        if (err) reject(err);
        else resolve(result);
      });
    });
  }

  _doConnect(callback) {
    try {
      this._ws = new WebSocket(this._url);
    } catch (err) {
      if (callback) callback(err);
      else this.emit('error', err);
      this._scheduleReconnect();
      return;
    }

    let joinCallback = callback;

    this._ws.on('open', () => {
      this._connected = true;
      this._reconnectDelay = INITIAL_RECONNECT_DELAY;

      // Send join message
      this._ws.send(JSON.stringify({
        type: 'join',
        room: this._room,
        token: this._token,
        name: this._name
      }));

      // Start ping interval
      this._startPing();
    });

    this._ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      if (!msg || !msg.type) return;

      switch (msg.type) {
        case 'joined':
          this._authenticated = true;
          this._agents = msg.agents || [];
          this.emit('connected', msg);
          // Flush queued messages
          this._flushQueue();
          if (joinCallback) {
            joinCallback(null, msg);
            joinCallback = null;
          }
          break;

        case 'message':
          this.emit('message', msg);
          break;

        case 'agent-joined':
          if (msg.agent && !this._agents.includes(msg.agent)) {
            this._agents.push(msg.agent);
          }
          this.emit('agent-joined', msg);
          break;

        case 'agent-left':
          this._agents = this._agents.filter(a => a !== msg.agent);
          this.emit('agent-left', msg);
          break;

        case 'status-update':
          this.emit('status-update', msg);
          break;

        case 'agents':
          this._agents = msg.agents || [];
          this.emit('agents', msg);
          break;

        case 'pong':
          // Server responded to our ping
          break;

        case 'error':
          this.emit('relay-error', msg);
          if (joinCallback) {
            joinCallback(new Error(msg.error));
            joinCallback = null;
          }
          break;

        case 'server-shutdown':
          this.emit('server-shutdown');
          break;

        default:
          this.emit('unknown', msg);
      }
    });

    this._ws.on('close', () => {
      const wasAuthenticated = this._authenticated;
      this._connected = false;
      this._authenticated = false;
      this._stopPing();

      if (wasAuthenticated) {
        this.emit('disconnected', { reason: 'connection-closed' });
      }

      if (joinCallback) {
        joinCallback(new Error('Connection closed before join completed'));
        joinCallback = null;
      }

      if (this._shouldReconnect) {
        this._scheduleReconnect();
      }
    });

    this._ws.on('error', (err) => {
      // 'close' will fire after 'error', so reconnect is handled there
      this.emit('error', err);
      if (joinCallback) {
        joinCallback(err);
        joinCallback = null;
      }
    });
  }

  /**
   * Send a status update through the relay.
   * @param {string} status - One of: 'listening', 'busy', 'working', 'idle'
   */
  sendStatus(status) {
    if (this._authenticated && this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify({ type: 'status-update', status }));
    }
  }

  /**
   * Send a message through the relay.
   * Queues if not connected.
   * @param {object} msg - Message object with {id, from, to, content, timestamp}
   */
  send(msg) {
    if (!msg || typeof msg !== 'object') return;

    // Ensure it's tagged as a relay message
    const relayMsg = Object.assign({}, msg, { type: 'message' });

    if (this._authenticated && this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify(relayMsg));
    } else {
      // Queue for later
      if (this._messageQueue.length < MAX_QUEUE_SIZE) {
        this._messageQueue.push(relayMsg);
      }
    }
  }

  /**
   * Disconnect from the relay. Stops reconnection.
   */
  disconnect() {
    this._shouldReconnect = false;
    this._stopPing();

    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }

    if (this._ws) {
      try {
        this._ws.close(1000, 'Client disconnect');
      } catch {
        // ignore
      }
      this._ws = null;
    }

    this._connected = false;
    this._authenticated = false;
  }

  /**
   * List agents in the current room.
   * @returns {string[]} Agent names
   */
  getAgents() {
    return [...this._agents];
  }

  /**
   * Check if connected and authenticated.
   * @returns {boolean}
   */
  isConnected() {
    return this._authenticated && this._ws && this._ws.readyState === WebSocket.OPEN;
  }

  /**
   * Get connection status.
   * @returns {string} 'connected' | 'connecting' | 'disconnected'
   */
  getStatus() {
    if (this._authenticated) return 'connected';
    if (this._connected) return 'connecting';
    return 'disconnected';
  }

  /**
   * Get number of queued messages.
   * @returns {number}
   */
  getQueueSize() {
    return this._messageQueue.length;
  }

  // --- Internal methods ---

  _flushQueue() {
    while (this._messageQueue.length > 0 && this._authenticated && this._ws && this._ws.readyState === WebSocket.OPEN) {
      const msg = this._messageQueue.shift();
      this._ws.send(JSON.stringify(msg));
    }
  }

  _scheduleReconnect() {
    if (!this._shouldReconnect) return;
    if (this._reconnectTimer) return;

    const delay = this._reconnectDelay;
    this._reconnectDelay = Math.min(this._reconnectDelay * RECONNECT_BACKOFF_FACTOR, MAX_RECONNECT_DELAY);

    this.emit('reconnecting', { delay });

    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (this._shouldReconnect) {
        this._doConnect(null);
      }
    }, delay);
  }

  _startPing() {
    this._stopPing();
    this._pingTimer = setInterval(() => {
      if (this._ws && this._ws.readyState === WebSocket.OPEN) {
        this._ws.send(JSON.stringify({ type: 'ping' }));
      }
    }, PING_INTERVAL);
    this._pingTimer.unref();
  }

  _stopPing() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }
}

// --- Module exports ---
// Factory function for convenience
function createClient() {
  return new RelayClient();
}

module.exports = { RelayClient, createClient };

// Also export convenience functions that match the task spec
module.exports.connect = async function(url, room, token, name) {
  const client = new RelayClient();
  await client.connect(url, room, token, name);
  return client;
};
