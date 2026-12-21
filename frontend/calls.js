import {
  formatCallDuration,
  renderCallOverlayView,
  renderIncomingCallBanner,
} from './calls-ui.js';
import {
  DEFAULT_ADAPTIVE_BITRATE,
  STATS_POLL_INTERVAL_MS,
  acquireLocalMedia,
  applyAdaptiveBitrateForPeers,
  chooseAdaptiveVideoBitrate,
  computeCallQuality,
  createIceResilienceController,
  normalizeCallConfig,
  normalizeIceServers,
  pollPeersCallStats,
  processCallSignalMessage,
  replacePeerVideoTrack,
  stopMediaStreamTracks,
} from './calls-quality.js';

export {
  DEFAULT_ADAPTIVE_BITRATE,
  chooseAdaptiveVideoBitrate,
  computeCallQuality,
  formatCallDuration,
  normalizeCallConfig,
  normalizeIceServers,
};

export function createCallController({
  state,
  dom,
  api,
  realtime,
  showToast,
}) {
  let localStream = null;
  let screenStream = null;
  let callConfig = null;
  let callConfigExpiresMs = 0;
  let timerId = null;
  let statsTimerId = null;
  let startedMs = 0;
  let localAudioEnabled = true;
  let localVideoEnabled = false;
  let localScreenEnabled = false;
  let activeChatId = null;
  let activeCallId = null;
  let callQuality = null;
  let isReconnecting = false;
  let participants = new Map();
  const peers = new Map();
  const remoteStreams = new Map();
  const pendingIce = new Map();
  const prevInboundStats = new Map();
  const activeCallsByChat = new Map();

  function stopTimer() {
    if (timerId) {
      clearInterval(timerId);
      timerId = null;
    }
  }

  function startTimer(startedAtIso) {
    stopTimer();
    const parsed = startedAtIso ? Date.parse(startedAtIso) : NaN;
    startedMs = Number.isFinite(parsed) ? parsed : Date.now();
    const tick = () => {
      const el = dom.callOverlay?.querySelector('#callTimer');
      if (el) el.textContent = formatCallDuration((Date.now() - startedMs) / 1000);
    };
    tick();
    timerId = setInterval(tick, 1000);
  }

  function getChatTitle(chatId) {
    const entry = (state.chats || []).find((c) => c.chat && Number(c.chat.id) === Number(chatId));
    return entry?.chat?.title || `Чат #${chatId}`;
  }

  function renderIncoming() {
    renderIncomingCallBanner({
      incomingBanner: dom.incomingCallBanner,
      incoming: state.incomingCall,
      activeChatId,
      getChatTitle,
      onAccept: (target) => {
        state.incomingCall = null;
        renderIncoming();
        void startOrJoinCall(target.chat_id, target.mode || 'audio');
      },
      onDecline: (target) => {
        state.incomingCall = null;
        renderIncoming();
        realtime.sendWs({ event: 'call_decline', chat_id: target.chat_id });
      },
    });
  }

  function renderOverlay() {
    renderCallOverlayView({
      overlay: dom.callOverlay,
      activeChatId,
      currentUser: state.currentUser,
      participants,
      remoteStreams,
      localStream,
      screenStream,
      localAudioEnabled,
      localVideoEnabled,
      localScreenEnabled,
      startedMs,
      callQuality,
      isReconnecting,
      getChatTitle,
      onToggleAudio: toggleAudio,
      onToggleVideo: () => void toggleVideo(),
      onToggleScreen: () => void toggleScreenShare(),
      onHangup: () => leaveCall({ notifyServer: true }),
    });
  }

  function updateCallButtonState() {
    if (!dom.callBtn) return;
    const chatId = Number(state.currentChatId || 0);
    const hasActive = Boolean(activeCallsByChat.get(chatId)?.active);
    dom.callBtn.classList.toggle('active', hasActive || activeChatId === chatId);
    dom.callBtn.title = hasActive
      ? 'Присоединиться к активному звонку'
      : 'Начать аудио/видеозвонок';
  }

  function updateQualityUi() {
    const el = dom.callOverlay?.querySelector('#callQualityText');
    if (!el) return;
    el.textContent = isReconnecting
      ? ' · Переподключение…'
      : callQuality && callQuality.label
        ? ` · ${callQuality.label}`
        : '';
  }

  async function ensureCallConfig({ force = false } = {}) {
    if (!force && callConfig && Date.now() < callConfigExpiresMs) return callConfig;
    try {
      const raw = await api('/calls/config');
      callConfig = normalizeCallConfig(raw);
    } catch {
      callConfig = normalizeCallConfig(null);
    }
    const refreshAfterMs = Math.max(30, callConfig.iceTtlSeconds - 60) * 1000;
    callConfigExpiresMs = Date.now() + refreshAfterMs;
    return callConfig;
  }

  function updateReconnectingFlag() {
    let anyReconnecting = false;
    for (const pc of peers.values()) {
      if (pc.connectionState === 'disconnected' || pc.iceConnectionState === 'disconnected') {
        anyReconnecting = true;
        break;
      }
    }
    if (isReconnecting !== anyReconnecting) {
      isReconnecting = anyReconnecting;
      updateQualityUi();
    }
  }

  const iceResilience = createIceResilienceController({
    peers,
    getActiveChatId: () => activeChatId,
    realtime,
    isConfigExpired: () => Date.now() >= callConfigExpiresMs,
    ensureCallConfig,
    onExhausted: (peerId) => {
      closePeer(peerId);
      updateReconnectingFlag();
      renderOverlay();
    },
    onReconnecting: () => {
      isReconnecting = true;
      updateQualityUi();
    },
  });

  function closePeer(peerId) {
    iceResilience.clearPeer(peerId);
    prevInboundStats.delete(peerId);
    const pc = peers.get(peerId);
    if (pc) {
      try {
        pc.close();
      } catch {}
      peers.delete(peerId);
    }
    remoteStreams.delete(peerId);
    pendingIce.delete(peerId);
  }

  async function pollCallStats() {
    if (!activeChatId || peers.size === 0) return;
    const quality = await pollPeersCallStats(peers, prevInboundStats);
    if (quality) {
      callQuality = quality;
      updateQualityUi();
      void applyAdaptiveBitrateForPeers(peers, quality.level, callConfig);
    }
  }

  function stopStatsPolling() {
    if (statsTimerId) {
      clearInterval(statsTimerId);
      statsTimerId = null;
    }
  }

  function startStatsPolling() {
    stopStatsPolling();
    statsTimerId = setInterval(() => {
      void pollCallStats();
    }, STATS_POLL_INTERVAL_MS);
  }

  function sendMediaState() {
    if (!activeChatId) return;
    realtime.sendWs({
      event: 'call_media_state',
      chat_id: activeChatId,
      audio: localAudioEnabled,
      video: localVideoEnabled,
      screen: localScreenEnabled,
    });
  }

  function replaceOutgoingVideoTrack(track) {
    replacePeerVideoTrack(peers, track, localStream);
  }

  async function createPeerConnection(peerId) {
    const existing = peers.get(peerId);
    if (existing) return existing;
    const cfg = await ensureCallConfig();
    if (typeof RTCPeerConnection === 'undefined') {
      showToast('Браузер не поддерживает WebRTC');
      return null;
    }
    const pc = new RTCPeerConnection({
      iceServers: cfg.iceServers,
      iceTransportPolicy: cfg.iceTransportPolicy,
    });
    peers.set(peerId, pc);

    if (localStream) {
      for (const track of localStream.getTracks()) {
        pc.addTrack(track, localStream);
      }
    }
    if (localScreenEnabled && screenStream) {
      const st = screenStream.getVideoTracks()[0];
      if (st) {
        const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
        if (sender) void sender.replaceTrack(st).catch(() => {});
        else pc.addTrack(st, screenStream);
      }
    }

    pc.onicecandidate = (evt) => {
      if (evt.candidate && activeChatId) {
        realtime.sendWs({
          event: 'call_signal',
          chat_id: activeChatId,
          to_user_id: peerId,
          signal_type: 'candidate',
          payload: evt.candidate.toJSON ? evt.candidate.toJSON() : evt.candidate,
        });
      }
    };

    pc.ontrack = (evt) => {
      const stream = evt.streams?.[0];
      if (stream) {
        remoteStreams.set(peerId, stream);
        renderOverlay();
      }
    };

    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected') {
        iceResilience.clearPeer(peerId);
        updateReconnectingFlag();
        void pollCallStats();
      } else if (pc.connectionState === 'disconnected') {
        updateReconnectingFlag();
        iceResilience.scheduleRestart(peerId, false);
      } else if (pc.connectionState === 'failed') {
        updateReconnectingFlag();
        iceResilience.scheduleRestart(peerId, true);
      } else if (pc.connectionState === 'closed') {
        closePeer(peerId);
        updateReconnectingFlag();
        renderOverlay();
      }
    };

    return pc;
  }

  async function negotiateWithPeer(peerId) {
    const myId = Number(state.currentUser?.id || 0);
    if (!myId || myId === peerId || myId > peerId) return;
    const pc = await createPeerConnection(peerId);
    if (!pc || !activeChatId) return;
    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      realtime.sendWs({
        event: 'call_signal',
        chat_id: activeChatId,
        to_user_id: peerId,
        signal_type: 'offer',
        payload: offer,
      });
    } catch {}
  }

  async function flushPendingIce(peerId, pc) {
    const queue = pendingIce.get(peerId) || [];
    pendingIce.delete(peerId);
    for (const cand of queue) {
      try {
        await pc.addIceCandidate(cand);
      } catch {}
    }
  }

  async function startOrJoinCall(chatId, mode = 'audio') {
    const targetChatId = Number(chatId);
    if (!targetChatId || !state.currentUser) return;
    if (!realtime.isWsOpen()) {
      showToast('Для звонка требуется активное WebSocket-соединение');
      return;
    }
    if (activeChatId && activeChatId !== targetChatId) {
      leaveCall({ notifyServer: true });
    }
    activeChatId = targetChatId;
    state.activeCall = { chatId: targetChatId, mode };
    state.incomingCall = null;
    renderIncoming();

    localStream = await acquireLocalMedia(mode);
    localAudioEnabled = Boolean(localStream && localStream.getAudioTracks().length > 0);
    localVideoEnabled = Boolean(localStream && localStream.getVideoTracks().length > 0);
    localScreenEnabled = false;
    if (!localStream) {
      showToast('Нет доступа к микрофону/камере — подключение в режиме прослушивания');
    }

    startTimer();
    startStatsPolling();
    iceResilience.attachNetworkListeners();
    renderOverlay();
    realtime.sendWs({
      event: 'call_join',
      chat_id: targetChatId,
      mode,
      audio: localAudioEnabled,
      video: localVideoEnabled,
      screen: false,
    });
    updateCallButtonState();
  }

  function stopScreenTracks() {
    stopMediaStreamTracks(screenStream);
    screenStream = null;
    localScreenEnabled = false;
  }

  function leaveCall({ notifyServer = true } = {}) {
    const prevChatId = activeChatId;
    stopTimer();
    stopStatsPolling();
    iceResilience.detachNetworkListeners();
    stopScreenTracks();
    stopMediaStreamTracks(localStream);
    localStream = null;
    for (const peerId of Array.from(peers.keys())) {
      closePeer(peerId);
    }
    participants.clear();
    activeChatId = null;
    activeCallId = null;
    callQuality = null;
    isReconnecting = false;
    localAudioEnabled = true;
    localVideoEnabled = false;
    state.activeCall = null;
    if (notifyServer && prevChatId) {
      realtime.sendWs({ event: 'call_leave', chat_id: prevChatId });
    }
    renderOverlay();
    updateCallButtonState();
  }

  function toggleAudio() {
    if (!localStream || localStream.getAudioTracks().length === 0) {
      showToast('Микрофон недоступен');
      return;
    }
    localAudioEnabled = !localAudioEnabled;
    for (const t of localStream.getAudioTracks()) t.enabled = localAudioEnabled;
    sendMediaState();
    renderOverlay();
  }

  async function toggleVideo() {
    if (!activeChatId) return;
    if (localVideoEnabled) {
      localVideoEnabled = false;
      if (localStream) {
        for (const t of localStream.getVideoTracks()) t.enabled = false;
      }
      sendMediaState();
      renderOverlay();
      return;
    }
    if (localStream && localStream.getVideoTracks().length > 0) {
      localVideoEnabled = true;
      for (const t of localStream.getVideoTracks()) t.enabled = true;
      if (!localScreenEnabled) replaceOutgoingVideoTrack(localStream.getVideoTracks()[0]);
      sendMediaState();
      renderOverlay();
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      showToast('Камера недоступна');
      return;
    }
    try {
      const camStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      const vt = camStream.getVideoTracks()[0];
      if (!vt) return;
      if (!localStream) localStream = camStream;
      else localStream.addTrack(vt);
      localVideoEnabled = true;
      if (!localScreenEnabled) replaceOutgoingVideoTrack(vt);
      sendMediaState();
      renderOverlay();
    } catch {
      showToast('Не удалось получить доступ к камере');
    }
  }

  async function toggleScreenShare() {
    if (!activeChatId) return;
    if (localScreenEnabled) {
      stopScreenTracks();
      const fallbackCam = localVideoEnabled && localStream ? localStream.getVideoTracks()[0] || null : null;
      replaceOutgoingVideoTrack(fallbackCam);
      sendMediaState();
      renderOverlay();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
      showToast('Демонстрация экрана не поддерживается браузером');
      return;
    }
    try {
      screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const st = screenStream.getVideoTracks()[0];
      if (!st) return;
      localScreenEnabled = true;
      st.onended = () => {
        if (localScreenEnabled) void toggleScreenShare();
      };
      replaceOutgoingVideoTrack(st);
      sendMediaState();
      renderOverlay();
    } catch {
      showToast('Демонстрация экрана отменена');
    }
  }

  async function syncActiveCalls() {
    if (!state.currentUser) return;
    try {
      const data = await api('/calls/active');
      activeCallsByChat.clear();
      for (const c of data?.calls || []) {
        if (c && c.active && c.chat_id) activeCallsByChat.set(Number(c.chat_id), c);
      }
      updateCallButtonState();
    } catch {}
  }

  function handleCallEvent(msg) {
    if (!msg || typeof msg.event !== 'string') return;
    const chatId = Number(msg.chat_id || 0);
    if (msg.event === 'call_state') {
      if (msg.active) activeCallsByChat.set(chatId, msg);
      else activeCallsByChat.delete(chatId);
      updateCallButtonState();
      if (activeChatId && chatId === activeChatId) {
        if (!msg.active) {
          leaveCall({ notifyServer: false });
          return;
        }
        activeCallId = msg.call_id;
        participants = new Map();
        const myId = Number(state.currentUser?.id || 0);
        for (const p of msg.participants || []) {
          participants.set(Number(p.user_id), p);
          if (Number(p.user_id) !== myId && !peers.has(Number(p.user_id))) {
            void negotiateWithPeer(Number(p.user_id));
          }
        }
        for (const peerId of Array.from(peers.keys())) {
          if (!participants.has(peerId)) closePeer(peerId);
        }
        renderOverlay();
      }
    } else if (msg.event === 'call_incoming') {
      if (activeChatId === chatId) return;
      state.incomingCall = msg;
      renderIncoming();
    } else if (msg.event === 'call_participant_left') {
      const leftId = Number(msg.user_id || 0);
      if (activeChatId === chatId && leftId) {
        participants.delete(leftId);
        closePeer(leftId);
        renderOverlay();
      }
    } else if (msg.event === 'call_ended') {
      activeCallsByChat.delete(chatId);
      if (state.incomingCall && Number(state.incomingCall.chat_id) === chatId) {
        state.incomingCall = null;
        renderIncoming();
      }
      if (activeChatId === chatId) {
        leaveCall({ notifyServer: false });
        showToast('Звонок завершён');
      }
      updateCallButtonState();
    } else if (msg.event === 'call_signal' && activeChatId === chatId) {
      void processCallSignalMessage({
        msg,
        chatId,
        myUserId: Number(state.currentUser?.id || 0),
        pendingIce,
        createPeerConnection,
        flushPendingIce,
        realtime,
      });
    }
  }

  function reset() {
    activeCallsByChat.clear();
    state.incomingCall = null;
    renderIncoming();
    leaveCall({ notifyServer: false });
  }

  return {
    startOrJoinCall,
    leaveCall,
    handleCallEvent,
    syncActiveCalls,
    updateCallButtonState,
    reset,
    getActiveCallId: () => activeCallId,
  };
}
