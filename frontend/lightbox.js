import { getFilePreviewKind } from './format.js';
import { trapFocusInContainer } from './ui.js';

export function createLightboxController({
  state,
  dom,
  media,
  triggerFileSave,
  actions,
  showToast,
}) {
  let lastFocusedEl = null;
  let slideRequestSeq = 0;

  function renderLightboxSlide() {
    if (!dom.lightboxOverlay || state.lightboxSlides.length === 0) return;
    if (state.lightboxIndex < 0) state.lightboxIndex = 0;
    if (state.lightboxIndex >= state.lightboxSlides.length) {
      state.lightboxIndex = state.lightboxSlides.length - 1;
    }
    const slide = state.lightboxSlides[state.lightboxIndex];
    const captionText = slide.caption || slide.file?.filename || '';
    if (dom.lightboxCounter) {
      dom.lightboxCounter.textContent = `${state.lightboxIndex + 1} / ${state.lightboxSlides.length}`;
    }
    if (dom.lightboxCaption) {
      dom.lightboxCaption.textContent = captionText;
    }
    if (dom.lightboxPrevBtn) dom.lightboxPrevBtn.classList.toggle('hidden', state.lightboxSlides.length <= 1);
    if (dom.lightboxNextBtn) dom.lightboxNextBtn.classList.toggle('hidden', state.lightboxSlides.length <= 1);
    if (dom.lightboxJumpBtn) dom.lightboxJumpBtn.classList.toggle('hidden', !slide.messageId);
    if (dom.lightboxImg && slide.file) {
      const reqId = ++slideRequestSeq;
      dom.lightboxImg.alt = captionText || 'Изображение';
      const cached = state.thumbUrlCache.get(slide.file.id);
      if (cached) {
        dom.lightboxImg.setAttribute('aria-busy', 'false');
        dom.lightboxImg.src = cached;
      } else {
        dom.lightboxImg.setAttribute('aria-busy', 'true');
        dom.lightboxImg.removeAttribute('src');
        media
          .fetchFileBlob(slide.file, true)
          .then((blob) => {
            const url = URL.createObjectURL(blob);
            state.thumbUrlCache.set(slide.file.id, url);
            if (
              reqId === slideRequestSeq &&
              state.lightboxSlides[state.lightboxIndex]?.file?.id === slide.file.id
            ) {
              dom.lightboxImg.src = url;
              dom.lightboxImg.setAttribute('aria-busy', 'false');
            }
          })
          .catch(() => {
            if (
              reqId === slideRequestSeq &&
              state.lightboxSlides[state.lightboxIndex]?.file?.id === slide.file.id
            ) {
              dom.lightboxImg.setAttribute('aria-busy', 'false');
              if (typeof showToast === 'function') {
                showToast('Не удалось загрузить изображение');
              }
            }
          });
      }
    }
  }

  function openLightbox(slides, startIndex = 0) {
    if (!dom.lightboxOverlay || !Array.isArray(slides) || slides.length === 0) return;
    if (!isOpen() && typeof document !== 'undefined') {
      lastFocusedEl = document.activeElement;
    }
    state.lightboxSlides = slides;
    state.lightboxIndex = Math.max(0, Math.min(slides.length - 1, Number(startIndex) || 0));
    dom.lightboxOverlay.classList.remove('hidden');
    renderLightboxSlide();
    if (dom.lightboxCloseBtn && typeof dom.lightboxCloseBtn.focus === 'function') {
      dom.lightboxCloseBtn.focus();
    }
  }

  function closeLightbox() {
    slideRequestSeq += 1;
    if (dom.lightboxOverlay) dom.lightboxOverlay.classList.add('hidden');
    if (dom.lightboxImg) {
      dom.lightboxImg.setAttribute('aria-busy', 'false');
      dom.lightboxImg.removeAttribute('src');
    }
    state.lightboxSlides = [];
    state.lightboxIndex = 0;
    const toRestore = lastFocusedEl;
    lastFocusedEl = null;
    if (toRestore && toRestore.isConnected && typeof toRestore.focus === 'function') {
      toRestore.focus();
    }
  }

  function openLightboxForMessage(messageId) {
    const imageSlides = state.loadedMessages
      .filter(
        (item) =>
          item &&
          !item.is_deleted &&
          item.file &&
          getFilePreviewKind(item.file.mime_type, item.file.filename) === 'image'
      )
      .map((item) => ({
        file: item.file,
        messageId: item.id,
        caption: item.body && !item.body.startsWith('Файл:') ? item.body : item.file.filename,
      }));
    const idx = imageSlides.findIndex((s) => Number(s.messageId) === Number(messageId));
    if (idx >= 0) {
      openLightbox(imageSlides, idx);
    }
  }

  function isOpen() {
    return Boolean(dom.lightboxOverlay && !dom.lightboxOverlay.classList.contains('hidden'));
  }

  function handleKeydown(e) {
    if (!isOpen()) return false;
    if (e.key === 'Tab') {
      return trapFocusInContainer(dom.lightboxOverlay, e);
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      closeLightbox();
      return true;
    }
    if (e.key === 'ArrowLeft' && state.lightboxSlides.length > 1) {
      e.preventDefault();
      state.lightboxIndex =
        (state.lightboxIndex - 1 + state.lightboxSlides.length) % state.lightboxSlides.length;
      renderLightboxSlide();
      return true;
    }
    if (e.key === 'ArrowRight' && state.lightboxSlides.length > 1) {
      e.preventDefault();
      state.lightboxIndex = (state.lightboxIndex + 1) % state.lightboxSlides.length;
      renderLightboxSlide();
      return true;
    }
    return false;
  }

  function bindEvents() {
    if (dom.lightboxCloseBtn) dom.lightboxCloseBtn.addEventListener('click', closeLightbox);
    if (dom.lightboxPrevBtn) {
      dom.lightboxPrevBtn.addEventListener('click', () => {
        if (state.lightboxSlides.length <= 1) return;
        state.lightboxIndex =
          (state.lightboxIndex - 1 + state.lightboxSlides.length) % state.lightboxSlides.length;
        renderLightboxSlide();
      });
    }
    if (dom.lightboxNextBtn) {
      dom.lightboxNextBtn.addEventListener('click', () => {
        if (state.lightboxSlides.length <= 1) return;
        state.lightboxIndex = (state.lightboxIndex + 1) % state.lightboxSlides.length;
        renderLightboxSlide();
      });
    }
    if (dom.lightboxDownloadBtn) {
      dom.lightboxDownloadBtn.addEventListener('click', async () => {
        const slide = state.lightboxSlides[state.lightboxIndex];
        if (!slide?.file || dom.lightboxDownloadBtn.disabled) return;
        dom.lightboxDownloadBtn.disabled = true;
        try {
          const blob = await media.fetchFileBlob(slide.file, false);
          triggerFileSave(slide.file, blob);
        } catch (err) {
          showToast(err?.message || 'Не удалось скачать файл');
        } finally {
          dom.lightboxDownloadBtn.disabled = false;
        }
      });
    }
    if (dom.lightboxJumpBtn) {
      dom.lightboxJumpBtn.addEventListener('click', () => {
        const slide = state.lightboxSlides[state.lightboxIndex];
        const targetId = slide?.messageId;
        closeLightbox();
        if (targetId && state.currentChatId) void actions.jumpToChatMessage(state.currentChatId, targetId);
      });
    }
    if (dom.lightboxOverlay) {
      dom.lightboxOverlay.addEventListener('click', (e) => {
        if (e.target === dom.lightboxOverlay || e.target.classList.contains('lightbox-stage')) {
          closeLightbox();
        }
      });
    }
  }

  return {
    openLightbox,
    closeLightbox,
    openLightboxForMessage,
    handleKeydown,
    bindEvents,
  };
}
