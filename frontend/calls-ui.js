import { setButtonIcon } from './icons.js';

export function formatCallDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export function renderIncomingCallBanner({
  incomingBanner,
  incoming,
  activeChatId,
  getChatTitle,
  onAccept,
  onDecline,
}) {
  if (!incomingBanner) return;
  if (!incoming || activeChatId === incoming.chat_id) {
    incomingBanner.classList.add('hidden');
    incomingBanner.innerHTML = '';
    return;
  }
  incomingBanner.classList.remove('hidden');
  incomingBanner.innerHTML = '';

  const text = document.createElement('div');
  text.className = 'incoming-call-text';
  const title = document.createElement('b');
  title.textContent = incoming.mode === 'video' ? 'Входящий видеозвонок' : 'Входящий аудиозвонок';
  const sub = document.createElement('span');
  sub.className = 'muted-text';
  const who = incoming.from_user?.display_name || incoming.from_user?.username || 'Участник';
  sub.textContent = `${who} · ${getChatTitle(incoming.chat_id)}`;
  text.append(title, sub);

  const actions = document.createElement('div');
  actions.className = 'incoming-call-actions';

  const acceptBtn = document.createElement('button');
  acceptBtn.type = 'button';
  acceptBtn.className = 'sm';
  acceptBtn.id = 'callAcceptBtn';
  setButtonIcon(acceptBtn, 'phone', 'Принять', 15);

  const declineBtn = document.createElement('button');
  declineBtn.type = 'button';
  declineBtn.className = 'danger sm';
  declineBtn.id = 'callDeclineBtn';
  setButtonIcon(declineBtn, 'phoneOff', 'Отклонить', 15);

  acceptBtn.addEventListener('click', () => {
    if (acceptBtn.disabled) return;
    acceptBtn.disabled = true;
    declineBtn.disabled = true;
    onAccept(incoming);
  });
  declineBtn.addEventListener('click', () => {
    if (declineBtn.disabled) return;
    acceptBtn.disabled = true;
    declineBtn.disabled = true;
    onDecline(incoming);
  });

  actions.append(acceptBtn, declineBtn);
  incomingBanner.append(text, actions);
}

export function renderCallOverlayView({
  overlay,
  activeChatId,
  currentUser,
  participants,
  remoteStreams,
  localStream,
  screenStream,
  localAudioEnabled,
  localVideoEnabled,
  localScreenEnabled,
  startedMs,
  callQuality = null,
  isReconnecting = false,
  getChatTitle,
  onToggleAudio,
  onToggleVideo,
  onToggleScreen,
  onHangup,
}) {
  if (!overlay) return;
  if (!activeChatId) {
    overlay.classList.add('hidden');
    overlay.innerHTML = '';
    return;
  }
  overlay.classList.remove('hidden');
  overlay.innerHTML = '';

  const card = document.createElement('div');
  card.className = 'call-card';

  const header = document.createElement('div');
  header.className = 'call-header';
  const titleWrap = document.createElement('div');
  titleWrap.className = 'call-title-wrap';
  const title = document.createElement('b');
  title.textContent = getChatTitle(activeChatId);
  const meta = document.createElement('span');
  meta.className = 'muted-text tabular-nums';
  const timer = document.createElement('span');
  timer.id = 'callTimer';
  timer.textContent = formatCallDuration((Date.now() - startedMs) / 1000);
  const qualityEl = document.createElement('span');
  qualityEl.id = 'callQualityText';
  qualityEl.setAttribute('aria-live', 'polite');
  qualityEl.textContent = isReconnecting
    ? ' · Переподключение…'
    : callQuality && callQuality.label
      ? ` · ${callQuality.label}`
      : '';
  meta.append(document.createTextNode(`${participants.size || 1} уч. · `), timer, qualityEl);
  titleWrap.append(title, meta);

  const status = document.createElement('span');
  status.className = 'call-status-badge';
  status.setAttribute('role', 'status');
  status.textContent = isReconnecting
    ? 'Переподключение'
    : localScreenEnabled
      ? 'Демонстрация экрана'
      : 'В звонке';
  header.append(titleWrap, status);

  const grid = document.createElement('div');
  grid.className = 'call-grid';

  const myId = Number(currentUser?.id || 0);
  const meTile = document.createElement('div');
  meTile.className = 'call-tile is-self';
  const meStream = localScreenEnabled && screenStream ? screenStream : localStream;
  if (meStream && (localVideoEnabled || localScreenEnabled) && meStream.getVideoTracks().length > 0) {
    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = meStream;
    meTile.appendChild(video);
  } else {
    const av = document.createElement('div');
    av.className = 'call-avatar';
    av.textContent = (currentUser?.display_name || currentUser?.username || 'Я').slice(0, 1).toUpperCase();
    meTile.appendChild(av);
  }
  const meLabel = document.createElement('div');
  meLabel.className = 'call-tile-label';
  meLabel.textContent = `Вы${localAudioEnabled ? '' : ' · без звука'}`;
  meTile.appendChild(meLabel);
  grid.appendChild(meTile);

  for (const [uid, p] of participants.entries()) {
    if (uid === myId) continue;
    const tile = document.createElement('div');
    tile.className = 'call-tile';
    tile.dataset.userId = String(uid);
    const stream = remoteStreams.get(uid);
    const hasVideo = Boolean(stream && stream.getVideoTracks().length > 0 && (p.video || p.screen));
    if (hasVideo) {
      const video = document.createElement('video');
      video.autoplay = true;
      video.playsInline = true;
      video.srcObject = stream;
      tile.appendChild(video);
    } else {
      const av = document.createElement('div');
      av.className = 'call-avatar';
      av.textContent = (p.display_name || p.username || '?').slice(0, 1).toUpperCase();
      tile.appendChild(av);
      if (stream && stream.getAudioTracks().length > 0) {
        const audio = document.createElement('audio');
        audio.autoplay = true;
        audio.srcObject = stream;
        tile.appendChild(audio);
      }
    }
    const label = document.createElement('div');
    label.className = 'call-tile-label';
    const flags = [];
    if (!p.audio) flags.push('без звука');
    if (p.screen) flags.push('экран');
    label.textContent = `${p.display_name || p.username}${flags.length ? ' · ' + flags.join(', ') : ''}`;
    tile.appendChild(label);
    grid.appendChild(tile);
  }

  const controls = document.createElement('div');
  controls.className = 'call-controls';

  const makeCtrl = (id, cls, icon, label, handler, pressed = undefined) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = id;
    btn.className = cls;
    btn.setAttribute('aria-label', label);
    btn.title = label;
    if (typeof pressed === 'boolean') {
      btn.setAttribute('aria-pressed', String(pressed));
    }
    setButtonIcon(btn, icon, '', 18);
    btn.addEventListener('click', handler);
    return btn;
  };

  controls.append(
    makeCtrl('callMicBtn', localAudioEnabled ? 'secondary' : 'danger', localAudioEnabled ? 'mic' : 'micOff', localAudioEnabled ? 'Выключить микрофон' : 'Включить микрофон', onToggleAudio, localAudioEnabled),
    makeCtrl('callCamBtn', localVideoEnabled ? 'active' : 'secondary', localVideoEnabled ? 'video' : 'videoOff', localVideoEnabled ? 'Выключить камеру' : 'Включить камеру', onToggleVideo, localVideoEnabled),
    makeCtrl('callScreenBtn', localScreenEnabled ? 'active' : 'secondary', 'monitor', localScreenEnabled ? 'Остановить показ экрана' : 'Поделиться экраном', onToggleScreen, localScreenEnabled),
    makeCtrl('callHangupBtn', 'danger', 'phoneOff', 'Завершить звонок', onHangup)
  );

  card.append(header, grid, controls);
  overlay.appendChild(card);
}
