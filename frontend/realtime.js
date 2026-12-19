export function createRealtimeClient({
  getToken,
  hasActiveSession,
  onStatusChange,
  onEvent,
  onConnected,
  onReplayGap,
}) {
  let ws = null;
  let wsReconnectTimer = null;
  let wsReconnectAttempt = 0;
  let wsHandshakeFailedCount = 0;
  let wsConnectSeq = 0;
  let eventSource = null;
  let sseReconnectTimer = null;
  let sseWsProbeTimer = null;
  let sseConnectSeq = 0;
  let mode = 'off';
  let lastEventSeq = 0;
  let lastInstanceId = '';
  let hasConnectedOnce = false;

  function setMode(nextMode) {
    mode = nextMode || 'off';
    if (typeof onStatusChange === 'function') {
      onStatusChange(mode);
    }
  }

  function buildQuery(ticket) {
    let qs = ticket ? `?ticket=${encodeURIComponent(ticket)}` : '';
    if (hasConnectedOnce && lastInstanceId) {
      const extra = `since_seq=${encodeURIComponent(String(lastEventSeq))}&instance_id=${encodeURIComponent(lastInstanceId)}`;
      qs = qs ? `${qs}&${extra}` : `?${extra}`;
    }
    return qs;
  }

  function handleIncomingPayload(data, transport) {
    if (!data || typeof data !== 'object') return;
    if (data.event === 'connected' || data.event === 'resumed') {
      const isReconnect = hasConnectedOnce;
      hasConnectedOnce = true;
      const prevInstanceId = lastInstanceId;
      const nextInstanceId = typeof data.instance_id === 'string' ? data.instance_id : '';
      if (nextInstanceId) {
        lastInstanceId = nextInstanceId;
      }
      const instanceChanged = Boolean(isReconnect && prevInstanceId && nextInstanceId && prevInstanceId !== nextInstanceId);
      const latestSeq = Number(data.latest_seq || 0);
      const replayedCount = Number(data.replayed_count || 0);
      const replayGap = Boolean(data.replay_gap) || instanceChanged;
      if (instanceChanged || latestSeq < lastEventSeq) {
        lastEventSeq = replayedCount > 0 ? 0 : latestSeq;
      } else if (replayGap && replayedCount === 0) {
        lastEventSeq = latestSeq;
      }
      if (transport === 'sse') {
        setMode('sse');
      }
      if ((replayGap || (isReconnect && replayedCount === 0 && lastEventSeq === 0)) && typeof onReplayGap === 'function') {
        onReplayGap({
          transport,
          isReconnect,
          replayGap,
          replayedCount,
          latestSeq,
        });
      }
      return;
    }

    const seqNum = typeof data.seq === 'number' ? data.seq : Number(data.seq);
    const instId = typeof data.instance_id === 'string' ? data.instance_id : '';
    if (Number.isInteger(seqNum) && seqNum > 0) {
      if (instId && lastInstanceId && instId === lastInstanceId && seqNum <= lastEventSeq) {
        return;
      }
      lastEventSeq = seqNum;
      if (instId) {
        lastInstanceId = instId;
      }
    }

    if (data.event === 'session_revoked') {
      disconnect();
    }
    if (typeof onEvent === 'function') {
      onEvent(data);
    }
  }

  async function acquireRealtimeTicket(token) {
    const headers = { 'X-Requested-With': 'XMLHttpRequest' };
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    const res = await fetch('/auth/realtime-ticket', {
      method: 'POST',
      headers,
      credentials: 'same-origin',
    });
    if (!res.ok) {
      const err = new Error(`Realtime ticket failed: ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const data = await res.json();
    if (!data || !data.ticket) {
      throw new Error('Missing realtime ticket');
    }
    return String(data.ticket);
  }

  function closeSse() {
    sseConnectSeq += 1;
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    if (sseWsProbeTimer) {
      clearTimeout(sseWsProbeTimer);
      sseWsProbeTimer = null;
    }
    if (eventSource) {
      try {
        eventSource.close();
      } catch {}
      eventSource = null;
    }
  }

  function closeWs() {
    wsConnectSeq += 1;
    if (wsReconnectTimer) {
      clearTimeout(wsReconnectTimer);
      wsReconnectTimer = null;
    }
    if (ws) {
      try {
        ws.onclose = null;
        ws.close();
      } catch {}
      ws = null;
    }
  }

  function scheduleSseReconnect() {
    if (hasActiveSession() && !sseReconnectTimer) {
      sseReconnectTimer = setTimeout(() => {
        sseReconnectTimer = null;
        if (hasActiveSession() && (!ws || ws.readyState !== WebSocket.OPEN)) {
          void connectSse();
        }
      }, 4000);
    }
  }

  function scheduleWsReconnect() {
    if (!hasActiveSession()) return;
    const delayMs = Math.min(30000, 500 * Math.pow(2, wsReconnectAttempt));
    wsReconnectAttempt += 1;
    wsReconnectTimer = setTimeout(() => {
      wsReconnectTimer = null;
      if (hasActiveSession()) void connectWs();
    }, delayMs);
  }

  async function connectSse() {
    if (!hasActiveSession() || typeof EventSource === 'undefined') return;
    closeSse();
    const seq = sseConnectSeq;
    const token = getToken();
    let ticket = '';
    if (token) {
      try {
        ticket = await acquireRealtimeTicket(token);
        if (seq !== sseConnectSeq || !hasActiveSession()) return;
      } catch (err) {
        if (seq !== sseConnectSeq || !hasActiveSession()) return;
        if (err && err.status === 401) {
          disconnect();
          if (typeof onEvent === 'function') {
            onEvent({ event: 'session_revoked', reason: 'session_revoked' });
          }
          return;
        }
        setMode('off');
        scheduleSseReconnect();
        return;
      }
    }

    if (seq !== sseConnectSeq || !hasActiveSession()) return;
    const qs = buildQuery(ticket);
    const es = new EventSource(`/events${qs}`, { withCredentials: true });
    eventSource = es;
    es.onopen = () => {
      setMode('sse');
      if (typeof onConnected === 'function') onConnected('sse');
    };
    es.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        handleIncomingPayload(data, 'sse');
      } catch {}
    };
    es.onerror = () => {
      if (eventSource !== es) return;
      if (es.readyState === EventSource.CLOSED) {
        eventSource = null;
        setMode('off');
        scheduleSseReconnect();
      }
    };
    if (hasActiveSession() && !sseWsProbeTimer) {
      sseWsProbeTimer = setTimeout(() => {
        sseWsProbeTimer = null;
        if (hasActiveSession() && (!ws || ws.readyState !== WebSocket.OPEN)) {
          void connectWs();
        }
      }, 60000);
    }
  }

  async function connectWs() {
    closeWs();
    if (!hasActiveSession()) return;
    const seq = wsConnectSeq;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getToken();
    let ticket = '';
    if (token) {
      try {
        ticket = await acquireRealtimeTicket(token);
        if (seq !== wsConnectSeq || !hasActiveSession()) return;
      } catch (err) {
        if (seq !== wsConnectSeq || !hasActiveSession()) return;
        if (err && err.status === 401) {
          disconnect();
          if (typeof onEvent === 'function') {
            onEvent({ event: 'session_revoked', reason: 'session_revoked' });
          }
          return;
        }
        wsHandshakeFailedCount += 1;
        if (wsHandshakeFailedCount >= 1 && typeof EventSource !== 'undefined') {
          void connectSse();
          return;
        }
        setMode(eventSource ? 'sse' : 'off');
        scheduleWsReconnect();
        return;
      }
    }

    if (seq !== wsConnectSeq || !hasActiveSession()) return;
    let openedThisAttempt = false;
    const qs = buildQuery(ticket);
    const socket = new WebSocket(`${proto}//${location.host}/ws${qs}`);
    ws = socket;
    socket.onopen = () => {
      openedThisAttempt = true;
      wsReconnectAttempt = 0;
      wsHandshakeFailedCount = 0;
      closeSse();
      setMode('ws');
      if (typeof onConnected === 'function') onConnected('ws');
    };
    socket.onmessage = (evt) => {
      try {
        const parsed = JSON.parse(evt.data);
        handleIncomingPayload(parsed, 'ws');
      } catch {}
    };
    socket.onclose = (evt) => {
      if (ws === socket) ws = null;
      if (evt && evt.code === 4401) {
        disconnect();
        if (hasActiveSession() && typeof onEvent === 'function') {
          onEvent({ event: 'session_revoked', reason: 'session_revoked' });
        }
        return;
      }
      if (!openedThisAttempt && hasActiveSession()) {
        wsHandshakeFailedCount += 1;
        if (wsHandshakeFailedCount >= 1 && typeof EventSource !== 'undefined') {
          void connectSse();
          return;
        }
      }
      setMode(eventSource ? 'sse' : 'off');
      scheduleWsReconnect();
    };
  }

  function disconnect() {
    wsReconnectAttempt = 0;
    wsHandshakeFailedCount = 0;
    lastEventSeq = 0;
    lastInstanceId = '';
    hasConnectedOnce = false;
    closeWs();
    closeSse();
    setMode('off');
  }

  function reconnectNow() {
    if (!hasActiveSession()) return;
    wsReconnectAttempt = 0;
    wsHandshakeFailedCount = 0;
    closeSse();
    void connectWs();
  }

  function isWsOpen() {
    return Boolean(ws && ws.readyState === WebSocket.OPEN);
  }

  function sendWs(payload) {
    if (!isWsOpen()) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  function getMode() {
    return mode;
  }

  function getSyncState() {
    return {
      mode,
      lastEventSeq,
      lastInstanceId,
      hasConnectedOnce,
    };
  }

  return {
    connect: () => {
      void connectWs();
    },
    connectSse: () => {
      void connectSse();
    },
    reconnectNow,
    disconnect,
    isWsOpen,
    sendWs,
    getMode,
    getSyncState,
  };
}
