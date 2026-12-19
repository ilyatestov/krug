export function initPwaInstall({
  installButton,
  updateBanner,
  updateButton,
  dismissButton,
  openModal,
  showToast,
}) {
  let deferredInstallPrompt = null;
  let waitingWorker = null;
  let updateRequested = false;
  let reloading = false;

  function isStandalonePwa() {
    return (
      (typeof window.matchMedia === 'function' && window.matchMedia('(display-mode: standalone)').matches) ||
      window.navigator.standalone === true
    );
  }

  function isIosBrowser() {
    return /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
  }

  function updatePwaInstallButton() {
    if (!installButton) return;
    if (isStandalonePwa()) {
      installButton.classList.add('hidden');
      return;
    }
    const shouldShow = Boolean(deferredInstallPrompt) || isIosBrowser();
    installButton.classList.toggle('hidden', !shouldShow);
  }

  function showUpdateBanner(worker) {
    if (!worker) return;
    waitingWorker = worker;
    if (updateButton) {
      updateButton.disabled = false;
      updateButton.textContent = 'Обновить';
    }
    if (updateBanner) {
      updateBanner.classList.remove('hidden');
    }
  }

  function hideUpdateBanner() {
    if (updateBanner) {
      updateBanner.classList.add('hidden');
    }
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredInstallPrompt = event;
    updatePwaInstallButton();
  });

  window.addEventListener('appinstalled', () => {
    deferredInstallPrompt = null;
    updatePwaInstallButton();
    showToast('Приложение «Круг» установлено');
  });

  if (installButton) {
    installButton.addEventListener('click', async () => {
      if (deferredInstallPrompt) {
        deferredInstallPrompt.prompt();
        try {
          await deferredInstallPrompt.userChoice;
        } catch {}
        deferredInstallPrompt = null;
        updatePwaInstallButton();
        return;
      }

      if (isIosBrowser()) {
        openModal('Установить «Круг» на iOS', (body) => {
          const stack = document.createElement('div');
          stack.className = 'stack';

          const step1 = document.createElement('div');
          step1.className = 'card-item';
          step1.textContent = '1. Нажмите кнопку «Поделиться» в нижней или верхней панели Safari.';

          const step2 = document.createElement('div');
          step2.className = 'card-item';
          step2.textContent = '2. Выберите пункт «На экран „Домой“» (Add to Home Screen).';

          stack.append(step1, step2);
          body.appendChild(stack);
        });
      }
    });
  }

  if (updateButton) {
    updateButton.addEventListener('click', () => {
      if (!waitingWorker) {
        hideUpdateBanner();
        return;
      }
      updateRequested = true;
      updateButton.disabled = true;
      updateButton.textContent = 'Обновление…';
      waitingWorker.postMessage({ type: 'SKIP_WAITING' });
    });
  }

  if (dismissButton) {
    dismissButton.addEventListener('click', () => {
      hideUpdateBanner();
    });
  }

  updatePwaInstallButton();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!updateRequested || reloading) return;
      reloading = true;
      window.location.reload();
    });

    navigator.serviceWorker
      .register('/sw.js')
      .then((reg) => {
        if (reg.waiting && navigator.serviceWorker.controller) {
          showUpdateBanner(reg.waiting);
        }
        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              showUpdateBanner(installing);
            }
          });
        });
      })
      .catch(() => {});
  }

  return { updatePwaInstallButton, isStandalonePwa, isIosBrowser, showUpdateBanner, hideUpdateBanner };
}
