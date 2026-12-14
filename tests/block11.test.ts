import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  countUnreadStats,
  filterUnreadChats,
  getAdjacentChatId,
} from '../frontend/format.js';
import { buildPollView, parsePollCreatePayload } from '../src/polls.ts';
import { addPoll, resetStore, setPollVotesForUser } from '../src/store.ts';

test('Block 11: parsePollCreatePayload normalizes, deduplicates, and validates poll options', () => {
  const parsed = parsePollCreatePayload({
    question: '  Какой транспорт использовать?  ',
    options: ['WebSocket', 'SSE', 'websocket', '  ', 'Polling'],
    allows_multiple: true,
  });

  assert.equal(parsed.question, 'Какой транспорт использовать?');
  assert.deepEqual(parsed.options, ['WebSocket', 'SSE', 'Polling']);
  assert.equal(parsed.allowsMultiple, true);

  assert.throws(() => parsePollCreatePayload({ question: '', options: ['A', 'B'] }), /вопрос/);
  assert.throws(() => parsePollCreatePayload({ question: 'Опрос', options: ['Только один'] }), /от 2 до 10/);
  assert.throws(
    () =>
      parsePollCreatePayload({
        question: 'Опрос',
        options: Array.from({ length: 11 }, (_, i) => `Вариант ${i + 1}`),
      }),
    /от 2 до 10/
  );
});

test('Block 11: buildPollView aggregates unique voters and viewer selections', () => {
  resetStore();
  const poll = {
    id: 1,
    chat_id: 10,
    message_id: 100,
    creator_id: 5,
    question: 'Удобное время?',
    options: [
      { id: 1, text: '10:00' },
      { id: 2, text: '14:00' },
    ],
    allows_multiple: true,
    is_closed: false,
    created_at: new Date().toISOString(),
    closed_at: null,
  };
  addPoll(poll);

  setPollVotesForUser(poll.id, 5, [1, 2]);
  setPollVotesForUser(poll.id, 6, [1]);

  const viewForUser5 = buildPollView(poll, 5);
  assert.equal(viewForUser5.total_votes, 3);
  assert.equal(viewForUser5.total_voters, 2);
  assert.deepEqual(viewForUser5.my_option_ids, [1, 2]);
  assert.equal(viewForUser5.options[0].votes, 2);
  assert.equal(viewForUser5.options[1].votes, 1);

  const viewAnonymous = buildPollView(poll);
  assert.deepEqual(viewAnonymous.my_option_ids, []);
});

test('Block 11: frontend unread filter, stats counter, and Alt+Arrow chat navigation helpers work cleanly', () => {
  const chats = [
    { chat: { id: 11, title: 'Общий' }, unread_count: 0 },
    { chat: { id: 12, title: 'Алерты' }, unread_count: 3 },
    { chat: { id: 13, title: 'Релизы' }, unread_count: 2 },
  ];

  const unread = filterUnreadChats(chats);
  assert.deepEqual(
    unread.map((c) => c.chat.id),
    [12, 13]
  );

  const stats = countUnreadStats(chats);
  assert.deepEqual(stats, { totalMessages: 5, unreadChats: 2 });

  assert.equal(getAdjacentChatId(chats, 11, 1), 12);
  assert.equal(getAdjacentChatId(chats, 13, 1), 11);
  assert.equal(getAdjacentChatId(chats, 11, -1), 13);
  assert.equal(getAdjacentChatId([], 11, 1), null);
});

test('Block 11: OpenAPI specification and SW shell cache include new modules and routes', () => {
  const openapi = fs.readFileSync(path.resolve('docs/openapi.yaml'), 'utf8');
  assert.match(openapi, /\/events:/);
  assert.match(openapi, /\/chats\/\{chat_id\}\/typing:/);
  assert.match(openapi, /\/chats\/\{chat_id\}\/polls:/);
  assert.match(openapi, /\/chats\/\{chat_id\}\/polls\/\{poll_id\}\/vote:/);
  assert.match(openapi, /\/chats\/\{chat_id\}\/polls\/\{poll_id\}\/close:/);

  const sw = fs.readFileSync(path.resolve('frontend/sw.js'), 'utf8');
  assert.match(sw, /\/realtime\.js/);
  assert.match(sw, /\/polls\.js/);
});
