import { getAvatarInitials, getAvatarTone } from '../format.js';

export function applyAvatarElement(el, avatarPath, label, seed, fetchAvatarUrl) {
  if (!el) return;
  const isSm = el.classList.contains('sm');
  const isLg = el.classList.contains('lg');
  const isHidden = el.classList.contains('hidden');
  el.className = `avatar${isSm ? ' sm' : ''}${isLg ? ' lg' : ''} tone-${getAvatarTone(seed ?? label)}${isHidden ? ' hidden' : ''}`;
  const cleanPath = avatarPath ? String(avatarPath) : '';
  el.dataset.avatarPath = cleanPath;
  el.textContent = getAvatarInitials(label);

  if (cleanPath && typeof fetchAvatarUrl === 'function') {
    Promise.resolve(fetchAvatarUrl(cleanPath))
      .then((blobUrl) => {
        if (!blobUrl || el.dataset.avatarPath !== cleanPath) return;
        const img = document.createElement('img');
        img.className = 'avatar-img';
        img.src = blobUrl;
        img.alt = '';
        img.referrerPolicy = 'no-referrer';
        img.addEventListener('error', () => {
          if (el.dataset.avatarPath === cleanPath) {
            el.textContent = getAvatarInitials(label);
          }
        });
        el.textContent = '';
        el.appendChild(img);
      })
      .catch(() => {});
  }
}

export function createAvatarElement(label, seed, small = false, avatarPath = null, fetchAvatarUrl = null) {
  const av = document.createElement('span');
  av.className = `avatar${small ? ' sm' : ''} tone-${getAvatarTone(seed ?? label)}`;
  av.setAttribute('aria-hidden', 'true');
  applyAvatarElement(av, avatarPath, label, seed, fetchAvatarUrl);
  return av;
}
