(() => {
  const COORD_COEF = 0.00097657363894522145695357130138029;
  const WORLD_MAX = 32768;

  // Mathematically exact 1:1 world mapping (0..32768 world units == 0..256 CRS.Simple units).
  // Generated directly from compact.sqlite3 zone_groups (x, y, w, h) — zero distortion everywhere!
  const CAL_STORAGE_KEY = "aa_live_map_cal_v9";
  const DEFAULT_CAL = { offsetX: 0, offsetY: 0, scaleX: 256, scaleY: 256 };
  let cal = loadCalibration();

  const FIREBASE_DB_URL = "https://aa-live-map-default-rtdb.firebaseio.com";
  const STALE_MS = 45_000;
  const PING_TTL_MS = 20_000;
  const AFK_IDLE_SEC = 180;
  const PALETTE = ["#38bdf8", "#34d399", "#f472b6", "#fbbf24", "#a78bfa", "#fb7185", "#2dd4bf", "#f97316"];

  let zonesMap = {};
  let fbDb = null;
  let roomRef = null;
  let myPlayerRef = null;
  let myPeerId = localStorage.getItem("aa_live_map_peer_id") || ("p_" + Math.random().toString(36).slice(2, 10));
  localStorage.setItem("aa_live_map_peer_id", myPeerId);
  let myColor = PALETTE[Math.abs(hashStr(myPeerId)) % PALETTE.length];
  let currentRoomKey = "";
  let fileHandle = null;
  let filePollTimer = null;
  let lastFileContent = "";
  let lastLocalState = null;
  let lastMovedAt = Date.now();
  let lastMovedCoords = null;
  let demoTimer = null;
  let demoAngle = 0;
  let calibrating = false;
  let calPoint1 = null;
  let latestSnapshot = { players: [], pings: [] };

  function hashStr(s) {
    let h = 0;
    for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
    return h;
  }

  if (window.firebase && FIREBASE_DB_URL) {
    try {
      if (!firebase.apps.length) {
        firebase.initializeApp({ databaseURL: FIREBASE_DB_URL });
      }
      fbDb = firebase.database();
    } catch (e) {
      console.error("Firebase init failed:", e);
    }
  }

  // DOM refs
  const wsBadge = document.getElementById("wsBadge");
  const roomKeyInput = document.getElementById("roomKeyInput");
  const joinBtn = document.getElementById("joinBtn");
  const genKeyBtn = document.getElementById("genKeyBtn");
  const copyLinkBtn = document.getElementById("copyLinkBtn");
  const roomInfo = document.getElementById("roomInfo");
  const linkFileBtn = document.getElementById("linkFileBtn");
  const demoBtn = document.getElementById("demoBtn");
  const calibrateBtn = document.getElementById("calibrateBtn");
  const calibrateBanner = document.getElementById("calibrateBanner");
  const calibrateText = document.getElementById("calibrateText");
  const copyCalBtn = document.getElementById("copyCalBtn");
  const resetCalBtn = document.getElementById("resetCalBtn");
  const cancelCalBtn = document.getElementById("cancelCalBtn");
  const gameStatus = document.getElementById("gameStatus");
  const toggleMyMaps = document.getElementById("toggleMyMaps");
  const toggleFriendMaps = document.getElementById("toggleFriendMaps");
  const toggleMapLines = document.getElementById("toggleMapLines");
  const toggleFollowMe = document.getElementById("toggleFollowMe");
  const playersList = document.getElementById("playersList");
  const mapsList = document.getElementById("mapsList");
  const playerCount = document.getElementById("playerCount");
  const mapsCount = document.getElementById("mapsCount");
  const cursorCoords = document.getElementById("cursorCoords");

  function loadCalibration() {
    try {
      const raw = localStorage.getItem(CAL_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Number.isFinite(parsed.scaleX) && Number.isFinite(parsed.scaleY)) {
          return { ...DEFAULT_CAL, ...parsed };
        }
      }
    } catch {}
    return { ...DEFAULT_CAL };
  }

  function saveCalibration() {
    localStorage.setItem(CAL_STORAGE_KEY, JSON.stringify(cal));
  }

  // Coordinate conversions
  function worldToLatLng(worldX, worldY) {
    const lng = cal.offsetX + (worldX / WORLD_MAX) * cal.scaleX;
    const lat = cal.offsetY + (worldY / WORLD_MAX) * cal.scaleY;
    return [lat, lng];
  }

  function latLngToWorld(lat, lng) {
    const worldX = ((lng - cal.offsetX) / cal.scaleX) * WORLD_MAX;
    const worldY = ((lat - cal.offsetY) / cal.scaleY) * WORLD_MAX;
    return { worldX: Math.round(worldX), worldY: Math.round(worldY) };
  }

  function worldToSextant(worldX, worldY) {
    const lonVal = worldX * COORD_COEF - 21.0;
    const latVal = worldY * COORD_COEF - 28.0;
    const lonDir = lonVal < 0 ? "W" : "E";
    const latDir = latVal < 0 ? "S" : "N";
    const absLon = Math.abs(lonVal);
    const absLat = Math.abs(latVal);
    const lonDeg = Math.floor(absLon);
    const lonMin = Math.floor((absLon - lonDeg) * 60);
    const lonSec = Math.floor(((absLon - lonDeg) * 60 - lonMin) * 60);
    const latDeg = Math.floor(absLat);
    const latMin = Math.floor((absLat - latDeg) * 60);
    const latSec = Math.floor(((absLat - latDeg) * 60 - latMin) * 60);
    return `${lonDir} ${lonDeg}°${lonMin}'${lonSec}", ${latDir} ${latDeg}°${latMin}'${latSec}"`;
  }

  // =========================================================
  // Leaflet Map (CRS.Simple + Local 8K Tiles /map/{z}/{x}/{y}.jpg)
  // =========================================================
  const TRANSPARENT_TILE =
    "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

  const ArcheAgeTileLayer = L.TileLayer.extend({
    getTileUrl(coords) {
      const z = coords.z;
      const maxTile = Math.pow(2, z);
      const tmsY = -1 - coords.y;
      if (coords.x < 0 || coords.x >= maxTile || tmsY < 0 || tmsY >= maxTile) {
        return TRANSPARENT_TILE;
      }
      return `/map/${z}/${coords.x}/${tmsY}.jpg`;
    },
  });

  const map = L.map("map", {
    crs: L.CRS.Simple,
    minZoom: 1,
    maxZoom: 6,
    zoom: 2,
    center: [110, 128],
    maxBounds: [[-10, -10], [266, 266]],
    maxBoundsViscosity: 0.85,
  });

  new ArcheAgeTileLayer("", {
    minZoom: 1,
    maxZoom: 6,
    maxNativeZoom: 5,
    tileSize: 256,
    noWrap: true,
    errorTileUrl: TRANSPARENT_TILE,
  }).addTo(map);

  const playerLayer = L.layerGroup().addTo(map);
  const treasureLayer = L.layerGroup().addTo(map);
  const lineLayer = L.layerGroup().addTo(map);
  const pingLayer = L.layerGroup().addTo(map);

  function renderAuroriaOverlays() {}

  map.on("mousemove", (e) => {
    const { worldX, worldY } = latLngToWorld(e.latlng.lat, e.latlng.lng);
    const sex = worldToSextant(worldX, worldY);
    cursorCoords.textContent = `Sextante: ${sex}  |  X: ${worldX}, Y: ${worldY}  |  Shift+Clique = Ping`;
  });

  map.on("click", (e) => {
    if (calibrating) {
      const myEntry = getMyEntry();
      if (!myEntry || !myEntry.player) {
        alert("Conecte ao jogo primeiro para calibrar com sua posição atual.");
        return;
      }
      const p = myEntry.player;
      if (!calPoint1) {
        // Point 1: immediately snap offset AND save Point 1 for optional Point 2 scale calibration
        calPoint1 = { worldX: p.worldX, worldY: p.worldY, lat: e.latlng.lat, lng: e.latlng.lng };
        cal.offsetX = e.latlng.lng - (p.worldX / WORLD_MAX) * cal.scaleX;
        cal.offsetY = e.latlng.lat - (p.worldY / WORLD_MAX) * cal.scaleY;
        saveCalibration();
        renderSnapshot();
        calibrateText.innerHTML =
          "<strong>Ponto 1 salvo!</strong> Agora dê teleporte para um local bem longe (ex: Auroria ou Marianople) e clique onde você apareceu para calibrar a escala 100% (ou clique em Cancelar se já estiver bom).";
      } else {
        // Point 2: solve exact linear scale + offset from both points!
        const dxW = p.worldX - calPoint1.worldX;
        const dyW = p.worldY - calPoint1.worldY;
        if (Math.abs(dxW) < 2000 || Math.abs(dyW) < 2000) {
          alert("Os 2 pontos precisam estar bem distantes no X e no Y (ex: Austera e Auroria/Diamond Shores) para calcular a escala exata!");
          return;
        }
        cal.scaleX = ((e.latlng.lng - calPoint1.lng) * WORLD_MAX) / dxW;
        cal.scaleY = ((e.latlng.lat - calPoint1.lat) * WORLD_MAX) / dyW;
        cal.offsetX = calPoint1.lng - (calPoint1.worldX / WORLD_MAX) * cal.scaleX;
        cal.offsetY = calPoint1.lat - (calPoint1.worldY / WORLD_MAX) * cal.scaleY;
        saveCalibration();
        calPoint1 = null;
        renderSnapshot();
        calibrateText.innerHTML =
          `<strong>Calibração 2 Pontos concluída!</strong> Clique em <b>Copiar Calibração</b> para mandar os valores exatos. ` +
          `(${cal.offsetX.toFixed(2)}, ${cal.offsetY.toFixed(2)}, ${cal.scaleX.toFixed(2)}, ${cal.scaleY.toFixed(2)})`;
      }
      return;
    }

    if (e.originalEvent && e.originalEvent.shiftKey && fbDb && currentRoomKey) {
      const { worldX, worldY } = latLngToWorld(e.latlng.lat, e.latlng.lng);
      const sextant = worldToSextant(worldX, worldY);
      const myEntry = getMyEntry();
      const author = myEntry && myEntry.player ? myEntry.player.name : "Amigo";
      const pingRef = fbDb.ref(`rooms/${currentRoomKey}/pings`).push();
      pingRef.set({
        author,
        color: myColor,
        label: "Ping",
        worldX,
        worldY,
        sextant,
        ts: Date.now(),
      });
      setTimeout(() => { pingRef.remove().catch(() => {}); }, PING_TTL_MS + 2000);
    }
  });

  function setCalibrating(on) {
    calibrating = on;
    if (!on) calPoint1 = null;
    if (on && calibrateText) {
      calibrateText.innerHTML =
        "<strong>Calibração (Ponto 1/2):</strong> dê zoom e clique no mapa exatamente onde seu personagem está agora.";
    }
    calibrateBanner.classList.toggle("hidden", !on);
    document.getElementById("map").style.cursor = on ? "crosshair" : "";
  }

  // Load zones.json for readable zone names
  fetch("data/zones.json")
    .then((r) => (r.ok ? r.json() : {}))
    .then((data) => {
      zonesMap = data || {};
      renderSnapshot();
    })
    .catch(() => {});

  // =========================================================
  // Lua Table Parser (parses api.File:Write live_state.lua)
  // =========================================================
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
      const start = i;
      if (src[i] === "-") i++;
      while (i < len && /[0-9.eE+\-]/.test(src[i])) i++;
      return Number(src.slice(start, i));
    }
    function parseIdent() {
      const start = i;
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
        if (src[i] === "[") {
          i++;
          const key = parseValue();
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
    if (src.startsWith("return", i)) i += 6;
    return parseValue();
  }

  // =========================================================
  // Firebase Realtime Database Room Sync (24/7 Serverless)
  // =========================================================
  function connectRoom(roomKey) {
    const cleanKey = String(roomKey || "").trim().replace(/[^a-zA-Z0-9_\-]/g, "");
    if (cleanKey.length < 3) {
      roomInfo.textContent = "A chave precisa ter pelo menos 3 caracteres.";
      return;
    }
    if (!fbDb) {
      roomInfo.textContent = "Firebase não carregou. Recarregue a página.";
      return;
    }

    // Leave previous room cleanly
    if (roomRef) {
      roomRef.off();
      if (myPlayerRef) {
        myPlayerRef.remove().catch(() => {});
      }
    }

    currentRoomKey = cleanKey;
    roomKeyInput.value = cleanKey;
    localStorage.setItem("aa_live_map_room", cleanKey);

    const url = new URL(window.location.href);
    url.searchParams.set("key", cleanKey);
    window.history.replaceState({}, "", url.toString());

    wsBadge.textContent = "Conectado";
    wsBadge.className = "badge badge-on";
    roomInfo.textContent = `Na sala "${cleanKey}". Compartilhe o link com amigos!`;

    roomRef = fbDb.ref(`rooms/${cleanKey}`);
    myPlayerRef = fbDb.ref(`rooms/${cleanKey}/players/${myPeerId}`);
    myPlayerRef.onDisconnect().remove();

    roomRef.on("value", (snap) => {
      const val = snap.val() || {};
      const now = Date.now();
      const players = [];
      const rawPlayers = val.players || {};
      for (const [peerId, entry] of Object.entries(rawPlayers)) {
        if (!entry || !entry.player) continue;
        if (now - (entry.lastSeen || 0) > STALE_MS) continue;
        const idleSec = entry.lastMovedAt ? Math.max(0, Math.floor((now - entry.lastMovedAt) / 1000)) : 0;
        const isAfk = Boolean(entry.player.afk) || idleSec >= AFK_IDLE_SEC;
        players.push({
          peerId,
          color: entry.color || "#38bdf8",
          player: { ...entry.player, afk: isAfk, idleSec },
          treasureMaps: Array.isArray(entry.treasureMaps) ? entry.treasureMaps : [],
          lastSeen: entry.lastSeen || now,
        });
      }

      const pings = [];
      const rawPings = val.pings || {};
      for (const [id, p] of Object.entries(rawPings)) {
        if (p && now - (p.ts || 0) < PING_TTL_MS) {
          pings.push({ id, ...p });
        }
      }

      latestSnapshot = { players, pings };
      renderSnapshot();
    }, (err) => {
      wsBadge.textContent = "Erro";
      wsBadge.className = "badge badge-off";
      roomInfo.textContent = "Erro Firebase: " + (err && err.message ? err.message : "sem permissão");
    });

    if (lastLocalState) pushStateToServer(lastLocalState);
  }

  function pushStateToServer(state) {
    lastLocalState = state;
    const p = state.player;
    if (p && Number.isFinite(Number(p.worldX)) && Number.isFinite(Number(p.worldY))) {
      const wx = Number(p.worldX);
      const wy = Number(p.worldY);
      if (!lastMovedCoords || Math.hypot(wx - lastMovedCoords.x, wy - lastMovedCoords.y) >= 2) {
        lastMovedAt = Date.now();
        lastMovedCoords = { x: wx, y: wy };
      }
    }

    if (myPlayerRef && currentRoomKey) {
      myPlayerRef.set({
        color: myColor,
        player: state.player,
        treasureMaps: state.treasureMaps || [],
        lastSeen: Date.now(),
        lastMovedAt,
      }).catch(() => {});
    } else {
      const idleSec = Math.max(0, Math.floor((Date.now() - lastMovedAt) / 1000));
      latestSnapshot = {
        players: [{
          peerId: myPeerId,
          color: myColor,
          player: { ...state.player, afk: Boolean(state.player.afk) || idleSec >= AFK_IDLE_SEC, idleSec },
          treasureMaps: state.treasureMaps || [],
          lastSeen: Date.now(),
        }],
        pings: latestSnapshot.pings || [],
      };
      renderSnapshot();
    }
  }

  // Keep AFK timers & ping expiration fresh every 5s
  setInterval(() => {
    if (latestSnapshot.players.length > 0 || latestSnapshot.pings.length > 0) {
      renderSnapshot();
    }
  }, 5000);

  // Heartbeat keep-alive while connected so Firebase never marks stationary player stale
  setInterval(() => {
    if (lastLocalState && myPlayerRef && currentRoomKey) {
      myPlayerRef.update({ lastSeen: Date.now() }).catch(() => {});
    }
  }, 15000);

  // =========================================================
  // File System Access API + IndexedDB Handle Persistence (Chrome / Edge)
  // =========================================================
  const IDB_NAME = "aa_live_map_db";
  const IDB_STORE = "handles";

  function openHandleDb() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveFileHandle(handle) {
    try {
      const db = await openHandleDb();
      if (!db) return;
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put(handle, "live_state");
    } catch {}
  }

  async function loadSavedFileHandle() {
    try {
      const db = await openHandleDb();
      if (!db) return null;
      return await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get("live_state");
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      });
    } catch {
      return null;
    }
  }

  async function startPollingHandle(handle) {
    fileHandle = handle;
    stopDemo();
    lastFileContent = "";
    if (filePollTimer) clearInterval(filePollTimer);
    await pollFileOnce();
    filePollTimer = setInterval(pollFileOnce, 500);
    linkFileBtn.textContent = "Conectado ao Jogo (Trocar arquivo)";
  }

  async function tryRestoreSavedHandle() {
    if (!window.showOpenFilePicker) return;
    const saved = await loadSavedFileHandle();
    if (!saved) return;
    fileHandle = saved;
    try {
      if (saved.queryPermission && (await saved.queryPermission({ mode: "read" })) === "granted") {
        await startPollingHandle(saved);
        return;
      }
    } catch {}
    linkFileBtn.textContent = "Reconectar ao Jogo (1 clique)";
    gameStatus.textContent = "Arquivo salvo! Clique acima para reconectar instantaneamente.";
  }

  async function linkGameFile() {
    if (!window.showOpenFilePicker) {
      gameStatus.innerHTML =
        'Seu navegador não suporta leitura direta de arquivo. Use <b>Chrome/Edge</b> ou rode <code>node bridge.js --key ' +
        (currentRoomKey || "SUA-CHAVE") + "</code>.";
      return;
    }
    try {
      // If we already have a remembered handle waiting for permission, re-request in 1 click without file picker!
      if (fileHandle && !filePollTimer && fileHandle.requestPermission) {
        const perm = await fileHandle.requestPermission({ mode: "read" });
        if (perm === "granted") {
          await startPollingHandle(fileHandle);
          return;
        }
      }
      const [handle] = await window.showOpenFilePicker({
        multiple: false,
        types: [{ description: "AA Live Map State", accept: { "text/plain": [".lua"] } }],
      });
      await saveFileHandle(handle);
      await startPollingHandle(handle);
    } catch (err) {
      if (err && err.name !== "AbortError") {
        gameStatus.textContent = "Erro ao abrir arquivo: " + err.message;
      }
    }
  }

  async function pollFileOnce() {
    if (!fileHandle) return;
    try {
      const file = await fileHandle.getFile();
      const text = await file.text();
      if (!text || text === lastFileContent) return;
      const parsed = parseLuaTable(text);
      if (parsed && parsed.player) {
        lastFileContent = text;
        const maps = Array.isArray(parsed.treasureMaps) ? parsed.treasureMaps : [];
        pushStateToServer({ player: parsed.player, treasureMaps: maps });
        const nowStr = new Date().toLocaleTimeString();
        gameStatus.textContent = `Transmitindo: ${parsed.player.name} (${maps.length} mapas) • ${nowStr}`;
      }
    } catch {
      // ignore transient write lock
    }
  }

  // =========================================================
  // Demo Mode (test without launching ArcheAge)
  // =========================================================
  function startDemo() {
    if (demoTimer) { stopDemo(); return; }
    demoBtn.textContent = "Parar Demo";
    gameStatus.textContent = "Modo Demo ativo (simulando você + Treasure Maps).";
    const tick = () => {
      demoAngle += 0.15;
      const wx = Math.round(13800 + Math.cos(demoAngle) * 700);
      const wy = Math.round(12900 + Math.sin(demoAngle) * 700);
      pushStateToServer({
        player: {
          name: "Você (Demo)",
          faction: "Nuia",
          zoneId: 5,
          hpPct: 94,
          worldX: wx,
          worldY: wy,
          sextant: worldToSextant(wx, wy),
        },
        treasureMaps: [
          {
            slot: 12,
            name: "Treasure Map with Coordinates",
            kind: "coords",
            worldX: 15200,
            worldY: 16800,
            sextant: worldToSextant(15200, 16800),
          },
          {
            slot: 19,
            name: "Cleaned Map",
            kind: "cleaned",
            worldX: 19500,
            worldY: 14100,
            sextant: worldToSextant(19500, 14100),
          },
          {
            slot: 24,
            name: "Treasure Map with Coordinates",
            kind: "coords",
            worldX: 11200,
            worldY: 10200,
            sextant: worldToSextant(11200, 10200),
          },
        ],
      });
    };
    tick();
    demoTimer = setInterval(tick, 1000);
  }

  function stopDemo() {
    if (demoTimer) {
      clearInterval(demoTimer);
      demoTimer = null;
      demoBtn.textContent = "Modo Demo";
    }
  }

  function getMyEntry() {
    const players = latestSnapshot.players || [];
    return players.find((p) => p.peerId === myPeerId) || players[0] || null;
  }

  // =========================================================
  // Render Map Markers & Sidebar Lists
  // =========================================================
  function renderSnapshot() {
    playerLayer.clearLayers();
    treasureLayer.clearLayers();
    lineLayer.clearLayers();
    pingLayer.clearLayers();

    const players = latestSnapshot.players || [];
    const pings = latestSnapshot.pings || [];
    const myEntry = getMyEntry();
    const myPlayer = myEntry ? myEntry.player : null;

    // 1. Render Players
    playerCount.textContent = String(players.length);
    if (players.length === 0) {
      playersList.innerHTML = '<div class="empty-msg">Nenhum jogador transmitindo ainda.</div>';
    } else {
      playersList.innerHTML = "";
    }

    const allVisibleMaps = [];

    for (const entry of players) {
      const p = entry.player;
      if (!p) continue;
      const isMe = entry.peerId === myPeerId;
      const pos = worldToLatLng(p.worldX, p.worldY);
      const zoneObj = zonesMap[String(p.zoneId)];
      const zoneName = zoneObj ? zoneObj.name : (p.zoneId ? `Zona #${p.zoneId}` : "Oceano / Mundo");

      const isAfk = Boolean(p.afk);
      const idleMin = p.idleSec ? Math.floor(p.idleSec / 60) : 0;
      const afkLabel = isAfk ? (idleMin >= 1 ? `AFK ${idleMin}m` : "AFK") : "";

      const icon = L.divIcon({
        className: "",
        html: `<div class="player-pin${isAfk ? " is-afk" : ""}">
          <div class="player-dot" style="background:${isAfk ? "#94a3b8" : entry.color}"></div>
          <div class="player-tag">${escapeHtml(p.name)}${isMe ? " ★" : ""}${isAfk ? " [AFK]" : ""}</div>
        </div>`,
        iconSize: [0, 0],
      });

      L.marker(pos, { icon })
        .bindPopup(
          `<strong>${escapeHtml(p.name)}</strong>${isAfk ? ` <span class="afk-pill">${afkLabel}</span>` : ""}<br/>` +
          `Zona: ${escapeHtml(zoneName)}<br/>` +
          `HP: ${p.hpPct}%<br/>` +
          `Sextante: ${escapeHtml(p.sextant || worldToSextant(p.worldX, p.worldY))}`
        )
        .addTo(playerLayer);

      if (isMe && toggleFollowMe.checked) {
        map.panTo(pos, { animate: true, duration: 0.4 });
      }

      // Sidebar card
      const card = document.createElement("div");
      card.className = "list-item" + (isAfk ? " list-item-afk" : "");
      card.innerHTML = `
        <div class="item-top">
          <span><span class="dot" style="background:${isAfk ? "#94a3b8" : entry.color}"></span>${escapeHtml(p.name)}${isMe ? " (Você)" : ""}${isAfk ? ` <span class="afk-pill">${afkLabel}</span>` : ""}</span>
          <span>${p.hpPct}%</span>
        </div>
        <div class="item-sub">${escapeHtml(zoneName)} • ${escapeHtml(p.sextant || "")}</div>
        <div class="hp-bar"><div class="hp-fill" style="width:${p.hpPct}%"></div></div>
      `;
      card.onclick = () => map.setView(pos, Math.max(map.getZoom(), 5));
      playersList.appendChild(card);

      // Collect treasure maps
      const showMapsForPeer = isMe ? toggleMyMaps.checked : toggleFriendMaps.checked;
      if (showMapsForPeer && Array.isArray(entry.treasureMaps)) {
        for (const tm of entry.treasureMaps) {
          allVisibleMaps.push({
            ...tm,
            ownerName: p.name,
            ownerColor: entry.color,
            isMe,
          });
        }
      }
    }

    // 2. Render Treasure Maps
    mapsCount.textContent = String(allVisibleMaps.length);
    if (allVisibleMaps.length === 0) {
      mapsList.innerHTML = '<div class="empty-msg">Nenhum Treasure Map visível.</div>';
    } else {
      mapsList.innerHTML = "";
    }

    for (const tm of allVisibleMaps) {
      const pos = worldToLatLng(tm.worldX, tm.worldY);
      let distMeters = null;
      if (myPlayer) {
        distMeters = Math.round(Math.hypot(tm.worldX - myPlayer.worldX, tm.worldY - myPlayer.worldY));
      }

      const icon = L.divIcon({
        className: "",
        html: `<div class="treasure-pin">
          <div class="treasure-icon">X</div>
          <div class="treasure-tag">${escapeHtml(tm.ownerName)}${distMeters !== null ? ` • ${distMeters}m` : ""}</div>
        </div>`,
        iconSize: [0, 0],
      });

      L.marker(pos, { icon })
        .bindPopup(
          `<strong>${escapeHtml(tm.name)}</strong><br/>` +
          `Dono: ${escapeHtml(tm.ownerName)} (Slot ${tm.slot})<br/>` +
          `Sextante: ${escapeHtml(tm.sextant || worldToSextant(tm.worldX, tm.worldY))}` +
          (distMeters !== null ? `<br/>Distância: <strong>${distMeters}m</strong>` : "")
        )
        .addTo(treasureLayer);

      if (toggleMapLines.checked && myPlayer) {
        L.polyline([worldToLatLng(myPlayer.worldX, myPlayer.worldY), pos], {
          color: "#f59e0b",
          weight: 1.5,
          opacity: 0.6,
          dashArray: "5, 6",
        }).addTo(lineLayer);
      }

      const card = document.createElement("div");
      card.className = "list-item";
      card.innerHTML = `
        <div class="item-top">
          <span>💰 ${escapeHtml(tm.name)}</span>
          <span>${distMeters !== null ? `${distMeters}m` : ""}</span>
        </div>
        <div class="item-sub">${escapeHtml(tm.ownerName)} • ${escapeHtml(tm.sextant || "")}</div>
      `;
      card.onclick = () => map.setView(pos, Math.max(map.getZoom(), 5));
      mapsList.appendChild(card);
    }

    // 3. Render Pings
    for (const ping of pings) {
      const pos = worldToLatLng(ping.worldX, ping.worldY);
      const icon = L.divIcon({
        className: "",
        html: `<div class="ping-pulse"></div>`,
        iconSize: [24, 24],
        iconAnchor: [12, 12],
      });
      L.marker(pos, { icon })
        .bindTooltip(`${ping.author}: ${ping.sextant || "Ping"}`, { permanent: true, direction: "top" })
        .addTo(pingLayer);
    }
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // UI Handlers
  joinBtn.onclick = () => connectRoom(roomKeyInput.value);
  roomKeyInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") connectRoom(roomKeyInput.value);
  });

  genKeyBtn.onclick = () => {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let key = "AA-";
    for (let i = 0; i < 6; i++) key += chars[Math.floor(Math.random() * chars.length)];
    roomKeyInput.value = key;
    connectRoom(key);
  };

  copyLinkBtn.onclick = async () => {
    if (!currentRoomKey) {
      roomInfo.textContent = "Entre ou gere uma chave primeiro.";
      return;
    }
    try {
      await navigator.clipboard.writeText(window.location.href);
      roomInfo.textContent = "Link copiado! Mande para seus amigos.";
    } catch {
      roomInfo.textContent = "Copie a URL da barra de endereço.";
    }
  };

  linkFileBtn.onclick = linkGameFile;
  demoBtn.onclick = startDemo;
  calibrateBtn.onclick = () => setCalibrating(!calibrating);
  cancelCalBtn.onclick = () => setCalibrating(false);
  copyCalBtn.onclick = async () => {
    const txt = JSON.stringify({
      offsetX: Number(cal.offsetX.toFixed(3)),
      offsetY: Number(cal.offsetY.toFixed(3)),
      scaleX: Number(cal.scaleX.toFixed(3)),
      scaleY: Number(cal.scaleY.toFixed(3)),
    });
    try {
      await navigator.clipboard.writeText(txt);
      calibrateText.innerHTML = `<strong>Copiado!</strong> ${txt}`;
    } catch {
      prompt("Copie estes valores:", txt);
    }
  };
  resetCalBtn.onclick = () => {
    cal = { ...DEFAULT_CAL };
    calPoint1 = null;
    saveCalibration();
    setCalibrating(false);
    renderAuroriaOverlays();
    renderSnapshot();
  };

  toggleMyMaps.onchange = renderSnapshot;
  toggleFriendMaps.onchange = renderSnapshot;
  toggleMapLines.onchange = renderSnapshot;

  // Auto-join if ?key=... is in URL or saved in localStorage
  const params = new URLSearchParams(window.location.search);
  const initialKey = params.get("key") || localStorage.getItem("aa_live_map_room") || "";
  if (initialKey) {
    roomKeyInput.value = initialKey;
    connectRoom(initialKey);
  }
  tryRestoreSavedHandle();
})();
