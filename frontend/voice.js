import { formatVoiceDuration } from '/format.js';
import { setButtonIcon } from '/icons.js';

const MAX_VOICE_SECONDS = 120;

let activeVoiceAudio = null;
let activeVoiceSync = null;

export function isVoiceRecordingSupported() {
  return Boolean(
    typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function' &&
      typeof MediaRecorder !== 'undefined'
  );
}

export function pickSupportedAudioMimeType() {
  if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') {
    return { mimeType: '', ext: 'webm' };
  }
  const candidates = [
    { mimeType: 'audio/webm;codecs=opus', ext: 'webm' },
    { mimeType: 'audio/webm', ext: 'webm' },
    { mimeType: 'audio/ogg;codecs=opus', ext: 'ogg' },
    { mimeType: 'audio/ogg', ext: 'ogg' },
    { mimeType: 'audio/mp4', ext: 'm4a' },
  ];
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
    } catch {}
  }
  return { mimeType: '', ext: 'webm' };
}

function extensionFromMime(mime) {
  const lower = String(mime || '').toLowerCase();
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('mp4') || lower.includes('m4a')) return 'm4a';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  return 'webm';
}

export function createVoiceRecorder({ onTick, onFinish, onCancel, onError }) {
  let stream = null;
  let recorder = null;
  let chunks = [];
  let timer = null;
  let startMs = 0;
  let cancelled = false;
  let finished = false;

  const cleanupMedia = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
      stream = null;
    }
    recorder = null;
  };

  async function start() {
    if (!isVoiceRecordingSupported()) {
      throw new Error('Браузер не поддерживает запись голосовых сообщений');
    }
    cancelled = false;
    finished = false;
    chunks = [];

    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      throw new Error('Нет доступа к микрофону. Проверьте разрешения браузера.');
    }

    const picked = pickSupportedAudioMimeType();
    try {
      recorder = picked.mimeType
        ? new MediaRecorder(stream, { mimeType: picked.mimeType })
        : new MediaRecorder(stream);
    } catch {
      cleanupMedia();
      throw new Error('Не удалось запустить запись аудио');
    }

    startMs = Date.now();
    if (typeof onTick === 'function') onTick(0);

    recorder.ondataavailable = (evt) => {
      if (evt.data && evt.data.size > 0) {
        chunks.push(evt.data);
      }
    };

    recorder.onerror = () => {
      cleanupMedia();
      if (!cancelled && !finished && typeof onError === 'function') {
        onError(new Error('Ошибка во время записи голосового сообщения'));
      }
    };

    recorder.onstop = () => {
      const elapsedSec = Math.max(1, Math.min(MAX_VOICE_SECONDS, Math.round((Date.now() - startMs) / 1000)));
      const finalMime = (recorder && recorder.mimeType) || picked.mimeType || 'audio/webm';
      const ext = picked.ext || extensionFromMime(finalMime);
      const recordedChunks = chunks;
      chunks = [];
      cleanupMedia();

      if (cancelled) {
        if (typeof onCancel === 'function') onCancel();
        return;
      }
      if (finished) return;
      finished = true;

      const blob = new Blob(recordedChunks, { type: finalMime.split(';')[0] || 'audio/webm' });
      if (blob.size <= 0) {
        if (typeof onError === 'function') {
          onError(new Error('Запись получилась пустой'));
        }
        return;
      }
      const file = new File([blob], `voice_${Date.now()}.${ext}`, {
        type: blob.type || 'audio/webm',
      });
      if (typeof onFinish === 'function') {
        onFinish(file, elapsedSec);
      }
    };

    recorder.start(250);
    timer = setInterval(() => {
      const elapsed = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
      if (typeof onTick === 'function') onTick(elapsed);
      if (elapsed >= MAX_VOICE_SECONDS) {
        stop();
      }
    }, 250);
  }

  function stop() {
    if (!recorder) return;
    if (recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        cleanupMedia();
      }
    } else {
      cleanupMedia();
    }
  }

  function cancel() {
    cancelled = true;
    if (recorder && recorder.state !== 'inactive') {
      try {
        recorder.stop();
      } catch {
        cleanupMedia();
        if (typeof onCancel === 'function') onCancel();
      }
    } else {
      cleanupMedia();
      if (typeof onCancel === 'function') onCancel();
    }
  }

  function isRecording() {
    return Boolean(recorder && recorder.state === 'recording');
  }

  return { start, stop, cancel, isRecording };
}

export function buildVoicePlayerElement({ file, durationSec, fetchFileBlob, thumbUrlCache, showToast }) {
  const wrap = document.createElement('div');
  wrap.className = 'voice-player';

  const playBtn = document.createElement('button');
  playBtn.type = 'button';
  playBtn.className = 'voice-play-btn';
  playBtn.setAttribute('aria-label', 'Воспроизвести голосовое');
  playBtn.title = 'Воспроизвести голосовое';
  setButtonIcon(playBtn, 'play', '', 15);

  const trackWrap = document.createElement('div');
  trackWrap.className = 'voice-track-wrap';

  const seekInput = document.createElement('input');
  seekInput.type = 'range';
  seekInput.className = 'voice-seek';
  seekInput.min = '0';
  seekInput.max = '100';
  seekInput.value = '0';
  seekInput.setAttribute('aria-label', 'Позиция воспроизведения');

  const timeEl = document.createElement('div');
  timeEl.className = 'voice-time tabular-nums';
  const knownDuration = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0 ? Number(durationSec) : 0;
  timeEl.textContent = knownDuration > 0 ? formatVoiceDuration(knownDuration) : '0:00';

  trackWrap.append(seekInput, timeEl);
  wrap.append(playBtn, trackWrap);

  let audio = null;
  let loading = false;

  const syncUi = () => {
    const isPlaying = Boolean(audio && !audio.paused && !audio.ended);
    setButtonIcon(playBtn, isPlaying ? 'pause' : 'play', '', 15);
    playBtn.setAttribute('aria-label', isPlaying ? 'Пауза' : 'Воспроизвести голосовое');
    if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
      const pct = Math.min(100, Math.max(0, Math.round((audio.currentTime / audio.duration) * 100)));
      seekInput.value = String(pct);
      timeEl.textContent = `${formatVoiceDuration(audio.currentTime)} / ${formatVoiceDuration(audio.duration)}`;
    } else if (knownDuration > 0) {
      timeEl.textContent = formatVoiceDuration(knownDuration);
    }
  };

  const ensureAudio = async () => {
    if (audio) return audio;
    const cacheKey = `voice:${file.id}`;
    let blobUrl = thumbUrlCache.get(cacheKey);
    if (!blobUrl) {
      const blob = await fetchFileBlob(file, true);
      blobUrl = URL.createObjectURL(blob);
      thumbUrlCache.set(cacheKey, blobUrl);
    }
    audio = new Audio(blobUrl);
    audio.preload = 'metadata';
    audio.addEventListener('loadedmetadata', syncUi);
    audio.addEventListener('timeupdate', syncUi);
    audio.addEventListener('ended', () => {
      if (audio) audio.currentTime = 0;
      seekInput.value = '0';
      syncUi();
      if (activeVoiceAudio === audio) {
        activeVoiceAudio = null;
        activeVoiceSync = null;
      }
    });
    audio.addEventListener('pause', syncUi);
    audio.addEventListener('play', syncUi);
    return audio;
  };

  playBtn.addEventListener('click', async () => {
    if (loading) return;
    try {
      loading = true;
      const el = await ensureAudio();
      if (!el.paused) {
        el.pause();
        return;
      }
      if (activeVoiceAudio && activeVoiceAudio !== el) {
        try {
          activeVoiceAudio.pause();
          if (typeof activeVoiceSync === 'function') activeVoiceSync();
        } catch {}
      }
      activeVoiceAudio = el;
      activeVoiceSync = syncUi;
      await el.play();
      syncUi();
    } catch (err) {
      if (typeof showToast === 'function') {
        showToast(err?.message || 'Не удалось воспроизвести голосовое сообщение');
      }
    } finally {
      loading = false;
    }
  });

  seekInput.addEventListener('input', async () => {
    try {
      const el = await ensureAudio();
      if (Number.isFinite(el.duration) && el.duration > 0) {
        el.currentTime = (Number(seekInput.value) / 100) * el.duration;
        syncUi();
      }
    } catch {}
  });

  return wrap;
}
