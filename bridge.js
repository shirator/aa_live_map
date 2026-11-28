/**
 * Optional CLI Bridge for Firefox users (Chrome/Edge can connect directly inside the website).
 * Usage:
 *   node bridge.js --url ws://localhost:3000 --key MINHA-CHAVE
 *   node bridge.js --url wss://seu-site.onrender.com --key MINHA-CHAVE --file "C:\path\to\live_state.lua"
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const WebSocket = require("ws");

function getArg(name, fallback) {
  const idx = process.argv.indexOf(name);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

const serverUrl = getArg("--url", "ws://localhost:3000");
const roomKey = getArg("--key", "");
const defaultFile = path.join(
  os.homedir(),
  "OneDrive",
  "Documents",
  "AAClassic",
  "Addon",
  "aa_live_map",
  "live_state.lua"
);
const altFile = path.join(
  os.homedir(),
  "Documents",
  "AAClassic",
  "Addon",
  "aa_live_map",
  "live_state.lua"
);
const filePath = getArg("--file", fs.existsSync(defaultFile) ? defaultFile : altFile);

if (!roomKey) {
  console.error("Uso: node bridge.js --url ws://localhost:3000 --key SUA-CHAVE [--file caminho/live_state.lua]");
  process.exit(1);
}

function parseLuaTable(src) {
  let i = 0;
  const len = src.length;
  function skipWs() {
    while (i < len) {
      const c = src[i];
      if (c === " " || c === "\t" || c === "\r" || c === "\n") { i++; continue; }
      if (c === "-" && src[i + 1] === "-") {
        while (i < len && src[i] !== "\n") i++;
        continue;
      }
      break;
    }
  }
  function parseString() {
    const q = src[i++];
    let out = "";
    while (i < len && src[i] !== q) {
      if (src[i] === "\\") {
        i++;
        const e = src[i++];
        if (e === "n") out += "\n";
        else if (e === "t") out += "\t";
        else if (e === "r") out += "\r";
        else out += e;
      } else {
        out += src[i++];
      }
    }
    i++;
    return out;
  }
  function parseNumber() {
    let start = i;
    if (src[i] === "-") i++;
    while (i < len && /[0-9.eE+\-]/.test(src[i])) i++;
    return Number(src.slice(start, i));
  }
  function parseIdent() {
    let start = i;
    while (i < len && /[a-zA-Z0-9_]/.test(src[i])) i++;
    return src.slice(start, i);
  }
  function parseValue() {
    skipWs();
    if (i >= len) return null;
    const c = src[i];
    if (c === "{") return parseTable();
    if (c === '"' || c === "'") return parseString();
    if (c === "-" || (c >= "0" && c <= "9")) return parseNumber();
    const id = parseIdent();
    if (id === "true") return true;
    if (id === "false") return false;
    if (id === "nil") return null;
    return id;
  }
  function parseTable() {
    i++; // {
    const obj = {};
    const arr = [];
    let hasNamed = false;
    while (i < len) {
      skipWs();
      if (src[i] === "}") { i++; break; }
      let key = null;
      if (src[i] === "[") {
        i++;
        key = parseValue();
        skipWs();
        if (src[i] === "]") i++;
        skipWs();
        if (src[i] === "=") i++;
        const val = parseValue();
        if (typeof key === "number") arr[key - 1] = val;
        else { obj[String(key)] = val; hasNamed = true; }
      } else {
        const save = i;
        const id = parseIdent();
        skipWs();
        if (id && src[i] === "=") {
          i++;
          obj[id] = parseValue();
          hasNamed = true;
        } else {
          i = save;
          arr.push(parseValue());
        }
      }
      skipWs();
      if (src[i] === "," || src[i] === ";") i++;
    }
    return hasNamed ? obj : arr;
  }

  skipWs();
  if (src.startsWith("return", i)) {
    i += 6;
  }
  return parseValue();
}

let ws;
let lastText = "";

function connect() {
  console.log(`[Bridge] Conectando em ${serverUrl} (sala: ${roomKey})...`);
  ws = new WebSocket(serverUrl);
  ws.on("open", () => {
    console.log(`[Bridge] Conectado! Monitorando: ${filePath}`);
    ws.send(JSON.stringify({ type: "join", roomKey }));
    lastText = "";
  });
  ws.on("close", () => {
    console.log("[Bridge] Desconectado. Reconectando em 3s...");
    setTimeout(connect, 3000);
  });
  ws.on("error", (err) => {
    console.error("[Bridge] Erro:", err.message);
  });
}

setInterval(() => {
  if (!ws || ws.readyState !== 1) return;
  if (!fs.existsSync(filePath)) return;
  try {
    const txt = fs.readFileSync(filePath, "utf8");
    if (!txt || txt === lastText) return;
    const parsed = parseLuaTable(txt);
    if (parsed && parsed.player) {
      lastText = txt;
      ws.send(JSON.stringify({
        type: "state",
        player: parsed.player,
        treasureMaps: Array.isArray(parsed.treasureMaps) ? parsed.treasureMaps : [],
      }));
    }
  } catch {
    // ignore partial write
  }
}, 500);

connect();
