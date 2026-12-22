// REUNIDOS.JS — Sala de reunião com áudio e vídeo (WebRTC)
// ------------------------------------------------------------
// Firebase Realtime Database: sinalização + presença (grátis).
// Mídia (áudio/vídeo) P2P entre navegadores via WebRTC.
//
// RTDB paths (multi-sala):
//   reunidos/rooms/{roomId}/meta      — { nome, criadaEm, criadaPor }
//   reunidos/rooms/{roomId}/users/{uid}  — presença
//   reunidos/rooms/{roomId}/signal/{uid}/{pushId} — sinalização
//   reunidos/rooms/{roomId}/chat/{pushId} — chat efêmero
//
// Regra de glare: joinedAt menor → faz oferta. Empate → userId menor.
// ============================================================

(function () {
  "use strict";
  if (window.Reunidos) return;

  const HEARTBEAT_MS = 8000;
  const STALE_MS = 40000;
  const CHAT_TTL_MS = 30000;

  let rtcConfig = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun2.l.google.com:19302" },
    ],
  };

  async function loadIceServers() {
    // Configuração estática via window.REUNIDOS_TURN_STATIC (definida em index.html)
    if (window.REUNIDOS_TURN_STATIC) {
      const t = window.REUNIDOS_TURN_STATIC;
      rtcConfig = {
        iceServers: [
          t, // TURN — relay garantido
          { urls: "stun:stun.l.google.com:19302" }, // STUN — P2P direto quando possível
        ],
      };
      console.log("[Reunidos] TURN carregado:", t.urls);
      return;
    }
    // Fallback: credenciais via API (Metered etc.)
    const t = window.REUNIDOS_TURN;
    if (!t || !t.apiBase || !t.apiKey) return;
    try {
      const res = await fetch(
        `${t.apiBase}/api/v1/turn/credentials?apiKey=${encodeURIComponent(t.apiKey)}`,
      );
      const ice = await res.json();
      if (Array.isArray(ice) && ice.length) {
        rtcConfig = { iceServers: [...ice, ...rtcConfig.iceServers] };
      }
    } catch (e) {
      console.warn("[Reunidos] TURN falhou:", e.message);
    }
  }

  // ─── Estado ─────────────────────────────────────────────────
  let db = null;
  let myId = null;
  let myName = "";
  let currentRoomId = null;
  let currentRoomMeta = null;
  let myUserRef = null;
  let mySignalRef = null;
  let usersRef = null;
  let chatRef = null;
  let localStream = null;
  let screenStream = null;
  let micOn = false;
  let camOn = false;
  let iAmSpeaker = false;
  let hadSpeakerRole = false;
  let handRaised = false;
  let isScreenSharing = false;
  let joinedAt = 0;
  let inRoom = false;
  let leaving = false;
  let heartbeatTimer = null;
  let globalPresenceRef = null;

  // remoteId → peer object
  const peers = new Map();

  let roomListData = {};
  let lobbyRoomsRef = null;
  let selectedRoomId = null;
  let selectedRoomMeta = null;

  const chatMessages = [];
  let chatPanelOpen = true;
  let participantsPanelOpen = true;

  // ─── Utilitários ────────────────────────────────────────────
  const $ = (id) => document.getElementById(id);

  function toast(msg) {
    if (typeof window.showToast === "function") window.showToast(msg);
    else console.log("[Reunidos]", msg);
  }

  function uid() {
    return (
      "u" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
    );
  }

  function slugify(str) {
    return str
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
  }

  function initials(nome) {
    const p = (nome || "Irmão").trim().split(/\s+/);
    if (p.length === 1) return p[0].slice(0, 2).toUpperCase();
    return (p[0][0] + p[p.length - 1][0]).toUpperCase();
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(
      /[&<>"]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );
  }

  function formatTime(ts) {
    const d = new Date(ts);
    return (
      d.getHours().toString().padStart(2, "0") +
      ":" +
      d.getMinutes().toString().padStart(2, "0")
    );
  }

  // ─── CSS ────────────────────────────────────────────────────
  function injectStyles() {
    if ($("reunidos-styles")) return;
    const css = `
      /* ── Lobby ── */
      .reun-room-card {
        display:flex; align-items:flex-start; gap:12px; padding:14px 16px;
        background:rgba(255,255,255,0.85); backdrop-filter:blur(10px);
        border:1px solid rgba(203,213,225,.5); border-radius:1.25rem; transition:border-color .2s;
      }
      .dark .reun-room-card { background:rgba(24,18,38,.75); border-color:rgba(51,65,85,.5); }
      .reun-room-card:hover { border-color:#6c3fc5; }
      .reun-user-chip {
        display:inline-flex; align-items:center; gap:5px;
        background:rgba(108,63,197,.12); border:1px solid rgba(108,63,197,.2);
        border-radius:.7rem; padding:3px 8px 3px 5px; font-size:.7rem; font-weight:700; color:#6c3fc5;
      }
      .dark .reun-user-chip { color:#b59af0; background:rgba(108,63,197,.2); }
      .reun-avatar {
        width:1.6rem; height:1.6rem; border-radius:.5rem;
        background:linear-gradient(135deg,#4a2489,#6c3fc5);
        display:inline-flex; align-items:center; justify-content:center;
        font-size:.6rem; font-weight:900; color:#fff; flex-shrink:0;
      }

      /* ── Room layout (desktop: 2 colunas; mobile: coluna única) ── */
      #reunidos-room-layout {
        display:grid;
        grid-template-columns:1fr 300px;
        grid-template-rows:1fr auto;
        gap:10px;
        height:calc(100vh - 200px);
        min-height:420px;
      }
      @media(max-width:767px){
        #reunidos-room-layout {
          display:flex; flex-direction:column;
          height:auto; gap:8px;
          /* Controles fixos no fundo no mobile */
        }
      }

      /* ── Stage ── */
      #reunidos-stage-wrap {
        grid-row:1; grid-column:1;
        position:relative; border-radius:1.25rem; overflow:hidden;
        background:#0a0618; min-height:220px;
        flex-shrink:0;
      }
      @media(max-width:767px){
        #reunidos-stage-wrap { min-height:200px; border-radius:.85rem; }
      }
      #reunidos-stage-video { width:100%; height:100%; object-fit:cover; display:block; }
      #reunidos-stage-avatar {
        position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
        font-size:3.5rem; font-weight:900; color:#fff;
        background:linear-gradient(135deg,#4a2489,#6c3fc5);
      }
      #reunidos-stage-info {
        position:absolute; bottom:0; left:0; right:0; padding:.6rem .9rem;
        background:linear-gradient(to top,rgba(0,0,0,.8),transparent);
        display:flex; align-items:center; justify-content:space-between;
      }
      .speaker-name { color:#fff; font-weight:800; font-size:.9rem; }
      .live-badge {
        display:inline-flex; align-items:center; gap:.3rem;
        padding:.18rem .55rem; border-radius:.5rem; font-size:.58rem; font-weight:800;
        background:rgba(239,68,68,.9); color:#fff; letter-spacing:.05em; text-transform:uppercase;
      }
      .live-dot { width:.4rem; height:.4rem; border-radius:50%; background:#fff; animation:rtPulse 1.2s infinite; }

      /* ── Side panels (desktop: coluna direita; mobile: abaixo da stage) ── */
      #reunidos-side {
        grid-row:1; grid-column:2;
        display:flex; flex-direction:column; gap:8px; overflow:hidden; min-height:0;
      }
      @media(max-width:767px){
        #reunidos-side { overflow:visible; min-height:0; }
      }
      .reun-panel {
        border-radius:1rem; border:1px solid rgba(203,213,225,.5); overflow:hidden;
        background:rgba(255,255,255,.9); backdrop-filter:blur(10px);
        display:flex; flex-direction:column;
      }
      .dark .reun-panel { background:rgba(24,18,38,.75); border-color:rgba(51,65,85,.5); }
      .reun-panel-hdr {
        display:flex; align-items:center; justify-content:space-between;
        padding:.45rem .8rem; cursor:pointer; border-bottom:1px solid rgba(203,213,225,.4);
        font-size:.72rem; font-weight:800; text-transform:uppercase; letter-spacing:.05em;
        color:#475569; user-select:none; flex-shrink:0;
      }
      .dark .reun-panel-hdr { color:#94a3b8; border-color:rgba(51,65,85,.4); }
      .reun-panel-body { overflow-y:auto; }
      #reun-participants-panel { flex-shrink:0; }
      @media(min-width:768px){
        #reun-participants-panel { max-height:230px; }
        #reun-chat-panel { flex:1; min-height:0; display:flex; flex-direction:column; }
        #reun-chat-panel .reun-panel-body { flex:1; min-height:0; }
      }
      @media(max-width:767px){
        #reun-participants-panel { max-height:160px; }
        #reun-chat-panel { max-height:200px; display:flex; flex-direction:column; }
        #reun-chat-panel .reun-panel-body { flex:1; min-height:0; overflow-y:auto; }
      }

      /* ── Participant rows ── */
      .reun-participant-row {
        display:flex; align-items:center; gap:7px; padding:.4rem .8rem;
        border-bottom:1px solid rgba(0,0,0,.04); font-size:.74rem; font-weight:600; color:#334155;
      }
      .dark .reun-participant-row { color:#cbd5e1; border-color:rgba(255,255,255,.04); }
      .reun-participant-row:last-child { border-bottom:none; }
      .reun-pname { flex:1; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .reun-badge { font-size:.55rem; font-weight:900; padding:.05rem .3rem; border-radius:.3rem; flex-shrink:0; }
      .reun-badge.speaker { background:rgba(108,63,197,.15); color:#6c3fc5; }
      .reun-badge.admin   { background:rgba(245,158,11,.15);  color:#b45309; }
      .reun-badge.hand    { background:rgba(239,68,68,.1);    color:#dc2626; }

      /* ── Chat ── */
      #reun-chat-messages {
        padding:.4rem .6rem; display:flex; flex-direction:column; gap:5px;
        overflow-y:auto;
      }
      .reun-msg { font-size:.71rem; line-height:1.45; }
      .reun-msg-who { font-weight:800; color:#6c3fc5; margin-right:.25rem; }
      .dark .reun-msg-who { color:#b59af0; }
      .reun-msg-time { color:#94a3b8; font-size:.6rem; margin-left:.25rem; }
      #reun-chat-input-row {
        display:flex; gap:5px; padding:.45rem .6rem;
        border-top:1px solid rgba(0,0,0,.06); flex-shrink:0;
      }
      .dark #reun-chat-input-row { border-color:rgba(255,255,255,.06); }
      #reun-chat-input {
        flex:1; padding:.35rem .65rem; border-radius:.65rem;
        border:1px solid rgba(203,213,225,.7); background:rgba(255,255,255,.9);
        font-size:.74rem; outline:none;
      }
      .dark #reun-chat-input { background:rgba(15,10,28,.7); color:#e2e8f0; border-color:rgba(51,65,85,.6); }

      /* ── Controls bar ── */
      #reunidos-room-layout .controls-row {
        grid-row:2; grid-column:1/-1;
        display:flex; align-items:center; justify-content:center; flex-wrap:wrap;
        gap:.4rem; padding:.4rem 0;
      }
      /* Mobile: controles fixos no fundo, sempre visíveis */
      @media(max-width:767px){
        #reunidos-room-layout .controls-row {
          position:sticky; bottom:0; z-index:40;
          background:rgba(255,255,255,.97); backdrop-filter:blur(10px);
          border-top:1px solid rgba(203,213,225,.5);
          padding:.5rem .6rem; gap:.35rem;
          border-radius:1rem 1rem 0 0;
          box-shadow:0 -4px 20px rgba(0,0,0,.1);
          flex-shrink:0;
        }
        .dark #reunidos-room-layout .controls-row {
          background:rgba(10,6,24,.97); border-color:rgba(51,65,85,.5);
        }
      }
      .reun-ctrl-btn {
        display:flex; align-items:center; gap:.35rem; padding:.5rem .85rem;
        border-radius:.85rem; font-size:.73rem; font-weight:800; cursor:pointer;
        border:none; transition:all .15s; color:#fff; flex-shrink:0;
      }
      @media(max-width:767px){
        .reun-ctrl-btn { padding:.45rem .7rem; font-size:.7rem; }
        .reun-ctrl-btn span { display:none; } /* só ícone no mobile */
        .reun-ctrl-btn.leave span,
        .reun-ctrl-btn.assume span,
        .reun-ctrl-btn.hand-on span,
        .reun-ctrl-btn.hand-off span { display:none; }
      }
      .reun-ctrl-btn:disabled { opacity:.4; cursor:not-allowed; }
      .reun-ctrl-btn.on          { background:#475569; }
      .reun-ctrl-btn.off         { background:#e11d48; }
      .reun-ctrl-btn.screen-on   { background:#0284c7; }
      .reun-ctrl-btn.screen-off  { background:#475569; }
      .reun-ctrl-btn.hand-on     { background:#f59e0b; color:#1a1a1a; }
      .reun-ctrl-btn.hand-off    { background:#475569; }
      .reun-ctrl-btn.leave       { background:#dc2626; }
      .reun-ctrl-btn.assume      { background:#6c3fc5; }
      .reun-ctrl-btn.give-floor  { background:#059669; font-size:.63rem; padding:.28rem .55rem; }
      .reun-ctrl-btn.host-btn    { background:rgba(99,102,241,.18); color:#6366f1; font-size:.63rem; padding:.28rem .55rem; }

      /* ── Global nav badge ── */
      .reun-nav-badge {
        position:absolute; top:-5px; right:-5px;
        min-width:1.1rem; height:1.1rem; border-radius:999px;
        background:#ef4444; color:#fff; font-size:.55rem; font-weight:900;
        display:flex; align-items:center; justify-content:center; padding:0 .18rem;
        animation:rtPulse 1.5s infinite; line-height:1;
      }

      @keyframes rtPulse {
        0%,100% { opacity:1; transform:scale(1); }
        50%      { opacity:.35; transform:scale(.65); }
      }
    `;
    const st = document.createElement("style");
    st.id = "reunidos-styles";
    st.textContent = css;
    document.head.appendChild(st);
  }

  // ─── Firebase ───────────────────────────────────────────────
  function ensureFirebase() {
    if (typeof firebase === "undefined") return null;
    if (firebase.apps && firebase.apps.length) return firebase.database();
    const cfg = window.FIREBASE_CONFIG || {};
    if (!cfg.databaseURL || !cfg.apiKey) return null;
    try {
      firebase.initializeApp(cfg);
      return firebase.database();
    } catch (e) {
      console.warn("[Reunidos] init firebase falhou", e);
      return null;
    }
  }

  function isAdmin() {
    try {
      const u = firebase.auth().currentUser;
      if (!u || !u.email) return false;
      const allowed = (window.ADMIN_EMAILS || []).map((e) =>
        e.trim().toLowerCase(),
      );
      return allowed.includes(u.email.trim().toLowerCase());
    } catch (e) {
      return false;
    }
  }

  // ─── URL helpers ────────────────────────────────────────────
  function getRoomIdFromUrl() {
    return new URLSearchParams(window.location.search).get("sala");
  }
  function pushRoomUrl(roomId) {
    const u = new URL(window.location.href);
    u.searchParams.set("sala", roomId);
    history.replaceState(null, "", u.toString());
  }
  function clearRoomUrl() {
    const u = new URL(window.location.href);
    u.searchParams.delete("sala");
    history.replaceState(null, "", u.toString());
  }

  // ════════════════════════════════════════════════════════════
  // PRESENÇA GLOBAL (badge no nav)
  // ════════════════════════════════════════════════════════════
  function startGlobalPresence() {
    const d = ensureFirebase();
    if (!d || globalPresenceRef) return;
    globalPresenceRef = d.ref("reunidos/rooms");
    globalPresenceRef.on("value", (snap) => {
      const rooms = snap.val() || {};
      const now = Date.now();
      let total = 0;
      Object.values(rooms).forEach((room) => {
        Object.values(room.users || {}).forEach((u) => {
          if (u && now - (u.lastSeen || u.entrouEm || 0) < STALE_MS) total++;
        });
      });
      updateNavBadge(total);
    });
  }

  function updateNavBadge(count) {
    ["nav-reunidos", "mnav-reunidos"].forEach((id) => {
      const btn = $(id);
      if (!btn) return;
      btn.style.position = "relative";
      let badge = btn.querySelector(".reun-nav-badge");
      if (count > 0) {
        if (!badge) {
          badge = document.createElement("span");
          badge.className = "reun-nav-badge";
          btn.appendChild(badge);
        }
        badge.textContent = count;
        btn.style.color = "#ef4444";
      } else {
        if (badge) badge.remove();
        btn.style.color = "";
      }
    });
  }

  // ════════════════════════════════════════════════════════════
  // LOBBY — lista de salas
  // ════════════════════════════════════════════════════════════
  function startLobbyListener() {
    const d = ensureFirebase();
    if (!d) return;
    stopLobbyListener();
    lobbyRoomsRef = d.ref("reunidos/rooms");
    lobbyRoomsRef.on("value", (snap) => {
      roomListData = {};
      const rooms = snap.val() || {};
      const now = Date.now();
      Object.entries(rooms).forEach(([rid, room]) => {
        if (!room.meta) return;
        const users = {};
        Object.entries(room.users || {}).forEach(([uid2, u]) => {
          if (u && now - (u.lastSeen || u.entrouEm || 0) < STALE_MS)
            users[uid2] = u;
        });
        roomListData[rid] = { meta: room.meta, users };
      });
      renderRoomList();
      renderEnterPanelUsers();
    });
  }

  function stopLobbyListener() {
    if (lobbyRoomsRef) {
      lobbyRoomsRef.off();
      lobbyRoomsRef = null;
    }
  }

  function renderRoomList() {
    const list = $("reunidos-room-list");
    if (!list) return;
    const admin = isAdmin();
    const roomIds = Object.keys(roomListData);
    if (!roomIds.length) {
      list.innerHTML = `<p class="text-sm text-slate-500 dark:text-slate-400 text-center py-6 font-medium">
        Nenhuma sala criada.<br><span class="text-xs">Peça ao administrador para criar uma.</span></p>`;
      return;
    }
    list.innerHTML = roomIds
      .map((rid) => {
        const { meta, users } = roomListData[rid];
        const count = Object.keys(users).length;
        const chips = Object.values(users)
          .map(
            (u) =>
              `<span class="reun-user-chip">
          <span class="reun-avatar" style="width:1.2rem;height:1.2rem;font-size:.5rem">${esc(initials(u.nome))}</span>
          <span>${esc(u.nome || "Irmão")}</span>
        </span>`,
          )
          .join("");
        return `
        <div class="reun-room-card mb-3">
          <div style="flex:1;min-width:0">
            <div class="flex items-center gap-2 mb-1">
              <span class="font-rounded font-extrabold text-base text-slate-900 dark:text-white">${esc(meta.nome)}</span>
              <span class="text-xs font-bold px-2 py-0.5 rounded-full bg-brand-500/10 text-brand-600 dark:text-brand-300 border border-brand-500/20">
                ${count} ${count === 1 ? "pessoa" : "pessoas"}
              </span>
            </div>
            <div class="flex flex-wrap gap-1.5 mt-1">${chips || '<span class="text-xs text-slate-400 italic">Sala vazia</span>'}</div>
          </div>
          <div class="flex flex-col gap-1.5 shrink-0">
            <button onclick="window.Reunidos._selectRoom('${esc(rid)}')"
              class="px-4 py-2 rounded-xl bg-gradient-to-r from-brand-500 to-purple-600 text-white font-bold text-xs shadow active:scale-95 transition-all">
              Entrar
            </button>
            ${
              admin
                ? `<button onclick="window.Reunidos._deleteRoom('${esc(rid)}')"
              class="px-3 py-1 rounded-xl bg-rose-500/10 text-rose-600 dark:text-rose-400 font-bold text-xs hover:bg-rose-500/20 transition-all">Excluir</button>`
                : ""
            }
          </div>
        </div>`;
      })
      .join("");
  }

  function showCreateRoomForm() {
    const wrap = $("reunidos-create-room-wrap");
    if (wrap) wrap.classList.toggle("hidden");
  }

  async function createRoom() {
    const inp = $("reunidos-new-room-name");
    if (!inp) return;
    const nome = inp.value.trim();
    if (!nome) {
      toast("Digite um nome para a sala.");
      return;
    }
    const d = ensureFirebase();
    if (!d) {
      toast("Firebase indisponível.");
      return;
    }
    const roomId = slugify(nome) + "-" + Date.now();
    await d.ref(`reunidos/rooms/${roomId}/meta`).set({
      nome,
      criadaEm: Date.now(),
      criadaPor: myName || "Admin",
    });
    inp.value = "";
    const wrap = $("reunidos-create-room-wrap");
    if (wrap) wrap.classList.add("hidden");
    toast(`Sala "${nome}" criada!`);
  }

  function deleteRoom(roomId) {
    if (!isAdmin()) return;
    if (!confirm("Excluir esta sala e remover todos os participantes?")) return;
    const d = ensureFirebase();
    if (!d) return;
    d.ref(`reunidos/rooms/${roomId}`)
      .remove()
      .catch(() => {});
    toast("Sala excluída.");
  }

  function selectRoom(roomId) {
    const d = ensureFirebase();
    if (!d) {
      toast("Firebase indisponível.");
      return;
    }
    d.ref(`reunidos/rooms/${roomId}/meta`).once("value", (snap) => {
      const meta = snap.val();
      if (!meta) {
        toast("Sala não encontrada.");
        clearRoomUrl();
        return;
      }
      selectedRoomId = roomId;
      selectedRoomMeta = meta;
      pushRoomUrl(roomId);
      showEnterPanel(meta);
    });
  }

  function showEnterPanel(meta) {
    const panelList = $("reunidos-panel-list");
    const panelEnter = $("reunidos-panel-enter");
    if (panelList) panelList.classList.add("hidden");
    if (panelEnter) panelEnter.classList.remove("hidden");
    const rn = $("reunidos-room-name-display");
    if (rn) rn.textContent = meta.nome;
    renderEnterPanelUsers();
  }

  function goBackToRoomList() {
    selectedRoomId = null;
    selectedRoomMeta = null;
    clearRoomUrl();
    const panelList = $("reunidos-panel-list");
    const panelEnter = $("reunidos-panel-enter");
    if (panelList) panelList.classList.remove("hidden");
    if (panelEnter) panelEnter.classList.add("hidden");
  }

  function renderEnterPanelUsers() {
    const el = $("reunidos-enter-users");
    if (!el || !selectedRoomId) return;
    const room = roomListData[selectedRoomId];
    if (!room) {
      el.innerHTML = "";
      return;
    }
    const users = Object.values(room.users);
    if (!users.length) {
      el.innerHTML =
        '<p class="text-xs text-slate-400 italic">Nenhum participante ainda.</p>';
      return;
    }
    el.innerHTML = users
      .map(
        (u) =>
          `<span class="reun-user-chip">
        <span class="reun-avatar" style="width:1.2rem;height:1.2rem;font-size:.5rem">${esc(initials(u.nome))}</span>
        <span>${esc(u.nome || "Irmão")}</span>
      </span>`,
      )
      .join("");
  }

  // ════════════════════════════════════════════════════════════
  // ENTRAR NA SALA
  // ════════════════════════════════════════════════════════════
  async function enterRoom() {
    if (inRoom) return;
    if (!selectedRoomId) {
      toast("Selecione uma sala primeiro.");
      return;
    }

    db = ensureFirebase();
    if (!db) {
      toast("⚠️ Não foi possível conectar ao servidor.");
      return;
    }

    await loadIceServers();

    const btn = $("reunidos-entrar");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "Conectando...";
    }

    let nome = (($("reunidos-nome") && $("reunidos-nome").value) || "").trim();
    if (!nome) nome = "Amigo " + Math.floor(100 + Math.random() * 900);
    try {
      localStorage.setItem("reunidos_nome", nome);
    } catch (e) {}
    myName = nome;

    myId = sessionStorage.getItem("reunidos_id") || uid();
    sessionStorage.setItem("reunidos_id", myId);

    // Adquire mídia — começa com microfone ligado, câmera se possível
    localStream = await acquireMedia();
    micOn = !!(localStream && localStream.getAudioTracks().length);
    camOn = !!(localStream && localStream.getVideoTracks().length);
    if (localStream) {
      localStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
      localStream.getVideoTracks().forEach((t) => (t.enabled = camOn));
    }

    joinedAt = Date.now();
    currentRoomId = selectedRoomId;
    currentRoomMeta = selectedRoomMeta;

    // Decide se serei o speaker
    const usersSnap = await db
      .ref(`reunidos/rooms/${currentRoomId}/users`)
      .once("value");
    const existingUsers = usersSnap.val() || {};
    const now = Date.now();
    const activeSpeakers = Object.values(existingUsers).filter(
      (u) =>
        u && u.isSpeaker && now - (u.lastSeen || u.entrouEm || 0) < STALE_MS,
    );
    iAmSpeaker = activeSpeakers.length === 0 || isAdmin();
    if (iAmSpeaker) hadSpeakerRole = true;

    // Troca UI
    stopLobbyListener();
    const lobby = $("reunidos-lobby");
    const room = $("reunidos-room");
    if (lobby) lobby.classList.add("hidden");
    if (room) room.classList.remove("hidden");

    renderRoomLayout();

    // Presença
    myUserRef = db.ref(`reunidos/rooms/${currentRoomId}/users/${myId}`);
    mySignalRef = db.ref(`reunidos/rooms/${currentRoomId}/signal/${myId}`);
    usersRef = db.ref(`reunidos/rooms/${currentRoomId}/users`);
    chatRef = db.ref(`reunidos/rooms/${currentRoomId}/chat`);

    try {
      await myUserRef.set({
        nome: myName,
        entrouEm: joinedAt,
        lastSeen: Date.now(),
        mic: micOn,
        cam: camOn,
        isSpeaker: iAmSpeaker,
        handraise: false,
        isAdmin: isAdmin(),
      });
      myUserRef.onDisconnect().remove();
      mySignalRef.onDisconnect().remove();

      // Admin rouba o speaker dos outros
      if (isAdmin() && activeSpeakers.length > 0) {
        for (const [uid2, u] of Object.entries(existingUsers)) {
          if (u && u.isSpeaker) {
            db.ref(`reunidos/rooms/${currentRoomId}/users/${uid2}/isSpeaker`)
              .set(false)
              .catch(() => {});
          }
        }
      }

      usersRef.on("value", onUsers);
      mySignalRef.on("child_added", onSignal);
      myUserRef.on("value", onMyPresence);
      chatRef.on("child_added", onChatMessage);

      heartbeatTimer = setInterval(() => {
        if (myUserRef)
          myUserRef.update({
            lastSeen: Date.now(),
            mic: micOn,
            cam: camOn,
            isSpeaker: iAmSpeaker,
            handraise: handRaised,
          });
      }, HEARTBEAT_MS);

      inRoom = true;
    } catch (e) {
      console.warn("[Reunidos] erro ao entrar:", e);
      toast(
        "⚠️ Não foi possível entrar. Verifique as regras do Realtime Database para o nó 'reunidos'.",
      );
      currentRoomId = null;
      currentRoomMeta = null;
      if (localStream) {
        localStream.getTracks().forEach((t) => t.stop());
        localStream = null;
      }
      if (room) room.classList.add("hidden");
      if (lobby) lobby.classList.remove("hidden");
      startLobbyListener();
      goBackToRoomList();
      return;
    }

    if (btn) {
      btn.disabled = false;
      btn.textContent = "Entrar na Sala";
    }
    updateRoomUI();
    if (window.lucide) lucide.createIcons();
  }

  // ─── Mídia ──────────────────────────────────────────────────
  async function acquireMedia() {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } },
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (e) {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (e2) {
        return null;
      }
    }
  }

  // ════════════════════════════════════════════════════════════
  // PRESENÇA — onUsers
  // ════════════════════════════════════════════════════════════
  function onUsers(snap) {
    const all = snap.val() || {};
    const now = Date.now();
    const vivos = new Set();
    const sumidos = [];

    // Sincroniza meu próprio status de speaker (pode ter sido alterado por outro)
    if (all[myId]) {
      const prevSpeaker = iAmSpeaker;
      iAmSpeaker = !!all[myId].isSpeaker;
      if (iAmSpeaker) hadSpeakerRole = true;
      // updateRoomUI será chamado abaixo; evita duplo call aqui
    }

    Object.keys(all).forEach((id) => {
      if (id === myId) return;
      const u = all[id] || {};
      const age = now - (u.lastSeen || u.entrouEm || now);
      if (age > STALE_MS) {
        sumidos.push(id);
        return;
      }
      vivos.add(id);
      if (!peers.has(id)) {
        ensurePeer(id, u);
        maybeInitiate(id, u);
      } else {
        const p = peers.get(id);
        const wasSpk = p.isSpeaker;
        p.nome = u.nome || p.nome;
        p.mic = !!u.mic;
        p.cam = !!u.cam;
        p.isSpeaker = !!u.isSpeaker;
        p.handraise = !!u.handraise;
        p.isAdmin = !!u.isAdmin;
        // Se este peer acabou de virar speaker e já tem stream, coloca na stage
        if (!wasSpk && p.isSpeaker && p.videoStream) {
          attachSpeakerStream(p.videoStream);
        }
      }
    });

    const remover = [];
    peers.forEach((_, id) => {
      if (!vivos.has(id)) remover.push(id);
    });
    remover.forEach((id) => removePeer(id));
    sumidos.forEach((id) => {
      removePeer(id);
      if (db)
        db.ref(`reunidos/rooms/${currentRoomId}/users/${id}`)
          .remove()
          .catch(() => {});
    });

    updateRoomUI();
  }

  function onMyPresence(snap) {
    if (inRoom && !leaving && !snap.exists()) {
      leaving = true;
      toast("Você foi removido da sala por um administrador.");
      leaveRoom();
      return;
    }
    if (snap.exists()) {
      const val = snap.val();
      if (val && typeof val.isSpeaker === "boolean") {
        const wasMe = iAmSpeaker;
        iAmSpeaker = val.isSpeaker;
        if (iAmSpeaker) hadSpeakerRole = true;
        if (!wasMe && iAmSpeaker) toast("🎙️ Você agora é o palestrante!");
        if (wasMe && !iAmSpeaker)
          toast("Você passou a palavra a outro participante.");
        updateRoomUI();
      }
    }
  }

  // ════════════════════════════════════════════════════════════
  // WEBRTC PEERS
  // ════════════════════════════════════════════════════════════
  function shouldInitiate(remoteId, remote) {
    const r = (remote && remote.entrouEm) || 0;
    if (joinedAt !== r) return joinedAt < r;
    return myId < remoteId;
  }

  function ensurePeer(remoteId, remote) {
    let p = peers.get(remoteId);
    if (p) return p;

    const pc = new RTCPeerConnection(rtcConfig);

    // Áudio remoto → Audio() (contorna autoplay policy de <video>)
    const audioEl = new Audio();
    audioEl.autoplay = true;

    p = {
      pc,
      audioEl,
      nome: (remote && remote.nome) || "Irmão",
      entrouEm: (remote && remote.entrouEm) || 0,
      mic: !!(remote && remote.mic),
      cam: !!(remote && remote.cam),
      isSpeaker: !!(remote && remote.isSpeaker),
      handraise: !!(remote && remote.handraise),
      isAdmin: !!(remote && remote.isAdmin),
      videoStream: null,
      audioStream: null,
      iceState: "new",
      initiated: false,
      pendingIce: [],
      reconnectTimer: null,
      restartCount: 0,
    };

    // Adiciona trilhas locais na conexão P2P
    if (localStream) {
      localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
    } else {
      pc.addTransceiver("audio", { direction: "recvonly" });
      pc.addTransceiver("video", { direction: "recvonly" });
    }

    pc.ontrack = (ev) => {
      const track = ev.track;
      if (track.kind === "audio") {
        // ── Áudio: Audio() — nunca vai para <video> (evita bloqueio de autoplay)
        if (!p.audioStream) p.audioStream = new MediaStream();
        if (!p.audioStream.getTracks().includes(track))
          p.audioStream.addTrack(track);
        if (audioEl.srcObject !== p.audioStream)
          audioEl.srcObject = p.audioStream;
        // play() precisa ser chamado explicitamente; autoplay nem sempre basta
        audioEl.play().catch((err) => {
          console.warn("[Reunidos] audioEl.play falhou:", err.message);
        });
      } else {
        // ── Vídeo: MediaStream separado → <video muted> na stage
        if (!p.videoStream) p.videoStream = new MediaStream();
        if (!p.videoStream.getTracks().includes(track))
          p.videoStream.addTrack(track);
        // Se este peer é o speaker atual, atualiza a stage imediatamente
        if (p.isSpeaker) {
          attachSpeakerStream(p.videoStream);
        }
      }
      updateRoomUI();
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate)
        sendSignal(remoteId, { type: "ice", data: ev.candidate });
    };
    pc.oniceconnectionstatechange = () => {
      p.iceState = pc.iceConnectionState;
      updateRoomUI();
    };
    pc.onconnectionstatechange = () => {
      if (p.reconnectTimer) {
        clearTimeout(p.reconnectTimer);
        p.reconnectTimer = null;
      }
      const state = pc.connectionState;
      if ((state === "failed" || state === "disconnected") && inRoom) {
        p.reconnectTimer = setTimeout(async () => {
          if (!inRoom || !peers.has(remoteId)) return;
          if (
            pc.connectionState !== "failed" &&
            pc.connectionState !== "disconnected"
          )
            return;
          if (!p.initiated) return; // só o iniciador faz ICE restart
          p.restartCount = (p.restartCount || 0) + 1;
          try {
            const offer = await pc.createOffer({ iceRestart: true });
            await pc.setLocalDescription(offer);
            sendSignal(remoteId, { type: "offer", data: pc.localDescription });
          } catch (e) {
            console.warn("[Reunidos] ICE restart falhou:", e.message);
          }
        }, 2000);
      }
      if (state === "connected" || state === "completed") {
        p.restartCount = 0;
        updateRoomUI();
      }
    };

    peers.set(remoteId, p);
    return p;
  }

  async function maybeInitiate(remoteId, remote) {
    if (!shouldInitiate(remoteId, remote)) return;
    const p = peers.get(remoteId);
    if (!p || p.initiated) return;
    p.initiated = true;
    try {
      const offer = await p.pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      });
      await p.pc.setLocalDescription(offer);
      sendSignal(remoteId, { type: "offer", data: p.pc.localDescription });
    } catch (e) {
      console.warn("[Reunidos] offer falhou:", e);
    }
  }

  // ─── Sinalização ────────────────────────────────────────────
  function sendSignal(toId, msg) {
    if (!db || !currentRoomId) return;
    let data = msg.data;
    if (data && typeof data === "object") {
      data =
        typeof data.toJSON === "function"
          ? data.toJSON()
          : JSON.parse(JSON.stringify(data));
    }
    db.ref(`reunidos/rooms/${currentRoomId}/signal/${toId}`).push({
      from: myId,
      type: msg.type,
      data,
      ts: Date.now(),
    });
  }

  function onSignal(snap) {
    const msg = snap.val();
    snap.ref.remove();
    if (!msg || !msg.from || msg.from === myId) return;
    const from = msg.from;
    const p = ensurePeer(from, null);
    const pc = p.pc;
    try {
      if (msg.type === "offer") {
        (async () => {
          try {
            await pc.setRemoteDescription(new RTCSessionDescription(msg.data));
            flushIce(from);
            const answer = await pc.createAnswer();
            await pc.setLocalDescription(answer);
            sendSignal(from, { type: "answer", data: answer });
          } catch (e) {
            console.error("[Reunidos] ERRO offer:", e.name, e.message);
          }
        })();
      } else if (msg.type === "answer") {
        pc.setRemoteDescription(new RTCSessionDescription(msg.data))
          .then(() => flushIce(from))
          .catch((e) => console.warn("[Reunidos] setRemote(answer):", e));
      } else if (msg.type === "ice") {
        if (pc.remoteDescription) {
          pc.addIceCandidate(new RTCIceCandidate(msg.data)).catch(() => {});
        } else {
          p.pendingIce.push(msg.data);
        }
      }
    } catch (e) {
      console.warn("[Reunidos] signal erro:", e);
    }
  }

  function flushIce(remoteId) {
    const p = peers.get(remoteId);
    if (!p) return;
    while (p.pendingIce.length) {
      const c = p.pendingIce.shift();
      p.pc.addIceCandidate(new RTCIceCandidate(c)).catch(() => {});
    }
  }

  function removePeer(id) {
    const p = peers.get(id);
    if (p) {
      try {
        p.pc.close();
      } catch (e) {}
      try {
        p.audioEl.pause();
        p.audioEl.srcObject = null;
      } catch (e) {}
      if (p.reconnectTimer) clearTimeout(p.reconnectTimer);
    }
    peers.delete(id);
  }

  // ════════════════════════════════════════════════════════════
  // CHAT
  // ════════════════════════════════════════════════════════════
  function onChatMessage(snap) {
    const msg = snap.val();
    if (!msg) return;
    chatMessages.push(msg);
    renderChatMessages();
    if (msg.from === myId) {
      setTimeout(() => snap.ref.remove().catch(() => {}), CHAT_TTL_MS);
    }
  }

  function sendChatMessage() {
    const inp = $("reun-chat-input");
    if (!inp) return;
    const text = inp.value.trim();
    if (!text || !db || !currentRoomId) return;
    db.ref(`reunidos/rooms/${currentRoomId}/chat`).push({
      from: myId,
      nome: myName,
      text,
      ts: Date.now(),
    });
    inp.value = "";
  }

  function renderChatMessages() {
    const el = $("reun-chat-messages");
    if (!el) return;
    el.innerHTML = chatMessages
      .map(
        (m) =>
          `<div class="reun-msg">
        <span class="reun-msg-who">${esc(m.nome || "?")}</span><span>${esc(m.text)}</span>
        <span class="reun-msg-time">${formatTime(m.ts)}</span>
      </div>`,
      )
      .join("");
    el.scrollTop = el.scrollHeight;
  }

  // ════════════════════════════════════════════════════════════
  // MODELO DE SPEAKER
  // ════════════════════════════════════════════════════════════
  function countActiveMics() {
    let c = micOn ? 1 : 0;
    peers.forEach((p) => {
      if (p.mic) c++;
    });
    return c;
  }

  function assumeSpeaker() {
    if (!db || !currentRoomId) return;
    // Remove speaker de todos os outros
    peers.forEach((p, id) => {
      if (p.isSpeaker) {
        db.ref(`reunidos/rooms/${currentRoomId}/users/${id}/isSpeaker`)
          .set(false)
          .catch(() => {});
        p.isSpeaker = false;
      }
    });
    iAmSpeaker = true;
    hadSpeakerRole = true;
    handRaised = false;
    myUserRef.update({ isSpeaker: true, handraise: false });
    updateRoomUI();
    toast("🎙️ Você agora é o palestrante!");
  }

  function raiseHand() {
    handRaised = !handRaised;
    if (myUserRef) myUserRef.update({ handraise: handRaised });
    updateRoomUI();
    if (handRaised)
      toast("✋ Mão levantada! Aguardando o palestrante dar a palavra.");
    else toast("Mão baixada.");
  }

  // "Dar voz": speaker cede temporariamente; pode retomar via assumeSpeaker()
  function giveFloorTo(remoteId) {
    if (!iAmSpeaker && !isAdmin()) return;
    if (!db || !currentRoomId) return;
    iAmSpeaker = false;
    handRaised = false;
    myUserRef.update({ isSpeaker: false, handraise: false });
    db.ref(`reunidos/rooms/${currentRoomId}/users/${remoteId}/isSpeaker`)
      .set(true)
      .catch(() => {});
    db.ref(`reunidos/rooms/${currentRoomId}/users/${remoteId}/handraise`)
      .set(false)
      .catch(() => {});
    const p = peers.get(remoteId);
    if (p) {
      p.isSpeaker = true;
      p.handraise = false;
    }
    updateRoomUI();
    toast("Palavra concedida! Use 'Retomar voz' para voltar.");
  }

  // "Mudar anfitrião": transferência permanente — o atual perde hadSpeakerRole
  function transferHost(remoteId) {
    if (!isAdmin() && !iAmSpeaker) return;
    if (!db || !currentRoomId) return;
    peers.forEach((p, id) => {
      if (p.isSpeaker && id !== remoteId) {
        db.ref(`reunidos/rooms/${currentRoomId}/users/${id}/isSpeaker`)
          .set(false)
          .catch(() => {});
        p.isSpeaker = false;
      }
    });
    iAmSpeaker = false;
    hadSpeakerRole = false; // perde o direito de retomar
    handRaised = false;
    myUserRef.update({ isSpeaker: false, handraise: false });
    db.ref(`reunidos/rooms/${currentRoomId}/users/${remoteId}/isSpeaker`)
      .set(true)
      .catch(() => {});
    db.ref(`reunidos/rooms/${currentRoomId}/users/${remoteId}/handraise`)
      .set(false)
      .catch(() => {});
    const p = peers.get(remoteId);
    if (p) {
      p.isSpeaker = true;
      p.handraise = false;
    }
    updateRoomUI();
    toast("Anfitrião transferido!");
  }

  function handOffSpeaker() {
    if (!db || !currentRoomId) return;
    const now = Date.now();
    let nextAdmin = null;
    let nextEarliest = null;
    let earliestTime = Infinity;
    peers.forEach((p, id) => {
      if (now - (p.entrouEm || 0) > STALE_MS) return;
      if (p.isAdmin && !nextAdmin) nextAdmin = id;
      if ((p.entrouEm || 0) < earliestTime) {
        earliestTime = p.entrouEm || 0;
        nextEarliest = id;
      }
    });
    const chosen = nextAdmin || nextEarliest;
    if (chosen) {
      db.ref(`reunidos/rooms/${currentRoomId}/users/${chosen}/isSpeaker`)
        .set(true)
        .catch(() => {});
    }
  }

  // ════════════════════════════════════════════════════════════
  // CONTROLES DE MIC / CAM / TELA
  // ════════════════════════════════════════════════════════════
  function toggleMic() {
    if (!localStream) return;
    // Regra: máx 2 mics — só bloqueia ao ligar, não ao desligar
    if (!micOn && countActiveMics() >= 2) {
      toast("Apenas 2 microfones abertos por vez.");
      return;
    }
    micOn = !micOn;
    localStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
    if (myUserRef) myUserRef.update({ mic: micOn });
    updateRoomUI();
  }

  function toggleCam() {
    if (!localStream || !localStream.getVideoTracks().length) {
      acquireMedia().then((s) => {
        if (!s || !s.getVideoTracks().length) return;
        const vt = s.getVideoTracks()[0];
        if (localStream) localStream.addTrack(vt);
        else localStream = s;
        const needRenegotiate = [];
        peers.forEach((p, id) => {
          const sender = p.pc
            .getSenders()
            .find((sd) => sd.track && sd.track.kind === "video");
          if (sender) sender.replaceTrack(vt);
          else {
            p.pc.addTrack(vt, localStream);
            needRenegotiate.push(id);
          }
        });
        camOn = true;
        if (myUserRef) myUserRef.update({ cam: true });
        updateRoomUI();
        needRenegotiate.forEach(async (id) => {
          const p = peers.get(id);
          if (!p) return;
          try {
            const offer = await p.pc.createOffer();
            await p.pc.setLocalDescription(offer);
            sendSignal(id, { type: "offer", data: p.pc.localDescription });
          } catch (e) {}
        });
      });
      return;
    }
    camOn = !camOn;
    localStream.getVideoTracks().forEach((t) => (t.enabled = camOn));
    if (myUserRef) myUserRef.update({ cam: camOn });
    updateRoomUI();
  }

  async function toggleScreenShare() {
    if (!iAmSpeaker) {
      toast("Apenas o palestrante pode compartilhar a tela.");
      return;
    }
    if (isScreenSharing) {
      if (screenStream) {
        screenStream.getTracks().forEach((t) => t.stop());
        screenStream = null;
      }
      isScreenSharing = false;
      if (myUserRef) myUserRef.update({ isScreenSharing: false });
      // Reverte para câmera nos senders
      if (localStream) {
        const camTrack = localStream.getVideoTracks()[0];
        if (camTrack) {
          peers.forEach((p) => {
            const sender = p.pc
              .getSenders()
              .find((s) => s.track && s.track.kind === "video");
            if (sender) sender.replaceTrack(camTrack).catch(() => {});
          });
        }
      }
      updateRoomUI();
      toast("Compartilhamento de tela encerrado.");
      return;
    }
    try {
      screenStream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
      });
      const screenTrack = screenStream.getVideoTracks()[0];
      isScreenSharing = true;
      if (myUserRef) myUserRef.update({ isScreenSharing: true });
      peers.forEach((p) => {
        const sender = p.pc
          .getSenders()
          .find((s) => s.track && s.track.kind === "video");
        if (sender) sender.replaceTrack(screenTrack).catch(() => {});
      });
      screenTrack.onended = () => {
        isScreenSharing = false;
        screenStream = null;
        if (myUserRef) myUserRef.update({ isScreenSharing: false });
        if (localStream) {
          const camTrack = localStream.getVideoTracks()[0];
          if (camTrack) {
            peers.forEach((p) => {
              const sender = p.pc
                .getSenders()
                .find((s) => s.track && s.track.kind === "video");
              if (sender) sender.replaceTrack(camTrack).catch(() => {});
            });
          }
        }
        updateRoomUI();
      };
      updateRoomUI();
      toast("Compartilhando tela!");
    } catch (e) {
      toast("Não foi possível compartilhar a tela.");
      isScreenSharing = false;
      screenStream = null;
    }
  }

  function kickParticipant(id) {
    if (!db || !isAdmin() || !currentRoomId) return;
    db.ref(`reunidos/rooms/${currentRoomId}/users/${id}`)
      .remove()
      .catch(() => {});
    db.ref(`reunidos/rooms/${currentRoomId}/signal/${id}`)
      .remove()
      .catch(() => {});
    removePeer(id);
    updateRoomUI();
    toast("Participante removido da sala.");
  }

  // ════════════════════════════════════════════════════════════
  // SAIR
  // ════════════════════════════════════════════════════════════
  function leaveRoom() {
    if (!inRoom) return;
    leaving = true;
    if (iAmSpeaker) handOffSpeaker();

    try {
      if (usersRef) usersRef.off();
    } catch (e) {}
    try {
      if (mySignalRef) mySignalRef.off();
    } catch (e) {}
    try {
      if (myUserRef) myUserRef.off();
    } catch (e) {}
    try {
      if (chatRef) {
        chatRef.off();
        chatRef = null;
      }
    } catch (e) {}

    peers.forEach((p) => {
      try {
        p.pc.close();
      } catch (e) {}
      try {
        p.audioEl.pause();
        p.audioEl.srcObject = null;
      } catch (e) {}
      if (p.reconnectTimer) clearTimeout(p.reconnectTimer);
    });
    peers.clear();

    if (localStream) {
      localStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch (e) {}
      });
      localStream = null;
    }
    if (screenStream) {
      screenStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch (e) {}
      });
      screenStream = null;
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }

    if (myUserRef) {
      myUserRef.remove().catch(() => {});
      myUserRef.onDisconnect().cancel();
    }
    if (mySignalRef) {
      mySignalRef.remove().catch(() => {});
      mySignalRef.onDisconnect().cancel();
    }

    inRoom = false;
    leaving = false;
    iAmSpeaker = false;
    hadSpeakerRole = false;
    handRaised = false;
    isScreenSharing = false;
    currentRoomId = null;
    currentRoomMeta = null;
    chatMessages.length = 0;
    clearRoomUrl();

    const room = $("reunidos-room");
    const lobby = $("reunidos-lobby");
    if (room) room.classList.add("hidden");
    if (lobby) lobby.classList.remove("hidden");

    startLobbyListener();
    if (window.lucide) lucide.createIcons();
  }

  // ════════════════════════════════════════════════════════════
  // RENDER — layout da sala
  // ════════════════════════════════════════════════════════════
  function renderRoomLayout() {
    const room = $("reunidos-room");
    if (!room) return;
    room.innerHTML = `
      <div id="reunidos-room-layout">

        <!-- Stage: vídeo principal do palestrante -->
        <div id="reunidos-stage-wrap">
          <video id="reunidos-stage-video" autoplay playsinline muted style="display:none"></video>
          <div id="reunidos-stage-avatar" style="display:flex">🙏</div>
          <div id="reunidos-stage-info">
            <span class="speaker-name" id="reunidos-speaker-name">Aguardando palestrante...</span>
            <span class="live-badge"><span class="live-dot"></span>AO VIVO · <span id="reunidos-room-count">1</span></span>
          </div>
        </div>

        <!-- Painel lateral: participantes + chat -->
        <div id="reunidos-side">

          <!-- Participantes -->
          <div class="reun-panel" id="reun-participants-panel">
            <div class="reun-panel-hdr" onclick="window.Reunidos._togglePanel('participants')">
              <span>👥 Participantes</span>
              <span id="reun-participants-toggle">▲</span>
            </div>
            <div class="reun-panel-body" id="reun-participants-list"></div>
          </div>

          <!-- Chat -->
          <div class="reun-panel" id="reun-chat-panel">
            <div class="reun-panel-hdr" onclick="window.Reunidos._togglePanel('chat')">
              <span>💬 Chat</span>
              <span id="reun-chat-toggle">▲</span>
            </div>
            <div class="reun-panel-body">
              <div id="reun-chat-messages"></div>
            </div>
            <div id="reun-chat-input-row">
              <input id="reun-chat-input" type="text" placeholder="Mensagem..." maxlength="300"
                onkeydown="if(event.key==='Enter')window.Reunidos._sendChat()"/>
              <button onclick="window.Reunidos._sendChat()"
                class="px-3 py-1.5 rounded-xl bg-brand-500 hover:bg-brand-600 text-white font-bold text-xs transition-all">
                ➤
              </button>
            </div>
          </div>
        </div>

        <!-- Barra de controles (fixo no fundo no mobile) -->
        <div class="controls-row" id="reun-controls-row">
          <button id="reun-ctrl-mic"    class="reun-ctrl-btn on"        onclick="window.Reunidos.toggleMic()">
            <i data-lucide="mic" class="w-4 h-4"></i><span>Mic</span>
          </button>
          <button id="reun-ctrl-cam"    class="reun-ctrl-btn on"        onclick="window.Reunidos.toggleCam()">
            <i data-lucide="video" class="w-4 h-4"></i><span>Câmera</span>
          </button>
          <button id="reun-ctrl-screen" class="reun-ctrl-btn screen-off" onclick="window.Reunidos._toggleScreen()" style="display:none">
            <i data-lucide="monitor" class="w-4 h-4"></i><span>Tela</span>
          </button>
          <button id="reun-ctrl-hand"   class="reun-ctrl-btn hand-off"  onclick="window.Reunidos._raiseHand()" style="display:none">
            ✋<span>Levantar mão</span>
          </button>
          <button id="reun-ctrl-assume" class="reun-ctrl-btn assume"    onclick="window.Reunidos._assumeSpeaker()" style="display:none">
            🎙️<span>Retomar voz</span>
          </button>
          <button id="reunidos-sair"    class="reun-ctrl-btn leave"     onclick="window.Reunidos.leaveRoom()">
            <i data-lucide="log-out" class="w-4 h-4"></i><span>Sair</span>
          </button>
        </div>

      </div>
    `;
    updateRoomUI();
    if (window.lucide) lucide.createIcons();
  }

  // ─── Coloca um stream no <video> da stage e garante play ────
  function attachSpeakerStream(stream) {
    const video = $("reunidos-stage-video");
    if (!video) return;
    if (video.srcObject !== stream) {
      video.srcObject = stream;
    }
    video.style.display = "block";
    const avatar = $("reunidos-stage-avatar");
    if (avatar) avatar.style.display = "none";
    const pr = video.play();
    if (pr && pr.catch)
      pr.catch((e) => {
        console.warn("[Reunidos] stage video.play():", e.message);
      });
  }

  // ─── updateRoomUI ────────────────────────────────────────────
  function updateRoomUI() {
    updateStage();
    updateParticipantsList();
    updateControls();
    updateCount();
    if (window.lucide) lucide.createIcons();
  }

  function updateStage() {
    const video = $("reunidos-stage-video");
    const avatar = $("reunidos-stage-avatar");
    const speakerLbl = $("reunidos-speaker-name");
    if (!video || !avatar) return;

    let speakerStream = null;
    let speakerNome = null;

    if (iAmSpeaker) {
      speakerNome = myName;
      speakerStream =
        isScreenSharing && screenStream
          ? screenStream
          : localStream && camOn
            ? localStream
            : null;
    } else {
      peers.forEach((p) => {
        if (p.isSpeaker) {
          speakerNome = p.nome;
          speakerStream = p.videoStream || null;
        }
      });
    }

    if (speakerStream) {
      attachSpeakerStream(speakerStream);
    } else {
      video.style.display = "none";
      avatar.style.display = "flex";
      avatar.textContent = speakerNome ? initials(speakerNome) : "🙏";
    }

    if (speakerLbl) {
      speakerLbl.textContent = speakerNome
        ? iAmSpeaker
          ? speakerNome + " (Você)"
          : speakerNome
        : "Aguardando palestrante...";
    }
  }

  function updateParticipantsList() {
    const list = $("reun-participants-list");
    if (!list) return;
    const admin = isAdmin();
    let rows = "";

    // Linha: eu mesmo
    const mySpkBadge = iAmSpeaker
      ? '<span class="reun-badge speaker">🎙️ anfitrião</span>'
      : "";
    const myAdmBadge = admin
      ? '<span class="reun-badge admin">⭐ admin</span>'
      : "";
    const myHandBadge = handRaised
      ? '<span class="reun-badge hand">✋</span>'
      : "";
    rows += `
      <div class="reun-participant-row">
        <span class="reun-avatar" style="width:1.5rem;height:1.5rem;font-size:.58rem">${esc(initials(myName))}</span>
        <span class="reun-pname">${esc(myName)} <span style="font-size:.62rem;color:#94a3b8">(Você)</span></span>
        ${mySpkBadge}${myAdmBadge}${myHandBadge}
      </div>`;

    // Sort: mão levantada primeiro
    const peerArr = Array.from(peers.entries()).sort(
      (a, b) => (b[1].handraise ? 1 : 0) - (a[1].handraise ? 1 : 0),
    );

    peerArr.forEach(([id, p]) => {
      const spkBadge = p.isSpeaker
        ? '<span class="reun-badge speaker">🎙️ anfitrião</span>'
        : "";
      const admBadge = p.isAdmin
        ? '<span class="reun-badge admin">⭐ admin</span>'
        : "";
      const handBadge = p.handraise
        ? '<span class="reun-badge hand">✋</span>'
        : "";

      let actions = "";
      // "Dar voz" só aparece se o peer levantou a mão E eu sou speaker ou admin
      if ((iAmSpeaker || admin) && p.handraise) {
        actions += `<button class="reun-ctrl-btn give-floor" onclick="window.Reunidos._giveFloor('${id}')">Dar voz</button>`;
      }
      // "Mudar anfitrião" — speaker ou admin pode tornar outro o anfitrião permanente
      if ((iAmSpeaker || admin) && !p.isSpeaker) {
        actions += `<button class="reun-ctrl-btn host-btn" onclick="window.Reunidos._transferHost('${id}')" title="Tornar anfitrião">🏠</button>`;
      }
      // Kick — só admin
      if (admin) {
        actions += `<button style="font-size:.63rem;padding:.22rem .48rem;border-radius:.4rem;background:rgba(239,68,68,.12);color:#dc2626;font-weight:700;border:none;cursor:pointer;flex-shrink:0"
          onclick="window.Reunidos._kick('${id}')">✕</button>`;
      }

      rows += `
        <div class="reun-participant-row">
          <span class="reun-avatar" style="width:1.5rem;height:1.5rem;font-size:.58rem">${esc(initials(p.nome))}</span>
          <span class="reun-pname">${esc(p.nome)}</span>
          ${spkBadge}${admBadge}${handBadge}
          ${actions}
        </div>`;
    });

    list.innerHTML = rows;
  }

  function updateControls() {
    const micBtn = $("reun-ctrl-mic");
    const camBtn = $("reun-ctrl-cam");
    const screenBtn = $("reun-ctrl-screen");
    const handBtn = $("reun-ctrl-hand");
    const assumeBtn = $("reun-ctrl-assume");

    if (micBtn) {
      const canUnmute = iAmSpeaker || countActiveMics() < 2;
      micBtn.disabled = !canUnmute && !micOn;
      micBtn.className = `reun-ctrl-btn ${micOn ? "on" : "off"}`;
      micBtn.innerHTML = `<i data-lucide="${micOn ? "mic" : "mic-off"}" class="w-4 h-4"></i><span>${micOn ? "Mic" : "Mudo"}</span>`;
    }
    if (camBtn) {
      camBtn.className = `reun-ctrl-btn ${camOn ? "on" : "off"}`;
      camBtn.innerHTML = `<i data-lucide="${camOn ? "video" : "video-off"}" class="w-4 h-4"></i><span>Câmera</span>`;
    }
    if (screenBtn) {
      // Compartilhar tela: só speaker, e só em desktop (getDisplayMedia indisponível no mobile)
      const canScreen =
        iAmSpeaker &&
        !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
      screenBtn.style.display = canScreen ? "" : "none";
      screenBtn.className = `reun-ctrl-btn ${isScreenSharing ? "screen-on" : "screen-off"}`;
      screenBtn.innerHTML = `<i data-lucide="monitor" class="w-4 h-4"></i><span>${isScreenSharing ? "Parar Tela" : "Tela"}</span>`;
    }
    if (handBtn) {
      // Levantar mão: só não-speaker
      handBtn.style.display = !iAmSpeaker ? "" : "none";
      handBtn.className = `reun-ctrl-btn ${handRaised ? "hand-on" : "hand-off"}`;
      handBtn.innerHTML = `✋ <span>${handRaised ? "Baixar mão" : "Levantar mão"}</span>`;
    }
    if (assumeBtn) {
      // "Retomar voz" (quem já foi speaker) ou "Assumir" (admin)
      const showAssume = !iAmSpeaker && (isAdmin() || hadSpeakerRole);
      assumeBtn.style.display = showAssume ? "" : "none";
      assumeBtn.className = "reun-ctrl-btn assume";
      assumeBtn.innerHTML = `🎙️ <span>${isAdmin() ? "Assumir palestrante" : "Retomar voz"}</span>`;
    }
  }

  function updateCount() {
    const el = $("reunidos-room-count");
    if (el) el.textContent = peers.size + 1;
  }

  function togglePanel(which) {
    if (which === "participants") {
      participantsPanelOpen = !participantsPanelOpen;
      const body = document.querySelector(
        "#reun-participants-panel .reun-panel-body",
      );
      const toggle = $("reun-participants-toggle");
      if (body) body.style.display = participantsPanelOpen ? "" : "none";
      if (toggle) toggle.textContent = participantsPanelOpen ? "▲" : "▼";
    } else {
      chatPanelOpen = !chatPanelOpen;
      const body = document.querySelector("#reun-chat-panel .reun-panel-body");
      const inputRow = $("reun-chat-input-row");
      const toggle = $("reun-chat-toggle");
      if (body) body.style.display = chatPanelOpen ? "" : "none";
      if (inputRow) inputRow.style.display = chatPanelOpen ? "" : "none";
      if (toggle) toggle.textContent = chatPanelOpen ? "▲" : "▼";
    }
  }

  // ════════════════════════════════════════════════════════════
  // HOOKS DE ABA
  // ════════════════════════════════════════════════════════════
  function onOpen() {
    injectStyles();
    const urlRoomId = getRoomIdFromUrl();
    if (urlRoomId && !inRoom) {
      const d = ensureFirebase();
      if (d) {
        startLobbyListener();
        d.ref(`reunidos/rooms/${urlRoomId}/meta`).once("value", (snap) => {
          const meta = snap.val();
          if (meta) {
            selectedRoomId = urlRoomId;
            selectedRoomMeta = meta;
            showEnterPanel(meta);
          } else {
            toast("Sala não encontrada.");
            clearRoomUrl();
            startLobbyListener();
          }
        });
      }
      return;
    }
    if (!inRoom) startLobbyListener();
  }

  function onClose() {
    if (inRoom) leaveRoom();
    else stopLobbyListener();
  }

  // ════════════════════════════════════════════════════════════
  // WIRE UP
  // ════════════════════════════════════════════════════════════
  function wire() {
    injectStyles();

    const enter = $("reunidos-entrar");
    if (enter) enter.addEventListener("click", enterRoom);

    const nameInput = $("reunidos-nome");
    if (nameInput) {
      try {
        nameInput.value = localStorage.getItem("reunidos_nome") || "";
      } catch (e) {}
      nameInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") enterRoom();
      });
    }

    const newRoomBtn = $("reunidos-new-room-btn");
    if (newRoomBtn) newRoomBtn.addEventListener("click", showCreateRoomForm);

    const confirmCreate = $("reunidos-confirm-create-room");
    if (confirmCreate) confirmCreate.addEventListener("click", createRoom);

    const cancelCreate = $("reunidos-cancel-create-room");
    if (cancelCreate)
      cancelCreate.addEventListener("click", () => {
        const wrap = $("reunidos-create-room-wrap");
        if (wrap) wrap.classList.add("hidden");
      });

    const backBtn = $("reunidos-back-to-list");
    if (backBtn) backBtn.addEventListener("click", goBackToRoomList);

    // Limpeza ao fechar/recarregar — NÃO cancela onDisconnect (rede de segurança)
    const onUnload = () => {
      if (!inRoom) return;
      if (localStream)
        localStream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch (e) {}
        });
      try {
        myUserRef && myUserRef.remove();
      } catch (e) {}
      try {
        mySignalRef && mySignalRef.remove();
      } catch (e) {}
    };
    window.addEventListener("beforeunload", onUnload);
    window.addEventListener("pagehide", onUnload);
  }

  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", wire);
  else wire();

  // API pública
  window.Reunidos = {
    onOpen,
    onClose,
    enterRoom,
    leaveRoom,
    toggleMic,
    toggleCam,
    startGlobalPresence,
    _selectRoom: selectRoom,
    _deleteRoom: deleteRoom,
    _kick: kickParticipant,
    _giveFloor: giveFloorTo,
    _transferHost: transferHost,
    _assumeSpeaker: assumeSpeaker,
    _raiseHand: raiseHand,
    _toggleScreen: toggleScreenShare,
    _togglePanel: togglePanel,
    _sendChat: sendChatMessage,
  };
})();
