export function showToast(text) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2500);
}

export function createModalController(modalBackdrop, modalTitle, modalBody) {
  let cleanupFns = [];

  function runCleanups() {
    while (cleanupFns.length > 0) {
      const fn = cleanupFns.pop();
      try {
        fn();
      } catch {}
    }
  }

  function openModal(title, renderFn) {
    runCleanups();
    modalTitle.textContent = title;
    modalBody.innerHTML = '';
    const onCleanup = (fn) => {
      if (typeof fn === 'function') cleanupFns.push(fn);
    };
    renderFn(modalBody, onCleanup);
    modalBackdrop.style.display = 'flex';
  }

  function closeModal() {
    runCleanups();
    modalBackdrop.style.display = 'none';
    modalBody.innerHTML = '';
  }

  return { openModal, closeModal };
}

export function uploadFileWithProgress(url, formData, token, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');
    if (token) {
      xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    }

    if (xhr.upload && typeof onProgress === 'function') {
      xhr.upload.onprogress = (evt) => {
        if (evt.lengthComputable && evt.total > 0) {
          onProgress(Math.min(100, Math.round((evt.loaded / evt.total) * 100)));
        }
      };
    }

    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {
        data = null;
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (typeof onProgress === 'function') onProgress(100);
        resolve(data);
        return;
      }
      const msg = (data && (data.detail || data.error || data.message)) || `Ошибка загрузки (${xhr.status})`;
      const err = new Error(msg);
      err.status = xhr.status;
      err.data = data;
      reject(err);
    };

    xhr.onerror = () => reject(new Error('Сетевая ошибка при загрузке файла'));
    xhr.onabort = () => reject(new Error('Загрузка файла отменена'));
    xhr.send(formData);
  });
}

export function openMediaPreviewModal({ file, blob, blobUrl, previewKind, openModal, onDownload }) {
  openModal(file.filename, (body, onCleanup) => {
    onCleanup(() => {
      try {
        URL.revokeObjectURL(blobUrl);
      } catch {}
    });

    const wrap = document.createElement('div');
    wrap.className = 'stack';

    if (previewKind === 'image') {
      const img = document.createElement('img');
      img.src = blobUrl;
      img.alt = file.filename;
      img.referrerPolicy = 'no-referrer';
      img.className = 'preview-media-img';
      wrap.appendChild(img);
    } else if (previewKind === 'audio') {
      const audio = document.createElement('audio');
      audio.controls = true;
      audio.src = blobUrl;
      audio.style.width = '100%';
      wrap.appendChild(audio);
    } else if (previewKind === 'video') {
      const video = document.createElement('video');
      video.controls = true;
      video.src = blobUrl;
      video.className = 'preview-media-video';
      wrap.appendChild(video);
    } else if (previewKind === 'pdf') {
      const frame = document.createElement('iframe');
      frame.src = blobUrl;
      frame.title = file.filename;
      frame.className = 'preview-pdf-frame';
      wrap.appendChild(frame);
    } else if (previewKind === 'text') {
      const pre = document.createElement('pre');
      pre.className = 'md-pre preview-text-box';
      pre.textContent = 'Загрузка текста…';
      blob
        .text()
        .then((txt) => {
          pre.textContent = txt.slice(0, 64 * 1024);
        })
        .catch(() => {
          pre.textContent = 'Не удалось прочитать текстовый файл';
        });
      wrap.appendChild(pre);
    }

    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'secondary';
    dlBtn.textContent = 'Скачать файл';
    dlBtn.addEventListener('click', onDownload);
    wrap.appendChild(dlBtn);

    body.appendChild(wrap);
  });
}
