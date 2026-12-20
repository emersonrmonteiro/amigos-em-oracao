// ============================================================
// REUNIDOS.JS — Sala de reunião com áudio e vídeo (WebRTC)
// ------------------------------------------------------------
// Sinalização e presença via Firebase Realtime Database (grátis).
// A mídia (áudio/vídeo) trafega P2P entre os navegadores via
// WebRTC — não passa por um servidor e não custa nada.
//
// Arquitetura "mesh": cada participante conecta-se diretamente
// a todos os outros. Ideal para grupos pequenos de oração.
//
// Regra de iniciação (evita "glare"/ofertas duplicadas):
//   quem entrou ANTES (joinedAt menor) faz a oferta para quem
//   entrou depois. Empate de joinedAt é desempatado por userId.
// ============================================================

(function () {
  "use strict";
  if (window.Reunidos) return; // evita carregar duas vezes

  // ---------- Caminhos no Realtime Database ----------
  const USERS_PATH = "reunidos/users";
  const SIGNAL_PATH = "reunidos/signal";
  const HEARTBEAT_MS = 8000; // atualiza "vi agora" a cada 8s
  const STALE_MS = 40000; // > 40s sem sinal = sumiu (tolerante a rede móvel)

  // Servidores ICE. Começa só com STUN (Google, grátis). Se o admin
  // configurar window.REUNIDOS_TURN (conta gratuita Metered Open Relay),
  // adicionamos servidores TURN para atravessar NATs restritivas.
  let rtcConfig = {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun2.l.google.com:19302" },
    ],
  };

  // Busca credenciais TURN (efêmeras) se configurado. Best-effort.
  async function loadIceServers() {
    const t = window.REUNIDOS_TURN;
    if (!t || !t.apiBase || !t.apiKey) return;
    try {
      const res = await fetch(
        `${t.apiBase}/api/v1/turn/credentials?apiKey=${encodeURIComponent(t.apiKey)}`,
      );
      const ice = await res.json();
      if (Array.isArray(ice) && ice.length) {
        rtcConfig = { iceServers: [...ice, ...rtcConfig.iceServers] };
        console.log("[Reunidos] TURN carregado:", ice.length, "servidor(es).");
      }
    } catch (e) {
      console.warn("[Reunidos] falha ao buscar TURN:", e.message);
    }
  }

  // ---------- Estado ----------
  let db = null;
  let myId = null;
  let myName = "";
  let myUserRef = null;
  let mySignalRef = null;
  let usersRef = null;
  let localStream = null;
  let micOn = true;
  let camOn = true;
  let joinedAt = 0;
  let inRoom = false;
  let leaving = false;
  let heartbeatTimer = null;
  let previewRef = null;

  // remoteId -> { pc, nome, entrouEm, mic, cam, stream }
  const peers = new Map();
  // id -> { el, video, avatar, name, mic, cam }
  const tiles = new Map();

  // ---------- Utilidades ----------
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

  function initials(nome) {
    const partes = (nome || "Irmão").trim().split(/\s+/);
    if (partes.length === 1) return partes[0].slice(0, 2).toUpperCase();
    return (partes[0][0] + partes[partes.length - 1][0]).toUpperCase();
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(
      /[&<>"]/g,
      (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
    );
  }

  // ---------- Injeção de CSS (feature autocontida) ----------
  function injectStyles() {
    if (document.getElementById("reunidos-styles")) return;
    const css = `
      .reunidos-tile {
        position: relative;
        border-radius: 1.25rem;
        overflow: hidden;
        background: #1a1530;
        border: 1px solid rgba(148,163,184,.18);
        box-shadow: 0 10px 30px -12px rgba(0,0,0,.45);
        aspect-ratio: 4/3;
        display:flex; flex-direction:column;
      }
      .reunidos-tile .rt-media { position:relative; flex:1; min-height:0; background:#0e0a1c; }
      .reunidos-tile video { width:100%; height:100%; object-fit:cover; display:block; }
      .reunidos-tile.local video { transform: scaleX(-1); }
      .reunidos-tile.cam-off video { display:none; }
      .reunidos-avatar {
        position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
        font-family:'Nunito',sans-serif; font-weight:900; font-size:2.4rem;
        color:#fff;
        background:linear-gradient(135deg,#4a2489,#6c3fc5);
      }
      .reunidos-tile.cam-off .reunidos-avatar { display:flex; }
      .reunidos-tile:not(.cam-off) .reunidos-avatar { display:none; }
      .reunidos-tile .rt-bar {
        position:absolute; left:0; right:0; bottom:0;
        display:flex; align-items:center; justify-content:space-between;
        padding:.45rem .7rem; gap:.4rem;
        background:linear-gradient(to top, rgba(0,0,0,.78), rgba(0,0,0,0));
        font-size:.78rem; font-weight:700; color:#fff;
      }
      .reunidos-tile .rt-name { display:flex; align-items:center; gap:.35rem; min-width:0; }
      .reunidos-tile .rt-name span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%; }
      .reunidos-badge { font-size:.6rem; background:rgba(108,63,197,.9); padding:.05rem .4rem; border-radius:.5rem; }
      .reunidos-tile .rt-inds { display:flex; gap:.3rem; }
      .reunidos-ind {
        width:1.55rem; height:1.55rem; border-radius:.6rem; display:flex; align-items:center; justify-content:center;
        background:rgba(255,255,255,.14);
      }
      .reunidos-ind.on { background:rgba(34,197,94,.85); }
      .reunidos-ind.off { background:rgba(239,68,68,.85); }
      .reunidos-tile.speaking { box-shadow:0 0 0 3px rgba(108,63,197,.9), 0 10px 30px -12px rgba(0,0,0,.45); }
      .reunidos-empty {
        grid-column:1/-1; text-align:center; padding:2.5rem 1rem; color:#94a3b8; font-weight:700;
      }
      .reunidos-tile .rt-status {
        position:absolute; top:.5rem; left:.5rem; z-index:3;
        display:flex; align-items:center; gap:.35rem;
        font-size:.62rem; font-weight:800; letter-spacing:.02em;
        padding:.2rem .5rem; border-radius:.5rem; color:#fff;
        background:rgba(0,0,0,.55); backdrop-filter:blur(4px);
        pointer-events:none;
      }
      .reunidos-tile .rt-status.s-ok { display:none; }
      .reunidos-tile .rt-status.s-warn { background:rgba(0,0,0,.55); }
      .reunidos-tile .rt-status.s-bad { background:rgba(239,68,68,.9); }
      .rt-status-dot {
        width:.45rem; height:.45rem; border-radius:50%; flex:none;
        background:#f59e0b;
        animation: rtPulse 1.2s ease-in-out infinite;
      }
      .rt-status.s-bad .rt-status-dot { background:#ef4444; animation:none; }
      @keyframes rtPulse {
        0%,100% { opacity:1; transform:scale(1); }
        50%      { opacity:.35; transform:scale(.65); }
      }
      .reunidos-tile .rt-kick {
        position:absolute; top:.5rem; right:.5rem; z-index:4;
        display:none; align-items:center; justify-content:center;
        width:2rem; height:2rem; border-radius:.6rem; cursor:pointer;
        background:rgba(239,68,68,.92); color:#fff; border:none; font-size:1rem; line-height:1;
        box-shadow:0 2px 8px rgba(0,0,0,.3);
      }
      .reunidos-tile.admin .rt-kick { display:flex; }
    `;
    const st = document.createElement("style");
    st.id = "reunidos-styles";
    st.textContent = css;
    document.head.appendChild(st);
  }

  // ---------- Firebase (lazy, reaproveita instância do app) ----------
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

  // ---------- Pré-visualização (lobby): quantos estão na sala ----------
  function startPreview() {
    const d = ensureFirebase();
    if (!d) return;
    previewRef = d.ref(USERS_PATH);
    previewRef.on("value", (snap) => {
      const all = snap.val() || {};
      const n = Object.keys(all).filter((k) => {
        const u = all[k];
        return u && Date.now() - (u.lastSeen || u.entrouEm || 0) < STALE_MS;
      }).length;
      const el = $("reunidos-preview-count");
      if (el)
        el.textContent =
          n > 0
            ? `${n} ${n === 1 ? "pessoa está" : "pessoas estão"} na sala agora`
            : "Ninguém na sala no momento — seja o primeiro a entrar!";
    });
  }

  function stopPreview() {
    if (previewRef) {
      previewRef.off();
      previewRef = null;
    }
  }

  // ---------- Aquisição de mídia ----------
  async function acquireMedia() {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 } },
        audio: { echoCancellation: true, noiseSuppression: true },
      });
    } catch (e) {
      try {
        // sem câmera — só áudio
        return await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch (e2) {
        return null; // presença apenas (sem áudio/vídeo)
      }
    }
  }

  // ---------- Entrar na sala ----------
  async function enterRoom() {
    if (inRoom) return;
    db = ensureFirebase();
    if (!db) {
      toast("⚠️ Não foi possível conectar ao servidor.");
      return;
    }

    // Carrega TURN se configurado (antes de criar qualquer conexão P2P)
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

    localStream = await acquireMedia();
    micOn = !!(localStream && localStream.getAudioTracks().length);
    camOn = !!(localStream && localStream.getVideoTracks().length);
    // começa com microfone aberto e câmera conforme disponível
    if (localStream) {
      localStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
      localStream.getVideoTracks().forEach((t) => (t.enabled = camOn));
    }

    joinedAt = Date.now();

    // troca lobby <-> sala
    $("reunidos-lobby")?.classList.add("hidden");
    $("reunidos-room")?.classList.remove("hidden");
    stopPreview();

    renderLocalTile();
    updateControls();

    // presença
    myUserRef = db.ref(USERS_PATH + "/" + myId);
    mySignalRef = db.ref(SIGNAL_PATH + "/" + myId);
    usersRef = db.ref(USERS_PATH);

    try {
      await myUserRef.set({
        nome: myName,
        entrouEm: joinedAt,
        lastSeen: Date.now(),
        mic: micOn,
        cam: camOn,
      });
      myUserRef.onDisconnect().remove();
      mySignalRef.onDisconnect().remove();

      // escuta usuários e a minha caixa de sinalização
      usersRef.on("value", onUsers);
      mySignalRef.on("child_added", onSignal);
      // detecta se um admin remover meu nó de presença
      myUserRef.on("value", onMyPresence);

      // heartbeat
      heartbeatTimer = setInterval(() => {
        if (myUserRef)
          myUserRef.update({ lastSeen: Date.now(), mic: micOn, cam: camOn });
      }, HEARTBEAT_MS);

      inRoom = true;
    } catch (e) {
      console.warn("[Reunidos] erro ao entrar na sala:", e);
      toast(
        "⚠️ Não foi possível entrar (permissão do banco). Verifique as regras do Realtime Database para o nó 'reunidos'.",
      );
      // reverte a UI para o lobby
      $("reunidos-room")?.classList.add("hidden");
      $("reunidos-lobby")?.classList.remove("hidden");
      if (localStream) {
        localStream.getTracks().forEach((t) => t.stop());
        localStream = null;
      }
      tiles.forEach((t) => t.el.remove());
      tiles.clear();
      startPreview();
      return;
    }

    if (btn) {
      btn.disabled = false;
      btn.textContent = "Entrar na Sala";
    }
    updateCount();
    if (window.lucide) lucide.createIcons();
  }

  // ---------- Lista de usuários ----------
  function onUsers(snap) {
    const all = snap.val() || {};
    const now = Date.now();
    const vivos = new Set();
    const sumidos = [];

    Object.keys(all).forEach((id) => {
      if (id === myId) return;
      const u = all[id] || {};
      const age = now - (u.lastSeen || u.entrouEm || now);
      if (age > STALE_MS) {
        // nó "congelado": o dono saiu sem limpar — remove para todo mundo
        sumidos.push(id);
        return;
      }
      vivos.add(id);
      if (!peers.has(id)) {
        ensurePeer(id, u);
        maybeInitiate(id, u);
      } else {
        const p = peers.get(id);
        p.nome = u.nome || p.nome;
        p.mic = !!u.mic;
        p.cam = !!u.cam;
      }
    });

    // remove os que saíram (cópia p/ não alterar o Map durante a iteração)
    const remover = [];
    peers.forEach((_, id) => {
      if (!vivos.has(id)) remover.push(id);
    });
    remover.forEach((id) => removePeer(id));
    sumidos.forEach((id) => {
      removePeer(id);
      if (db)
        db.ref(USERS_PATH + "/" + id)
          .remove()
          .catch(() => {});
    });

    renderParticipants();
    updateCount();
    if (window.lucide) lucide.createIcons();
  }

  function shouldInitiate(remoteId, remote) {
    const r = (remote && remote.entrouEm) || 0;
    if (joinedAt !== r) return joinedAt < r;
    return myId < remoteId;
  }

  function ensurePeer(remoteId, remote) {
    let p = peers.get(remoteId);
    if (p) return p;
    const pc = new RTCPeerConnection(rtcConfig);

    // Elemento Audio() separado para o áudio remoto.
    // Browsers bloqueiam autoplay de <video> com áudio, mas permitem Audio()
    // após qualquer interação do usuário (o clique em "Entrar na Sala" é suficiente).
    const audioEl = new Audio();
    audioEl.autoplay = true;

    p = {
      pc,
      nome: (remote && remote.nome) || "Irmão",
      entrouEm: (remote && remote.entrouEm) || 0,
      mic: !!(remote && remote.mic),
      cam: !!(remote && remote.cam),
      videoStream: null, // MediaStream com apenas trilhas de vídeo (vai para o <video muted>)
      audioEl, // Audio() com as trilhas de áudio remotas
      audioStream: null, // MediaStream com trilhas de áudio (alimenta audioEl)
      iceState: "new",
      initiated: false,
      pendingIce: [],
    };

    // Adiciona minhas trilhas locais na conexão.
    // Se não tiver stream local, declara transceivers recvonly para garantir
    // que a negociação inclua áudio e vídeo mesmo sem câmera/mic.
    if (localStream) {
      localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
    } else {
      pc.addTransceiver("audio", { direction: "recvonly" });
      pc.addTransceiver("video", { direction: "recvonly" });
    }

    pc.ontrack = (ev) => {
      const track = ev.track;
      console.log(
        "[Reunidos] trilha recebida de",
        remoteId,
        "— tipo:",
        track.kind,
      );

      if (track.kind === "audio") {
        // Áudio vai para o objeto Audio() — contorna a política de autoplay
        if (!p.audioStream) p.audioStream = new MediaStream();
        if (!p.audioStream.getTracks().includes(track))
          p.audioStream.addTrack(track);
        if (audioEl.srcObject !== p.audioStream) {
          audioEl.srcObject = p.audioStream;
        }
        audioEl.play().catch(() => {});
      } else {
        // Vídeo vai para o <video muted> no tile
        if (!p.videoStream) p.videoStream = new MediaStream();
        if (!p.videoStream.getTracks().includes(track))
          p.videoStream.addTrack(track);
        attachVideoStream(remoteId, p.videoStream);
      }
      renderParticipants();
    };

    pc.onicecandidate = (ev) => {
      if (ev.candidate)
        sendSignal(remoteId, { type: "ice", data: ev.candidate });
    };
    pc.oniceconnectionstatechange = () => {
      p.iceState = pc.iceConnectionState;
      console.log("[Reunidos] ICE", remoteId, "=", pc.iceConnectionState);
      renderParticipants();
    };
    pc.onconnectionstatechange = () => {
      console.log(
        "[Reunidos] connectionState",
        remoteId,
        "=",
        pc.connectionState,
      );
      const state = pc.connectionState;

      // Limpa timer anterior se existir
      if (p.reconnectTimer) {
        clearTimeout(p.reconnectTimer);
        p.reconnectTimer = null;
      }

      if ((state === "failed" || state === "disconnected") && inRoom) {
        // Aguarda 2s antes de tentar — evita reagir a quedas momentâneas de rede
        p.reconnectTimer = setTimeout(async () => {
          if (!inRoom || !peers.has(remoteId)) return;
          // Verifica se ainda está em estado ruim
          if (
            pc.connectionState !== "failed" &&
            pc.connectionState !== "disconnected"
          )
            return;

          // Ambos os lados tentam restart; quem for iniciador vence (o outro descarta a offer duplicada)
          if (!p.initiated) return; // só o iniciador envia a nova offer

          console.log(
            "[Reunidos] ICE restart para",
            remoteId,
            "| tentativa:",
            (p.restartCount || 0) + 1,
          );
          p.restartCount = (p.restartCount || 0) + 1;

          try {
            const offer = await p.pc.createOffer({ iceRestart: true });
            await p.pc.setLocalDescription(offer);
            sendSignal(remoteId, {
              type: "offer",
              data: p.pc.localDescription,
            });
          } catch (e) {
            console.warn("[Reunidos] ICE restart falhou:", e.message);
          }
        }, 2000);
      }

      if (state === "connected" || state === "completed") {
        p.restartCount = 0; // reseta contador ao reconectar
      }
    };
    peers.set(remoteId, p);
    // Observação: não há mais "desistir" temporizado — isso causava o ciclo
    // de "cai e volta" e apagava o nó do outro participante. Nós realmente
    // sumidos são podados pelo stale (lastSeen > STALE_MS) em onUsers.
    // Quem não conecta (NAT) mantém-se em "Conectando…/Falhou" e o ICE tenta
    // reiniciar uma vez via onconnectionstatechange.
    return p;
  }

  async function maybeInitiate(remoteId, remote) {
    if (!shouldInitiate(remoteId, remote)) {
      console.log(
        "[Reunidos] esperando oferta de",
        remoteId,
        "(eles são iniciadores)",
      );
      return;
    }
    const p = peers.get(remoteId);
    if (!p || p.initiated) return;
    p.initiated = true;
    console.log(
      "[Reunidos] sou o iniciador para",
      remoteId,
      "| meu joinedAt:",
      joinedAt,
      "| deles:",
      remote && remote.entrouEm,
    );
    try {
      const offer = await p.pc.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      });
      await p.pc.setLocalDescription(offer);
      console.log("[Reunidos] offer -> enviando para", remoteId);
      sendSignal(remoteId, { type: "offer", data: p.pc.localDescription });
    } catch (e) {
      console.warn("[Reunidos] offer falhou:", e);
    }
  }

  // ---------- Sinalização ----------
  function sendSignal(toId, msg) {
    if (!db) return;
    // Serializa explicitamente como plain object — o Firebase pode descartar
    // propriedades de objetos nativos (RTCSessionDescription, RTCIceCandidate)
    let data = msg.data;
    if (data && typeof data === "object") {
      if (typeof data.toJSON === "function") {
        data = data.toJSON();
      } else {
        data = JSON.parse(JSON.stringify(data));
      }
    }
    db.ref(SIGNAL_PATH + "/" + toId).push({
      from: myId,
      type: msg.type,
      data,
      ts: Date.now(),
    });
  }

  function onSignal(snap) {
    const msg = snap.val();
    snap.ref.remove(); // consome a mensagem
    if (!msg || !msg.from) return;
    const from = msg.from;
    if (from === myId) return;
    console.log("[Reunidos] sinal recebido:", msg.type, "de", from);
    if (msg.type === "offer" || msg.type === "answer") {
      console.log(
        "[Reunidos] data.type =",
        msg.data && msg.data.type,
        "| data.sdp existe:",
        !!(msg.data && msg.data.sdp),
      );
    }
    const p = ensurePeer(from, null);
    const pc = p.pc;
    try {
      if (msg.type === "offer") {
        console.log(
          "[Reunidos] offer <- processando",
          from,
          "| signalingState:",
          pc.signalingState,
        );
        (async () => {
          try {
            await pc.setRemoteDescription(new RTCSessionDescription(msg.data));
            console.log(
              "[Reunidos] setRemoteDescription OK | signalingState:",
              pc.signalingState,
            );
            flushIce(from);
            console.log("[Reunidos] criando answer...");
            const answer = await pc.createAnswer();
            console.log("[Reunidos] setLocalDescription (answer)...");
            await pc.setLocalDescription(answer);
            console.log("[Reunidos] answer -> enviando para", from);
            sendSignal(from, { type: "answer", data: answer });
          } catch (e) {
            console.error(
              "[Reunidos] ERRO processando offer:",
              e.name,
              "-",
              e.message,
              e,
            );
          }
        })();
      } else if (msg.type === "answer") {
        console.log(
          "[Reunidos] answer <- processando",
          from,
          "| signalingState:",
          pc.signalingState,
        );
        pc.setRemoteDescription(new RTCSessionDescription(msg.data))
          .then(() => {
            console.log("[Reunidos] answer aplicado OK para", from);
            flushIce(from);
          })
          .catch((e) => console.warn("[Reunidos] setRemote(answer) ERRO:", e));
      } else if (msg.type === "ice") {
        if (pc.remoteDescription) {
          pc.addIceCandidate(new RTCIceCandidate(msg.data)).catch((e) =>
            console.warn("[Reunidos] addIce ERRO:", e),
          );
        } else {
          p.pendingIce.push(msg.data);
        }
      }
    } catch (e) {
      console.warn("[Reunidos] signal erro geral:", e);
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

  // ---------- Controles ----------
  function toggleMic() {
    if (!localStream) return;
    micOn = !micOn;
    localStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
    if (myUserRef) myUserRef.update({ mic: micOn });
    updateControls();
    updateTile("local", { cam: camOn, mic: micOn });
  }

  function toggleCam() {
    if (!localStream || !localStream.getVideoTracks().length) {
      // sem trilha de vídeo — tenta adquirir agora
      acquireMedia().then((s) => {
        if (!s || !s.getVideoTracks().length) return;
        const vt = s.getVideoTracks()[0];
        localStream.addTrack(vt);
        const precisamRenegociar = [];
        peers.forEach((p, id) => {
          const sender = p.pc
            .getSenders()
            .find((sd) => sd.track && sd.track.kind === "video");
          if (sender) {
            sender.replaceTrack(vt);
          } else {
            p.pc.addTrack(vt, localStream);
            precisamRenegociar.push(id);
          }
        });
        camOn = true;
        if (myUserRef) myUserRef.update({ cam: true });
        updateControls();
        updateTile("local", { cam: true, mic: micOn });
        // renegocia com quem não tinha trilha de vídeo
        precisamRenegociar.forEach(async (id) => {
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
    updateControls();
    updateTile("local", { cam: camOn, mic: micOn });
  }

  // ---------- Tiles (vídeo) ----------
  function ensureTile(id, isLocal) {
    if (tiles.has(id)) return tiles.get(id);
    const el = document.createElement("div");
    el.className = "reunidos-tile" + (isLocal ? " local" : "");
    el.dataset.id = id;
    el.innerHTML = `
      <div class="rt-media">
        <video autoplay playsinline muted></video>
        <div class="reunidos-avatar"></div>
        ${
          isLocal
            ? ""
            : '<span class="rt-status s-warn">Conectando…</span>' +
              '<button class="rt-kick" title="Remover participante (admin)">✕</button>'
        }
      </div>
      <div class="rt-bar">
        <span class="rt-name"><span class="rt-nametext"></span>${
          isLocal ? '<span class="reunidos-badge">Você</span>' : ""
        }</span>
        <span class="rt-inds">
          <span class="reunidos-ind mic" title="Microfone"></span>
          <span class="reunidos-ind cam" title="Câmera"></span>
        </span>
      </div>`;
    const grid = $("reunidos-grid");
    if (grid) grid.appendChild(el);
    const data = {
      el,
      video: el.querySelector("video"),
      avatar: el.querySelector(".reunidos-avatar"),
      nameText: el.querySelector(".rt-nametext"),
      micEl: el.querySelector(".reunidos-ind.mic"),
      camEl: el.querySelector(".reunidos-ind.cam"),
      statusEl: el.querySelector(".rt-status"),
      kickEl: el.querySelector(".rt-kick"),
    };
    if (!isLocal && data.kickEl) {
      data.kickEl.addEventListener("click", (e) => {
        e.stopPropagation();
        kickParticipant(id);
      });
    }
    tiles.set(id, data);
    return data;
  }

  function indHtml(kind, on) {
    const icon =
      kind === "mic" ? (on ? "mic" : "mic-off") : on ? "video" : "video-off";
    return `<i data-lucide="${icon}" class="w-3.5 h-3.5"></i>`;
  }

  function statusInfo(p) {
    if (!p) return { txt: "", cls: "", dot: false };
    if (p.videoStream || p.audioStream)
      return { txt: "", cls: "s-ok", dot: false };
    const s = p.iceState || "new";
    if (s === "connected" || s === "completed")
      return { txt: "", cls: "s-ok", dot: false };
    if (s === "failed") return { txt: "Falhou", cls: "s-bad", dot: true };
    if (s === "disconnected")
      return { txt: "Reconectando", cls: "s-warn", dot: true };
    return { txt: "Conectando", cls: "s-warn", dot: true };
  }

  function updateTile(id, info) {
    const t = ensureTile(id, id === "local");
    const p = id === "local" ? null : peers.get(id);
    const nome =
      id === "local"
        ? myName
        : (info && info.nome) || (p || {}).nome || "Irmão";
    t.nameText.textContent = nome;
    t.avatar.textContent = initials(nome);
    const cam = !!(info && info.cam);
    const mic = !!(info && info.mic);
    t.el.classList.toggle("cam-off", !cam);
    t.micEl.className = "reunidos-ind mic " + (mic ? "on" : "off");
    t.camEl.className = "reunidos-ind cam " + (cam ? "on" : "off");
    t.micEl.innerHTML = indHtml("mic", mic);
    t.camEl.innerHTML = indHtml("cam", cam);
    // status (somente remoto) + botão de remover (admin)
    if (t.statusEl && p) {
      const st = statusInfo(p);
      t.statusEl.className = "rt-status " + st.cls;
      t.statusEl.innerHTML = st.dot
        ? `<span class="rt-status-dot"></span>${st.txt}`
        : "";
    }
    t.el.classList.toggle("admin", id !== "local" && isAdmin());
    if (window.lucide) lucide.createIcons();
  }

  function attachVideoStream(id, stream) {
    const t = ensureTile(id, false);
    if (t.video.srcObject !== stream) t.video.srcObject = stream;
    // garante o play (autoplay em elemento criado dinamicamente às vezes falha)
    const pr = t.video.play();
    if (pr && pr.catch) pr.catch(() => {});
  }

  function renderLocalTile() {
    ensureTile("local", true);
    updateTile("local", { cam: camOn, mic: micOn });
    const t = tiles.get("local");
    if (localStream) {
      t.video.srcObject = localStream;
      const pr = t.video.play();
      if (pr && pr.catch) pr.catch(() => {});
    }
  }

  function renderParticipants() {
    // local
    updateTile("local", { cam: camOn, mic: micOn });
    // remotos
    peers.forEach((p, id) => {
      updateTile(id, { nome: p.nome, cam: p.cam, mic: p.mic });
      if (p.videoStream) attachVideoStream(id, p.videoStream);
    });
    // limpa tiles de quem saiu
    tiles.forEach((t, id) => {
      if (id === "local") return;
      if (!peers.has(id)) {
        t.el.remove();
        tiles.delete(id);
      }
    });
    // estado vazio
    const empty = $("reunidos-empty");
    if (empty) empty.style.display = peers.size === 0 ? "block" : "none";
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
      if (p.reconnectTimer) {
        clearTimeout(p.reconnectTimer);
      }
    }
    peers.delete(id);
    const t = tiles.get(id);
    if (t) {
      t.el.remove();
      tiles.delete(id);
    }
  }

  function updateControls() {
    const micBtn = $("reunidos-mic");
    const camBtn = $("reunidos-cam");
    if (micBtn) {
      micBtn.style.backgroundColor = micOn ? "#475569" : "#e11d48";
      micBtn.innerHTML =
        `<i data-lucide="${micOn ? "mic" : "mic-off"}" class="w-4 h-4"></i>` +
        `<span class="btn-label">${micOn ? "Mic ligado" : "Mic mudo"}</span>`;
    }
    if (camBtn) {
      camBtn.style.backgroundColor = camOn ? "#475569" : "#e11d48";
      camBtn.innerHTML =
        `<i data-lucide="${camOn ? "video" : "video-off"}" class="w-4 h-4"></i>` +
        `<span class="btn-label">${camOn ? "Câmera on" : "Câmera off"}</span>`;
    }
    if (window.lucide) lucide.createIcons();
  }

  function updateCount() {
    const c = $("reunidos-count");
    if (c) {
      const n = peers.size + 1;
      c.textContent = `${n} ${n === 1 ? "participante" : "participantes"}`;
    }
  }

  // ---------- Admin: remover participante ----------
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

  function kickParticipant(id) {
    if (!db || !isAdmin()) return;
    db.ref(USERS_PATH + "/" + id)
      .remove()
      .catch(() => {});
    db.ref(SIGNAL_PATH + "/" + id)
      .remove()
      .catch(() => {});
    removePeer(id);
    renderParticipants();
    updateCount();
    toast("Participante removido da sala.");
  }

  // Detecção: se meu nó de presença for apagado por alguém (admin), saio.
  function onMyPresence(snap) {
    if (inRoom && !leaving && snap.exists() === false) {
      leaving = true;
      toast("Você foi removido da sala por um administrador.");
      leaveRoom();
    }
  }

  // ---------- Sair ----------
  function leaveRoom() {
    if (!inRoom) return;
    leaving = true;
    try {
      if (usersRef) usersRef.off();
      if (mySignalRef) mySignalRef.off();
      if (myUserRef) myUserRef.off();
    } catch (e) {}
    peers.forEach((p, id) => {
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
    // remove TODOS os tiles (inclusive o local) do DOM
    tiles.forEach((t) => t.el.remove());
    tiles.clear();

    if (localStream) {
      localStream.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch (e) {}
      });
      localStream = null;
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
    if (window.lucide) lucide.createIcons();
    inRoom = false;
    leaving = false;
    $("reunidos-room")?.classList.add("hidden");
    $("reunidos-lobby")?.classList.remove("hidden");
    startPreview();
  }

  // ---------- Hooks de aba ----------
  function onOpen() {
    injectStyles();
    if (!inRoom) startPreview();
  }

  function onClose() {
    if (inRoom) leaveRoom();
    else stopPreview();
  }

  // ---------- Liga os botões ----------
  function wire() {
    const enter = $("reunidos-entrar");
    if (enter) enter.addEventListener("click", enterRoom);
    const leave = $("reunidos-sair");
    if (leave) leave.addEventListener("click", leaveRoom);
    const mic = $("reunidos-mic");
    if (mic) mic.addEventListener("click", toggleMic);
    const cam = $("reunidos-cam");
    if (cam) cam.addEventListener("click", toggleCam);
    const nameInput = $("reunidos-nome");
    if (nameInput) {
      try {
        nameInput.value = localStorage.getItem("reunidos_nome") || "";
      } catch (e) {}
      nameInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") enterRoom();
      });
    }
    // limpeza ao fechar/recarregar a aba:
    // NÃO cancela o onDisconnect — ele é a rede de segurança no reload/close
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
  };
})();
