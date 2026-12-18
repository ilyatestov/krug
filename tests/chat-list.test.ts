import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createChatListRenderer } from '../frontend/chat-list.js';

function createElement(tagName) {
  return {
    tagName,
    children: [],
    attributes: {},
    listeners: {},
    style: {},
    className: '',
    textContent: '',
    title: '',
    append(...items) { this.children.push(...items); },
    appendChild(item) {
      if (item.isFragment) this.children.push(...item.children);
      else this.children.push(item);
      return item;
    },
    addEventListener(name, callback) { this.listeners[name] = callback; },
    setAttribute(name, value) { this.attributes[name] = value; },
  };
}

function createHarness({ chats = [], folder = 'all', archived = 0, currentChatId = null, user = { id: 7 }, draft = '' } = {}) {
  const listElement = createElement('div');
  const calls = { synced: 0, selected: [], pinned: [], icons: 0 };
  const documentRef = {
    createElement,
    createDocumentFragment() { return { isFragment: true, children: [], appendChild(item) { this.children.push(item); } }; },
  };
  const render = createChatListRenderer({
    documentRef,
    performanceRef: null,
    listElement,
    getChats: () => chats,
    getActiveFolder: () => folder,
    getShowArchived: () => archived,
    getCurrentChatId: () => currentChatId,
    getCurrentUser: () => user,
    localStorageRef: {},
    renderMetrics: { chatsMs: 0 },
    syncDocumentTitleAndUnreadTab: () => { calls.synced += 1; },
    filterChatsByFolder: (items, activeFolder) => activeFolder === 'all' ? items : items.filter((item) => item.chat.kind === activeFolder),
    createAvatarElement: (title, id) => ({ tagName: 'avatar', title, id }),
    fetchAvatarUrl: () => Promise.resolve(null),
    localizeChatKind: (kind) => kind === 'direct' ? 'Личный' : 'Группа',
    readChatDraft: () => draft,
    selectChat: (id) => calls.selected.push(id),
    toggleChatPin: (id) => calls.pinned.push(id),
    setButtonIcon: () => { calls.icons += 1; },
  });
  return { render, listElement, calls };
}

test('chat list shows the correct empty state for the active folder', () => {
  const harness = createHarness({ folder: 'unread' });
  harness.render();
  assert.equal(harness.listElement.children[0].textContent, 'Все чаты прочитаны');
  assert.equal(harness.calls.synced, 1);
});

test('chat list renders chat metadata, draft, unread badge and row actions', () => {
  const harness = createHarness({
    currentChatId: 42,
    draft: 'Черновик сообщения',
    chats: [{
      chat: { id: 42, title: 'Рабочий чат', kind: 'direct' },
      unread_count: 120,
      is_pinned: true,
      muted: true,
      member_count: 3,
      last_message_preview: 'Не должен заменять черновик',
    }],
  });
  harness.render();

  const row = harness.listElement.children[0];
  assert.match(row.className, /active/);
  assert.match(row.className, /has-unread/);
  assert.match(row.className, /pinned/);
  const [mainButton, pinButton] = row.children;
  assert.equal(mainButton.children[1].children[0].children[0].textContent, 'Рабочий чат');
  assert.equal(mainButton.children[1].children[0].children[1].children[0].textContent, 'Личный · тихо');
  assert.equal(mainButton.children[1].children[0].children[1].children[1].textContent, '99+');
  assert.equal(mainButton.children[1].children[1].children[0].textContent, 'Черновик: Черновик сообщения');
  mainButton.listeners.click();
  let stopped = false;
  pinButton.listeners.click({ stopPropagation() { stopped = true; } });
  assert.deepEqual(harness.calls.selected, [42]);
  assert.deepEqual(harness.calls.pinned, [42]);
  assert.equal(stopped, true);
  assert.equal(harness.calls.icons, 1);
});
