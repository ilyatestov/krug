import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import {
  createSession,
  destroySession,
  generateTotpSecret,
  hashPassword,
  pruneExpiredSessions,
  totpCode,
  validateSession,
  verifyPassword,
  verifyTotp,
} from '../src/auth.ts';
import { exportStoreSnapshot, restoreStoreSnapshot } from '../src/backup.ts';
import { cacheClear, cacheDeleteByPrefix, cacheGet, cacheSet, makeKey } from '../src/cache.ts';
import { scanFile } from '../src/files.ts';
import {
  addChatMember,
  addMessage,
  db,
  getChatMessages,
  getMessageReactions,
  isChatMember,
  nowIso,
  resetStore,
  toggleMessageReaction,
} from '../src/store.ts';
import {
  parsePositiveInt,
  sanitizeText,
  validateEmail,
  validatePasswordStrength,
  validateUsername,
} from '../src/validation.ts';
import { validateWebhookUrl } from '../src/webhooks.ts';

describe('Unit Tests: Core Modules', () => {
  beforeEach(() => {
    resetStore();
    cacheClear();
  });

  it('validation.ts sanitizes XSS payloads and validates usernames, passwords, emails, and IDs', () => {
    assert.equal(sanitizeText('  Привет, Круг!  '), 'Привет, Круг!');
    assert.throws(() => sanitizeText('<script>alert(1)</script>'));
    assert.throws(() => sanitizeText('<svg onload=alert(1)>'));
    assert.throws(() => sanitizeText('javascript:alert(1)'));
    assert.throws(() => sanitizeText('data:text/html,<script>1</script>'));

    assert.equal(validateUsername('ivan_01.test-2'), 'ivan_01.test-2');
    assert.throws(() => validateUsername('ab'));
    assert.throws(() => validateUsername('bad name!'));

    assert.equal(validatePasswordStrength('secret6'), 'secret6');
    assert.throws(() => validatePasswordStrength('12345'));

    assert.equal(validateEmail('user@example.com'), 'user@example.com');
    assert.throws(() => validateEmail('invalid-email'));

    assert.equal(parsePositiveInt('42'), 42);
    assert.throws(() => parsePositiveInt('0'));
    assert.throws(() => parsePositiveInt('-5'));
    assert.throws(() => parsePositiveInt('abc'));
  });

  it('auth.ts hashes passwords with PBKDF2, verifies TOTP RFC 6238, and manages session TTL', () => {
    const salt = '0123456789abcdef0123456789abcdef';
    const hash = hashPassword('MySecretPass123', salt);
    assert.equal(verifyPassword('MySecretPass123', hash, salt), true);
    assert.equal(verifyPassword('WrongPass', hash, salt), false);

    const secret = generateTotpSecret();
    const code = totpCode(secret);
    assert.match(code, /^\d{6}$/);
    assert.equal(verifyTotp(secret, code), true);
    assert.equal(verifyTotp(secret, '000000'), false);

    const uid = ++db.seq.user;
    db.users.set(uid, {
      id: uid,
      username: 'unit_user',
      password_hash: hash,
      salt,
      role: 'member',
      display_name: null,
      avatar_path: null,
      bio: null,
      email: null,
      phone: null,
      privacy_show_email: 0,
      privacy_show_phone: 0,
      privacy_online_visible: 1,
      theme: 'light',
      notify_enabled: 1,
      notify_push: 1,
      notify_email: 0,
      two_factor_secret: null,
      two_factor_enabled: 0,
      created_at: nowIso(),
      last_login_at: null,
      is_active: 1,
    });

    const token = createSession(uid, '127.0.0.1', 'unit-test');
    assert.equal(validateSession(token), uid);

    // Expire session and prune
    for (const s of db.sessions.values()) {
      s.expires_at = Date.now() - 1000;
    }
    cacheClear();
    assert.equal(validateSession(token), null);
    assert.equal(pruneExpiredSessions(), 0); // already pruned inside validateSession

    const token2 = createSession(uid, '127.0.0.1', 'unit-test');
    assert.equal(destroySession(token2), true);
    assert.equal(validateSession(token2), null);
  });

  it('store.ts secondary indexes maintain O(1) lookups for members, messages, and reactions', () => {
    const now = nowIso();
    addChatMember({ chat_id: 1, user_id: 10, role: 'owner', joined_at: now, last_read_at: null });
    assert.equal(isChatMember(1, 10), true);
    assert.equal(isChatMember(1, 99), false);

    addMessage({
      id: 1,
      chat_id: 1,
      sender_id: 10,
      body: 'Тест',
      msg_type: 'text',
      file_id: null,
      reply_to: null,
      created_at: now,
      edited_at: null,
      read_at: null,
      delivered_at: now,
      is_deleted: 0,
      deleted_by: null,
    });
    assert.equal(getChatMessages(1).length, 1);

    assert.equal(toggleMessageReaction(1, 10, '🔥'), true);
    assert.equal(getMessageReactions(1).length, 1);
    assert.equal(toggleMessageReaction(1, 10, '🔥'), false);
    assert.equal(getMessageReactions(1).length, 0);
  });

  it('files.ts detects EICAR signature and webhooks.ts blocks SSRF targets', () => {
    assert.equal(scanFile(Buffer.from('normal file content')), 'clean');
    assert.equal(scanFile(Buffer.from('EICAR-STANDARD-ANTIVIRUS-TEST-FILE')), 'infected');

    assert.throws(() => validateWebhookUrl('ftp://example.com/hook'));
    assert.throws(() => validateWebhookUrl('http://localhost:3000/hook'));
    assert.throws(() => validateWebhookUrl('http://127.0.0.1/hook'));
    assert.throws(() => validateWebhookUrl('http://169.254.169.254/latest/meta-data/'));
    assert.throws(() => validateWebhookUrl('http://10.0.0.5/hook'));
    assert.throws(() => validateWebhookUrl('http://192.168.1.1/hook'));
    assert.throws(() => validateWebhookUrl('http://service.internal/hook'));
    assert.equal(validateWebhookUrl('https://hooks.example.org/krug').hostname, 'hooks.example.org');
  });

  it('cache.ts and backup.ts support prefix invalidation and full snapshot round-trip', () => {
    const k1 = `chat:1:${makeKey('поиск')}`;
    cacheSet(k1, { ok: true }, 60);
    assert.deepEqual(cacheGet(k1), { ok: true });
    assert.equal(cacheDeleteByPrefix('chat:1:'), 1);
    assert.equal(cacheGet(k1), null);

    addChatMember({ chat_id: 5, user_id: 2, role: 'owner', joined_at: nowIso(), last_read_at: null });
    db.chats.set(5, {
      id: 5,
      kind: 'group',
      title: 'Backup Chat',
      description: null,
      topic: null,
      is_private: 0,
      is_archived: 0,
      created_by: 2,
      created_at: nowIso(),
      updated_at: nowIso(),
    });
    const snap = exportStoreSnapshot();
    resetStore();
    assert.equal(db.chats.size, 0);

    const restored = restoreStoreSnapshot(snap);
    assert.equal(restored.restored_chats, 1);
    assert.equal(isChatMember(5, 2), true);
    assert.throws(() => restoreStoreSnapshot({ invalid: true }));
  });
});
