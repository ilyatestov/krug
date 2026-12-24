import {
  decryptPrivateKeyBackup,
  encryptPrivateKeyBackup,
  exportPrivateJwk,
  exportPublicJwk,
  generateDeviceKeyPair,
  generateRecoveryPhrase,
  getActiveDeviceKeys,
  importPrivateJwk,
  isWebCryptoAvailable,
  setActiveDeviceKeys,
} from '../e2ee.js';

function getVerifiedKey(chatId) {
  return `krug_e2ee_verified_${chatId}`;
}

export async function openE2eeModal({
  currentChatId,
  currentUser,
  api,
  openModal,
  closeModal,
  showToast,
}) {
  if (!isWebCryptoAvailable()) {
    showToast('Web Crypto API недоступен в этом браузере');
    return;
  }
  let info;
  try {
    info = await api(`/e2ee/chats/${currentChatId}/keys`);
  } catch (err) {
    showToast(err?.message || 'Не удалось загрузить параметры E2EE');
    return;
  }

  openModal('Сквозное шифрование (E2EE)', (body) => {
    const stack = document.createElement('div');
    stack.className = 'stack';

    const statusCard = document.createElement('div');
    statusCard.className = 'card-item';
    statusCard.textContent = info.e2ee_enabled
      ? 'Статус: E2EE включено (сообщения шифруются на устройстве).'
      : 'Статус: обычный чат (E2EE отключено по умолчанию).';
    stack.appendChild(statusCard);

    if (!info.e2ee_enabled) {
      const enableBtn = document.createElement('button');
      enableBtn.type = 'button';
      enableBtn.className = 'sm';
      enableBtn.textContent = 'Включить E2EE для этого чата';
      enableBtn.addEventListener('click', async () => {
        enableBtn.disabled = true;
        try {
          await api(`/e2ee/chats/${currentChatId}/enable`, { method: 'POST' });
          showToast('Режим E2EE включён');
          closeModal();
          openE2eeModal({ currentChatId, currentUser, api, openModal, closeModal, showToast });
        } catch (err) {
          showToast(err?.message || 'Не удалось включить E2EE');
          enableBtn.disabled = false;
        }
      });
      stack.appendChild(enableBtn);
    }

    const activeKeys = currentUser ? getActiveDeviceKeys(currentUser.id) : null;
    const regBtn = document.createElement('button');
    regBtn.type = 'button';
    regBtn.className = 'secondary sm';
    regBtn.textContent = activeKeys
      ? `Ключ устройства готов (#${activeKeys.deviceId})`
      : 'Сгенерировать и зарегистрировать ключ устройства';
    regBtn.addEventListener('click', async () => {
      if (!currentUser) return;
      regBtn.disabled = true;
      try {
        const pair = await generateDeviceKeyPair();
        const pubJwk = await exportPublicJwk(pair.publicKey);
        const privJwk = await exportPrivateJwk(pair.privateKey);
        const res = await api('/e2ee/devices', {
          method: 'POST',
          body: JSON.stringify({ label: 'Браузер', public_jwk: pubJwk }),
        });
        setActiveDeviceKeys(currentUser.id, {
          deviceId: res.device.id,
          publicJwk: pubJwk,
          privateJwk: privJwk,
          fingerprint: res.device.fingerprint,
        });
        showToast('Публичный ключ устройства зарегистрирован');
        closeModal();
        openE2eeModal({ currentChatId, currentUser, api, openModal, closeModal, showToast });
      } catch (err) {
        showToast(err?.message || 'Не удалось зарегистрировать ключ');
        regBtn.disabled = false;
      }
    });
    stack.appendChild(regBtn);

    if (info.safety_fingerprint) {
      const fpCard = document.createElement('div');
      fpCard.className = 'card-item stack';
      const fpTitle = document.createElement('b');
      fpTitle.textContent = 'Отпечаток безопасности чата';
      const fpCode = document.createElement('div');
      fpCode.className = 'tabular-nums';
      fpCode.style.fontFamily = 'monospace';
      fpCode.textContent = info.safety_fingerprint;

      const verified = localStorage.getItem(getVerifiedKey(currentChatId)) === info.safety_fingerprint;
      const verBtn = document.createElement('button');
      verBtn.type = 'button';
      verBtn.className = verified ? 'sm' : 'secondary sm';
      verBtn.textContent = verified ? 'Отпечаток подтверждён' : 'Подтвердить отпечаток';
      verBtn.addEventListener('click', () => {
        if (verified) localStorage.removeItem(getVerifiedKey(currentChatId));
        else localStorage.setItem(getVerifiedKey(currentChatId), info.safety_fingerprint);
        closeModal();
        openE2eeModal({ currentChatId, currentUser, api, openModal, closeModal, showToast });
      });
      fpCard.append(fpTitle, fpCode, verBtn);
      stack.appendChild(fpCard);
    }

    const backupTitle = document.createElement('b');
    backupTitle.textContent = 'Резервная копия ключей';
    stack.appendChild(backupTitle);

    const createBackupBtn = document.createElement('button');
    createBackupBtn.type = 'button';
    createBackupBtn.className = 'secondary sm';
    createBackupBtn.textContent = 'Создать копию с резервной фразой';
    createBackupBtn.addEventListener('click', async () => {
      const keys = currentUser ? getActiveDeviceKeys(currentUser.id) : null;
      if (!keys?.privateJwk) {
        showToast('Сначала создайте ключ устройства');
        return;
      }
      createBackupBtn.disabled = true;
      try {
        const phrase = generateRecoveryPhrase(12);
        const enc = await encryptPrivateKeyBackup(keys.privateJwk, phrase);
        await api('/e2ee/recovery-backup', { method: 'PUT', body: JSON.stringify(enc) });
        closeModal();
        openModal('Сохраните резервную фразу', (pBody) => {
          const pStack = document.createElement('div');
          pStack.className = 'stack';
          const warn = document.createElement('div');
          warn.textContent = 'Запишите фразу сейчас. Сервер не хранит её и не сможет восстановить ключи без неё.';
          const phraseInp = document.createElement('input');
          phraseInp.type = 'text';
          phraseInp.readOnly = true;
          phraseInp.value = phrase;
          phraseInp.setAttribute('aria-label', 'Резервная фраза восстановления');
          const okBtn = document.createElement('button');
          okBtn.type = 'button';
          okBtn.className = 'sm';
          okBtn.textContent = 'Я сохранил(а) фразу';
          okBtn.addEventListener('click', closeModal);
          pStack.append(warn, phraseInp, okBtn);
          pBody.appendChild(pStack);
        });
      } catch (err) {
        showToast(err?.message || 'Не удалось сохранить копию');
        createBackupBtn.disabled = false;
      }
    });
    stack.appendChild(createBackupBtn);

    const restoreRow = document.createElement('div');
    restoreRow.className = 'row';
    restoreRow.style.flexWrap = 'wrap';
    restoreRow.style.gap = '6px';
    const phraseInput = document.createElement('input');
    phraseInput.placeholder = 'Введите резервную фразу для восстановления…';
    phraseInput.style.flex = '1';
    phraseInput.style.minWidth = '180px';
    phraseInput.setAttribute('aria-label', 'Фраза для восстановления ключей');
    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'secondary sm';
    restoreBtn.textContent = 'Восстановить';
    const handleRestore = async () => {
      const phrase = phraseInput.value.trim();
      if (!phrase) {
        showToast('Введите резервную фразу');
        phraseInput.focus();
        return;
      }
      if (!currentUser) return;
      restoreBtn.disabled = true;
      try {
        const res = await api('/e2ee/recovery-backup');
        if (!res?.backup) throw new Error('Резервная копия не найдена');
        const privJwk = await decryptPrivateKeyBackup(res.backup, phrase);
        await importPrivateJwk(privJwk);
        setActiveDeviceKeys(currentUser.id, {
          deviceId: null,
          privateJwk: privJwk,
          publicJwk: { kty: privJwk.kty, crv: privJwk.crv, x: privJwk.x, y: privJwk.y },
        });
        showToast('Ключ успешно восстановлен в памяти браузера');
        phraseInput.value = '';
      } catch (err) {
        showToast(err?.message || 'Неверная фраза или повреждённая копия');
      } finally {
        restoreBtn.disabled = false;
      }
    };
    restoreBtn.addEventListener('click', handleRestore);
    phraseInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void handleRestore();
      }
    });
    restoreRow.append(phraseInput, restoreBtn);
    stack.appendChild(restoreRow);

    body.appendChild(stack);
  });
}
