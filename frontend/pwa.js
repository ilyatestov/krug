export function initPwaInstall({ installButton, openModal, showToast }) {
  let deferredInstallPrompt = null;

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

  updatePwaInstallButton();

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  return { updatePwaInstallButton, isStandalonePwa, isIosBrowser };
}
