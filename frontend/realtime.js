export function createRealtimeClient({
  getToken,
  hasActiveSession,
  onStatusChange,
  onEvent,
  onConnected,
}) {
  let ws = null;
  let wsReconnectTimer = null;
  let wsReconnectAttempt = 0;
  let wsHandshakeFailedCount = 0;
  let eventSource = null;
  let sseReconnectTimer = null;
  let sseWsProbeTimer = null;
  let mode = 'off';

  function setMode(nextMode) {
    mode = nextMode || 'off';
    if (typeof onStatusChange === 'function') {
      onStatusChange(mode);
    }
  }

  function closeSse() {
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

  function connectSse() {
    if (!hasActiveSession() || typeof EventSource === 'undefined') return;
    closeSse();
    const token = getToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
    const es = new EventSource(`/events${qs}`, { withCredentials: true });
    eventSource = es;
    es.onopen = () => {
      setMode('sse');
      if (typeof onConnected === 'function') onConnected('sse');
    };
    es.onmessage = (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (data.event === 'connected') {
          setMode('sse');
          return;
        }
        if (data.event === 'session_revoked') {
          disconnect();
        }
        if (typeof onEvent === 'function') onEvent(data);
      } catch {}
    };
    es.onerror = () => {
      if (eventSource !== es) return;
      if (es.readyState === EventSource.CLOSED) {
        eventSource = null;
        setMode('off');
        if (hasActiveSession() && !sseReconnectTimer) {
          sseReconnectTimer = setTimeout(() => {
            sseReconnectTimer = null;
            if (hasActiveSession() && (!ws || ws.readyState !== WebSocket.OPEN)) {
              connectSse();
            }
          }, 4000);
        }
      }
    };
    if (hasActiveSession() && !sseWsProbeTimer) {
      sseWsProbeTimer = setTimeout(() => {
        sseWsProbeTimer = null;
        if (hasActiveSession() && (!ws || ws.readyState !== WebSocket.OPEN)) {
          connectWs();
        }
      }, 60000);
    }
  }

  function connectWs() {
    closeWs();
    if (!hasActiveSession()) return;
    let openedThisAttempt = false;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const token = getToken();
    const qs = token ? `?token=${encodeURIComponent(token)}` : '';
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
        if (typeof onEvent === 'function') onEvent(parsed);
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
          connectSse();
          return;
        }
      }
      setMode(eventSource ? 'sse' : 'off');
      if (hasActiveSession()) {
        const delayMs = Math.min(30000, 500 * Math.pow(2, wsReconnectAttempt));
        wsReconnectAttempt += 1;
        wsReconnectTimer = setTimeout(() => {
          wsReconnectTimer = null;
          if (hasActiveSession()) connectWs();
        }, delayMs);
      }
    };
  }

  function disconnect() {
    wsReconnectAttempt = 0;
    wsHandshakeFailedCount = 0;
    closeWs();
    closeSse();
    setMode('off');
  }

  function reconnectNow() {
    if (!hasActiveSession()) return;
    wsReconnectAttempt = 0;
    wsHandshakeFailedCount = 0;
    closeSse();
    connectWs();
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

  return {
    connect: connectWs,
    connectSse,
    reconnectNow,
    disconnect,
    isWsOpen,
    sendWs,
    getMode,
  };
}
