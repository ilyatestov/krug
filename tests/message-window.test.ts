import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMessageWindowRenderer } from '../frontend/message-window.js';

function createElement(tagName) {
  const element = {
    tagName,
    children: [],
    dataset: {},
    style: {},
    listeners: {},
    className: '',
    textContent: '',
    scrollTop: 0,
    scrollHeight: 240,
    attributes: {},
    append(...items) { items.forEach((item) => this.appendChild(item)); },
    appendChild(item) {
      if (item?.isFragment) item.children.forEach((child) => this.children.push(child));
      else this.children.push(item);
      item.parentNode = this;
      return item;
    },
    prepend(item) { this.children.unshift(item); item.parentNode = this; },
    addEventListener(name, callback) { this.listeners[name] = callback; },
    setAttribute(name, value) { this.attributes[name] = value; },
    scrollIntoView(options) { this.scrollOptions = options; },
    get innerHTML() { return this._innerHTML || ''; },
    set innerHTML(value) { this._innerHTML = value; if (value === '') this.children = []; },
  };
  return element;
}

function createHarness({ messages = [], windowEnd = null, hiddenBefore = 0, hiddenAfter = 0, search = false, firstUnread = null, hasMoreOlder = false } = {}) {
  const messagesElement = createElement('section');
  const state = { messages, windowEnd, unread: 2, hasMoreOlder };
  const calls = { older: 0, scrollUpdates: 0, roles: [], built: [], end: [] };
  const documentRef = {
    createElement,
    createDocumentFragment() { return { isFragment: true, children: [], appendChild(item) { this.children.push(item); } }; },
    getElementById(id) {
      const visit = (node) => {
        if (node?.id === id) return node;
        for (const child of node?.children || []) {
          const found = visit(child);
          if (found) return found;
        }
        return null;
      };
      return visit(messagesElement);
    },
  };
  const renderer = createMessageWindowRenderer({
    documentRef,
    performanceRef: null,
    messagesElement,
    getLoadedMessages: () => state.messages,
    getWindowEnd: () => state.windowEnd,
    setWindowEnd: (value) => { state.windowEnd = value; calls.end.push(value); },
    getHasMoreOlder: () => state.hasMoreOlder,
    getIsSearchView: () => search,
    getFirstUnreadMsgId: () => firstUnread,
    getUnreadWhileScrolled: () => state.unread,
    setUnreadWhileScrolled: (value) => { state.unread = value; },
    defaultMessageWindow: 3,
    renderMetrics: { messagesMs: 0 },
    computeMessageWindow: (length, end) => ({
      start: hiddenBefore,
      end: end ?? length - hiddenAfter,
      hiddenBefore,
      hiddenAfter,
    }),
    computeMessageGroupRoles: (rows, unreadId) => {
      calls.roles.push({ rows: rows.map((row) => row.id), unreadId });
      return rows.map(() => 'single');
    },
    getMessageDateKey: (iso) => iso.slice(0, 10),
    formatDayLabel: (iso) => `День ${iso.slice(0, 10)}`,
    buildMessageElement: (message, role) => {
      calls.built.push({ id: message.id, role });
      const node = createElement('article');
      node.dataset.msgId = String(message.id);
      return node;
    },
    createIcon: (name) => ({ icon: name }),
    loadOlderMessages: () => { calls.older += 1; },
    updateScrollBottomButton: () => { calls.scrollUpdates += 1; },
  });
  return { renderer, messagesElement, state, calls, documentRef };
}

test('message window renders day and unread dividers and preserves message order', () => {
  const harness = createHarness({
    messages: [
      { id: 1, created_at: '2026-12-17T10:00:00Z' },
      { id: 2, created_at: '2026-12-18T10:00:00Z' },
    ],
    firstUnread: 2,
  });

  harness.renderer.renderMessageWindow({ scrollTo: 'unread' });

  assert.deepEqual(harness.messagesElement.children.map((node) => node.className || node.tagName), [
    'day-divider',
    'article',
    'day-divider',
    'unread-divider',
    'article',
  ]);
  assert.equal(harness.messagesElement.children[2].textContent, 'День 2026-12-18');
  assert.equal(harness.messagesElement.children[3].children[0].textContent, 'Новые сообщения');
  assert.deepEqual(harness.calls.built.map((item) => item.id), [1, 2]);
  assert.deepEqual(harness.calls.roles[0], { rows: [1, 2], unreadId: 2 });
  assert.equal(harness.messagesElement.children[3].scrollOptions.block, 'center');
  assert.equal(harness.calls.scrollUpdates, 1);
});

test('empty message window shows search-specific empty state', () => {
  const harness = createHarness({ messages: [], search: true });

  harness.renderer.renderMessageWindow();

  const empty = harness.messagesElement.children.find((node) => node.className === 'messages-empty');
  assert.ok(empty);
  assert.equal(empty.children[1].textContent, 'Ничего не найдено');
  assert.equal(empty.children[0].children[0].icon, 'search');
});

test('history buttons update their labels and load older or newer messages', () => {
  const harness = createHarness({ messages: [{ id: 1, created_at: '2026-12-18T10:00:00Z' }] });

  harness.renderer.ensureOlderButton(4);
  const older = harness.documentRef.getElementById('loadOlderBtn');
  assert.equal(older.textContent, 'Показать ранние сообщения (в памяти: 4)');
  older.listeners.click();
  assert.equal(harness.calls.older, 1);

  harness.renderer.ensureNewerButton(5);
  const newer = harness.documentRef.getElementById('loadNewerBtn');
  assert.equal(newer.textContent, 'К последним сообщениям (скрыто: 5)');
  newer.listeners.click();
  assert.deepEqual(harness.calls.end, [null]);
  assert.equal(harness.state.windowEnd, null);
});
