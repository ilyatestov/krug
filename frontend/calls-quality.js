export const DEFAULT_ADAPTIVE_BITRATE = {
  audio_bps: 32000,
  video_low_bps: 250000,
  video_mid_bps: 650000,
  video_high_bps: 1500000,
};

export const MAX_ICE_RESTARTS = 3;
export const STATS_POLL_INTERVAL_MS = 3000;

export function normalizeIceServers(raw) {
  const fallback = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (!Array.isArray(raw)) return fallback;
  const valid = raw.filter(
    (item) =>
      item &&
      typeof item === 'object' &&
      (typeof item.urls === 'string' || Array.isArray(item.urls))
  );
  return valid.length > 0 ? valid : fallback;
}

export function normalizeCallConfig(raw) {
  const br = raw?.adaptive_bitrate && typeof raw.adaptive_bitrate === 'object' ? raw.adaptive_bitrate : {};
  const ttlRaw = Number(raw?.ice_ttl_seconds);
  return {
    iceServers: normalizeIceServers(raw?.ice_servers),
    iceTransportPolicy: raw?.ice_transport_policy === 'relay' ? 'relay' : 'all',
    turnConfigured: Boolean(raw?.turn_configured),
    iceTtlSeconds: Number.isFinite(ttlRaw) && ttlRaw >= 60 ? Math.floor(ttlRaw) : 3600,
    adaptiveBitrate: {
      audio_bps: Number(br.audio_bps) > 0 ? Number(br.audio_bps) : DEFAULT_ADAPTIVE_BITRATE.audio_bps,
      video_low_bps: Number(br.video_low_bps) > 0 ? Number(br.video_low_bps) : DEFAULT_ADAPTIVE_BITRATE.video_low_bps,
      video_mid_bps: Number(br.video_mid_bps) > 0 ? Number(br.video_mid_bps) : DEFAULT_ADAPTIVE_BITRATE.video_mid_bps,
      video_high_bps: Number(br.video_high_bps) > 0 ? Number(br.video_high_bps) : DEFAULT_ADAPTIVE_BITRATE.video_high_bps,
    },
  };
}

export function computeCallQuality({ rttMs = null, lossPercent = 0, jitterMs = 0 } = {}) {
  if (rttMs === null || !Number.isFinite(rttMs)) {
    return { level: 'unknown', label: '', rttMs: null, lossPercent: 0 };
  }
  const safeRtt = Math.max(0, Math.round(rttMs));
  const safeLoss = Math.max(0, Math.round(lossPercent * 10) / 10);
  const safeJitter = Math.max(0, jitterMs || 0);
  if (safeRtt > 300 || safeLoss >= 8 || safeJitter > 60) {
    return { level: 'poor', label: `Слабая связь · ${safeRtt} мс`, rttMs: safeRtt, lossPercent: safeLoss };
  }
  if (safeRtt > 140 || safeLoss >= 3 || safeJitter > 30) {
    return { level: 'fair', label: `Средняя связь · ${safeRtt} мс`, rttMs: safeRtt, lossPercent: safeLoss };
  }
  return { level: 'good', label: `Хорошая связь · ${safeRtt} мс`, rttMs: safeRtt, lossPercent: safeLoss };
}

export function chooseAdaptiveVideoBitrate(level, adaptiveBitrate = DEFAULT_ADAPTIVE_BITRATE) {
  if (level === 'poor') return adaptiveBitrate.video_low_bps;
  if (level === 'fair') return adaptiveBitrate.video_mid_bps;
  return adaptiveBitrate.video_high_bps;
}

export async function applyAdaptiveBitrateForPeers(peers, level, callConfig) {
  const cfg = callConfig || normalizeCallConfig(null);
  const targetVideoBps = chooseAdaptiveVideoBitrate(level, cfg.adaptiveBitrate);
  const targetAudioBps = cfg.adaptiveBitrate.audio_bps;
  for (const pc of peers.values()) {
    if (typeof pc.getSenders !== 'function') continue;
    for (const sender of pc.getSenders()) {
      if (
        !sender.track ||
        typeof sender.getParameters !== 'function' ||
        typeof sender.setParameters !== 'function'
      ) {
        continue;
      }
      try {
        const params = sender.getParameters();
        if (!params.encodings || params.encodings.length === 0) {
          params.encodings = [{}];
        }
        const desired = sender.track.kind === 'video' ? targetVideoBps : targetAudioBps;
        if (params.encodings[0].maxBitrate !== desired) {
          params.encodings[0].maxBitrate = desired;
          await sender.setParameters(params);
        }
      } catch {}
    }
  }
}

export async function pollPeersCallStats(peers, prevInboundStats) {
  let worstRttMs = null;
  let worstLossPct = 0;
  let worstJitterMs = 0;
  for (const [peerId, pc] of peers.entries()) {
    if (typeof pc.getStats !== 'function' || pc.connectionState !== 'connected') continue;
    try {
      const stats = await pc.getStats();
      let peerLossPct = 0;
      stats.forEach((report) => {
        if (
          report.type === 'candidate-pair' &&
          (report.nominated || report.selected || report.state === 'succeeded')
        ) {
          if (typeof report.currentRoundTripTime === 'number') {
            const rtt = report.currentRoundTripTime * 1000;
            if (worstRttMs === null || rtt > worstRttMs) worstRttMs = rtt;
          }
        } else if (
          report.type === 'inbound-rtp' &&
          (report.kind === 'video' || report.kind === 'audio')
        ) {
          const received = Number(report.packetsReceived || 0);
          const lost = Number(report.packetsLost || 0);
          const prev = prevInboundStats.get(peerId) || { received: 0, lost: 0 };
          const dRecv = Math.max(0, received - prev.received);
          const dLost = Math.max(0, lost - prev.lost);
          prevInboundStats.set(peerId, { received, lost });
          if (dRecv + dLost > 0) {
            peerLossPct = Math.max(peerLossPct, (dLost / (dRecv + dLost)) * 100);
          }
          if (typeof report.jitter === 'number') {
            worstJitterMs = Math.max(worstJitterMs, report.jitter * 1000);
          }
        }
      });
      worstLossPct = Math.max(worstLossPct, peerLossPct);
    } catch {}
  }
  if (worstRttMs === null) return null;
  return computeCallQuality({ rttMs: worstRttMs, lossPercent: worstLossPct, jitterMs: worstJitterMs });
}

export function createIceResilienceController({
  peers,
  getActiveChatId,
  realtime,
  isConfigExpired,
  ensureCallConfig,
  onExhausted,
  onReconnecting,
}) {
  const attemptsMap = new Map();
  const timersMap = new Map();
  let networkListenersAttached = false;

  function clearTimer(peerId) {
    const t = timersMap.get(peerId);
    if (t) {
      clearTimeout(t);
      timersMap.delete(peerId);
    }
  }

  function clearPeer(peerId) {
    clearTimer(peerId);
    attemptsMap.delete(peerId);
  }

  async function restartPeer(peerId) {
    const pc = peers.get(peerId);
    const activeChatId = getActiveChatId();
    if (!pc || !activeChatId || !realtime.isWsOpen()) return;
    const attempts = (attemptsMap.get(peerId) || 0) + 1;
    if (attempts > MAX_ICE_RESTARTS) {
      onExhausted(peerId);
      return;
    }
    attemptsMap.set(peerId, attempts);
    onReconnecting();
    try {
      if (isConfigExpired() && typeof pc.setConfiguration === 'function') {
        const refreshed = await ensureCallConfig({ force: true });
        pc.setConfiguration({
          iceServers: refreshed.iceServers,
          iceTransportPolicy: refreshed.iceTransportPolicy,
        });
      }
      const offer = await pc.createOffer({ iceRestart: true });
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

  function scheduleRestart(peerId, immediate = false) {
    clearTimer(peerId);
    const attempts = attemptsMap.get(peerId) || 0;
    if (attempts >= MAX_ICE_RESTARTS) {
      onExhausted(peerId);
      return;
    }
    const delayMs = immediate ? 100 : Math.min(5000, 1000 * Math.pow(2, attempts));
    const timer = setTimeout(() => {
      timersMap.delete(peerId);
      void restartPeer(peerId);
    }, delayMs);
    timersMap.set(peerId, timer);
  }

  function handleNetworkChange() {
    if (!getActiveChatId() || peers.size === 0) return;
    for (const peerId of Array.from(peers.keys())) {
      attemptsMap.set(peerId, 0);
      scheduleRestart(peerId, true);
    }
  }

  function attachNetworkListeners() {
    if (networkListenersAttached || typeof window === 'undefined') return;
    networkListenersAttached = true;
    window.addEventListener('online', handleNetworkChange);
    if (
      typeof navigator !== 'undefined' &&
      navigator.connection &&
      typeof navigator.connection.addEventListener === 'function'
    ) {
      navigator.connection.addEventListener('change', handleNetworkChange);
    }
  }

  function detachNetworkListeners() {
    if (!networkListenersAttached || typeof window === 'undefined') return;
    networkListenersAttached = false;
    window.removeEventListener('online', handleNetworkChange);
    if (
      typeof navigator !== 'undefined' &&
      navigator.connection &&
      typeof navigator.connection.removeEventListener === 'function'
    ) {
      navigator.connection.removeEventListener('change', handleNetworkChange);
    }
  }

  return {
    clearTimer,
    clearPeer,
    scheduleRestart,
    attachNetworkListeners,
    detachNetworkListeners,
  };
}

export function stopMediaStreamTracks(stream) {
  if (!stream) return;
  for (const t of stream.getTracks()) t.stop();
}

export function replacePeerVideoTrack(peers, track, localStream) {
  for (const pc of peers.values()) {
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === 'video');
    if (sender) {
      void sender.replaceTrack(track).catch(() => {});
    } else if (track && localStream) {
      try {
        pc.addTrack(track, localStream);
      } catch {}
    }
  }
}

export async function acquireLocalMedia(mode) {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    return null;
  }
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: true, video: mode === 'video' });
  } catch {
    if (mode === 'video') {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      } catch {
        return null;
      }
    }
    return null;
  }
}

export async function processCallSignalMessage({
  msg,
  chatId,
  myUserId,
  pendingIce,
  createPeerConnection,
  flushPendingIce,
  realtime,
}) {
  const fromId = Number(msg.from_user_id || 0);
  if (!fromId || fromId === myUserId) return;
  const pc = await createPeerConnection(fromId);
  if (!pc) return;
  try {
    if (msg.signal_type === 'offer' && msg.payload) {
      if (pc.signalingState === 'have-local-offer') {
        if (myUserId > fromId) {
          try {
            await pc.setLocalDescription({ type: 'rollback' });
          } catch {}
        } else {
          return;
        }
      }
      await pc.setRemoteDescription(msg.payload);
      await flushPendingIce(fromId, pc);
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      realtime.sendWs({
        event: 'call_signal',
        chat_id: chatId,
        to_user_id: fromId,
        signal_type: 'answer',
        payload: answer,
      });
    } else if (msg.signal_type === 'answer' && msg.payload) {
      await pc.setRemoteDescription(msg.payload);
      await flushPendingIce(fromId, pc);
    } else if (msg.signal_type === 'candidate' && msg.payload) {
      if (pc.remoteDescription) await pc.addIceCandidate(msg.payload);
      else {
        const q = pendingIce.get(fromId) || [];
        q.push(msg.payload);
        pendingIce.set(fromId, q);
      }
    }
  } catch {}
}

