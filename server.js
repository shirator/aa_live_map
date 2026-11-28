const http = require("http");
const path = require("path");
const crypto = require("crypto");
const express = require("express");
const { WebSocketServer } = require("ws");

const PORT = Number(process.env.PORT) || 3000;
const STALE_MS = 30_000;
const PING_TTL_MS = 20_000;
const AFK_IDLE_SEC = 180; // 3 minutes without moving => AFK

const app = express();
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1d" }));

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, rooms: rooms.size, uptimeSec: Math.floor(process.uptime()) });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

// rooms: Map<roomKey, { peers: Map<peerId, { ws, id, color, player, treasureMaps, lastSeen }>, pings: Array }>
const rooms = new Map();

const PALETTE = [
  "#38bdf8", // sky
  "#34d399", // emerald
  "#f472b6", // pink
  "#fbbf24", // amber
  "#a78bfa", // violet
  "#fb7185", // rose
  "#2dd4bf", // teal
  "#f97316", // orange
];

function sanitizeRoomKey(raw) {
  return String(raw || "")
    .trim()
    .slice(0, 48)
    .replace(/[^a-zA-Z0-9_\-]/g, "");
}

function getOrCreateRoom(key) {
  let room = rooms.get(key);
  if (!room) {
    room = { peers: new Map(), pings: [] };
    rooms.set(key, room);
  }
  return room;
}

function broadcastRoom(key) {
  const room = rooms.get(key);
  if (!room) return;

  const now = Date.now();
  room.pings = room.pings.filter((p) => now - p.ts < PING_TTL_MS);

  const players = [];
  for (const [peerId, peer] of room.peers.entries()) {
    if (peer.player && now - peer.lastSeen <= STALE_MS) {
      const idleSec = peer.lastMovedAt ? Math.max(0, Math.floor((now - peer.lastMovedAt) / 1000)) : 0;
      const isAfk = Boolean(peer.player.afk) || idleSec >= AFK_IDLE_SEC;
      players.push({
        peerId,
        color: peer.color,
        player: { ...peer.player, afk: isAfk, idleSec },
        treasureMaps: Array.isArray(peer.treasureMaps) ? peer.treasureMaps : [],
        lastSeen: peer.lastSeen,
      });
    }
  }

  const payload = JSON.stringify({
    type: "room_snapshot",
    roomKey: key,
    serverTime: now,
    onlineCount: room.peers.size,
    players,
    pings: room.pings,
  });

  for (const peer of room.peers.values()) {
    if (peer.ws.readyState === 1) {
      peer.ws.send(payload);
    }
  }
}

function removePeer(ws) {
  const key = ws._roomKey;
  const peerId = ws._peerId;
  if (!key || !peerId) return;

  const room = rooms.get(key);
  if (!room) return;

  room.peers.delete(peerId);
  if (room.peers.size === 0) {
    rooms.delete(key);
  } else {
    broadcastRoom(key);
  }
}

wss.on("connection", (ws) => {
  const peerId = crypto.randomBytes(6).toString("hex");
  ws._peerId = peerId;
  ws._roomKey = null;

  ws.send(JSON.stringify({ type: "welcome", peerId }));

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "join") {
      const nextKey = sanitizeRoomKey(msg.roomKey);
      if (!nextKey || nextKey.length < 3) {
        ws.send(JSON.stringify({ type: "error", message: "Chave da sala precisa ter pelo menos 3 caracteres." }));
        return;
      }

      if (ws._roomKey && ws._roomKey !== nextKey) {
        removePeer(ws);
      }

      ws._roomKey = nextKey;
      const room = getOrCreateRoom(nextKey);
      const color = PALETTE[room.peers.size % PALETTE.length];
      room.peers.set(peerId, {
        ws,
        id: peerId,
        color,
        player: null,
        treasureMaps: [],
        lastSeen: Date.now(),
      });

      ws.send(JSON.stringify({ type: "joined", roomKey: nextKey, peerId, color }));
      broadcastRoom(nextKey);
      return;
    }

    if (!ws._roomKey) return;
    const room = rooms.get(ws._roomKey);
    if (!room) return;
    const peer = room.peers.get(peerId);
    if (!peer) return;

    if (msg.type === "state") {
      const p = msg.player;
      if (p && typeof p === "object" && Number.isFinite(Number(p.worldX)) && Number.isFinite(Number(p.worldY))) {
        const nextX = Number(p.worldX);
        const nextY = Number(p.worldY);
        const prev = peer.player;
        if (!prev || Math.hypot(nextX - prev.worldX, nextY - prev.worldY) >= 2) {
          peer.lastMovedAt = Date.now();
        }
        peer.player = {
          name: String(p.name || "Unknown").slice(0, 32),
          faction: String(p.faction || "").slice(0, 32),
          zoneId: Number(p.zoneId) || 0,
          hpPct: Math.max(0, Math.min(100, Number(p.hpPct) || 0)),
          worldX: nextX,
          worldY: nextY,
          sextant: String(p.sextant || "").slice(0, 48),
          afk: Boolean(p.afk),
        };
      }

      if (Array.isArray(msg.treasureMaps)) {
        peer.treasureMaps = msg.treasureMaps.slice(0, 100).map((m) => ({
          slot: Number(m.slot) || 0,
          name: String(m.name || "Treasure Map").slice(0, 48),
          kind: String(m.kind || "coords").slice(0, 16),
          itemType: Number(m.itemType) || 0,
          grade: Number(m.grade) || 0,
          worldX: Number(m.worldX) || 0,
          worldY: Number(m.worldY) || 0,
          sextant: String(m.sextant || "").slice(0, 48),
        }));
      }

      peer.lastSeen = Date.now();
      broadcastRoom(ws._roomKey);
      return;
    }

    if (msg.type === "ping") {
      const wx = Number(msg.worldX);
      const wy = Number(msg.worldY);
      if (!Number.isFinite(wx) || !Number.isFinite(wy)) return;
      room.pings.push({
        id: crypto.randomBytes(4).toString("hex"),
        author: peer.player ? peer.player.name : String(msg.author || "Amigo").slice(0, 24),
        color: peer.color,
        label: String(msg.label || "Ping").slice(0, 32),
        worldX: wx,
        worldY: wy,
        sextant: String(msg.sextant || "").slice(0, 48),
        ts: Date.now(),
      });
      if (room.pings.length > 20) room.pings.shift();
      broadcastRoom(ws._roomKey);
    }
  });

  ws.on("close", () => {
    removePeer(ws);
  });
});

// Periodic stale cleanup
setInterval(() => {
  const now = Date.now();
  for (const [key, room] of rooms.entries()) {
    let changed = false;
    for (const peer of room.peers.values()) {
      if (peer.player && now - peer.lastSeen > STALE_MS) {
        peer.player = null;
        peer.treasureMaps = [];
        changed = true;
      }
    }
    const prevPings = room.pings.length;
    room.pings = room.pings.filter((p) => now - p.ts < PING_TTL_MS);
    if (changed || room.pings.length !== prevPings) {
      broadcastRoom(key);
    }
  }
}, 5000);

server.listen(PORT, () => {
  console.log(`[AA Live Map] Server running at http://localhost:${PORT}`);
});
