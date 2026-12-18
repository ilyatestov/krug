import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOfflineQueueController } from '../frontend/offline.js';

function createQueueStore(initial = []) {
  const queues = new Map([[7, initial.map((item) => ({ ...item }))]]);

  return {
    read(userId) {
      return (queues.get(userId) || []).map((item) => ({ ...item }));
    },
    enqueue(userId, chatId, payload) {
      const queue = this.read(userId);
      queue.push({ id: `queued-${queue.length + 1}`, chatId: Number(chatId), payload });
      queues.set(userId, queue);
      return this.read(userId);
    },
    remove(userId, ids) {
      const idSet = new Set(ids);
      const queue = this.read(userId).filter((item) => !idSet.has(item.id));
      queues.set(userId, queue);
      return queue;
    },
  };
}

function createHarness({ initialQueue = [], online = true, api } = {}) {
  const queueStore = createQueueStore(initialQueue);
  const banner = { textContent: '', style: { display: 'none' } };
  const navigatorRef = { onLine: online };
  const listeners = {};
  const calls = { api: [], loadedMessages: [], loadedChats: 0, toasts: [] };
  const controller = createOfflineQueueController({
    api: async (url, options) => {
      calls.api.push({ url, options });
      if (api) return api(url, options, calls.api.length);
      return { ok: true };
    },
    queueStore,
    getCurrentUser: () => ({ id: 7 }),
    getCurrentChatId: () => 42,
    loadMessages: async (chatId) => calls.loadedMessages.push(chatId),
    loadChats: async () => { calls.loadedChats += 1; },
    showToast: (message) => calls.toasts.push(message),
    banner,
    navigatorRef,
    windowRef: {
      addEventListener: (name, callback) => { listeners[name] = callback; },
    },
  });

  return { controller, queueStore, banner, navigatorRef, listeners, calls };
}

test('offline queue sends pending messages and removes successful and permanent client errors', async () => {
  const initialQueue = [
    { id: 'one', chatId: 10, payload: { body: 'first' } },
    { id: 'two', chatId: 20, payload: { body: 'second' } },
  ];
  const harness = createHarness({
    initialQueue,
    api: async (_url, _options, callNumber) => {
      if (callNumber === 2) throw Object.assign(new Error('Invalid message'), { status: 400 });
      return { ok: true };
    },
  });

  harness.controller.refresh();
  await harness.controller.flush();

  assert.equal(harness.calls.api.length, 2);
  assert.equal(harness.calls.api[0].url, '/chats/10/messages');
  assert.equal(harness.calls.api[1].url, '/chats/20/messages');
  assert.deepEqual(harness.controller.getQueue(), []);
  assert.deepEqual(harness.calls.loadedMessages, [42]);
  assert.equal(harness.calls.loadedChats, 1);
  assert.deepEqual(harness.calls.toasts, ['Отложенные сообщения отправлены']);
  assert.equal(harness.banner.style.display, 'none');
});

test('offline queue keeps messages and stops retrying after a retryable error', async () => {
  const initialQueue = [
    { id: 'one', chatId: 10, payload: { body: 'first' } },
    { id: 'two', chatId: 20, payload: { body: 'second' } },
  ];
  const harness = createHarness({
    initialQueue,
    api: async () => {
      throw Object.assign(new Error('Rate limited'), { status: 429 });
    },
  });

  harness.controller.refresh();
  await harness.controller.flush();

  assert.equal(harness.calls.api.length, 1);
  assert.deepEqual(harness.controller.getQueue().map((item) => item.id), ['one', 'two']);
  assert.equal(harness.calls.loadedChats, 0);
  assert.deepEqual(harness.calls.toasts, []);
});

test('offline enqueue persists messages and updates the offline banner', () => {
  const harness = createHarness({ online: false });

  harness.controller.init();
  const count = harness.controller.enqueue(42, { body: 'queued while offline' });

  assert.equal(count, 1);
  assert.equal(harness.controller.getQueue().length, 1);
  assert.match(harness.banner.textContent, /в очереди сообщений: 1/);
  assert.equal(harness.banner.style.display, 'block');
  assert.equal(typeof harness.listeners.online, 'function');
  assert.equal(typeof harness.listeners.offline, 'function');
});
