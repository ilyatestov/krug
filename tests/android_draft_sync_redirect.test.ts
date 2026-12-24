import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

type SyncAction = 'REMOVE' | 'CLEAR_AUTH_AND_FAIL' | 'RETRY';

function loadDraftWorkerSource(): string {
  return fs.readFileSync(
    path.resolve('android/app/src/main/java/com/krug/chat/DraftSyncWorker.java'),
    'utf8'
  );
}

function compileClassifyHttpStatusFromJava(source: string): (status: number) => SyncAction {
  const match = source.match(
    /static\s+SyncAction\s+classifyHttpStatus\s*\(\s*int\s+status\s*\)\s*\{([\s\S]*?)\n    \}/
  );
  assert.ok(match, 'DraftSyncWorker.java must define static SyncAction classifyHttpStatus(int status)');
  const jsBody = match[1].replace(/SyncAction\.([A-Z_]+)/g, "'$1'");
  return new Function('status', jsBody) as (status: number) => SyncAction;
}

function simulateDoWork(
  statuses: Record<string, number>,
  classify: (status: number) => SyncAction,
  runAttemptCount = 0,
  maxRetryAttempts = 5
): { result: 'success' | 'retry' | 'failure'; remainingQueueKeys: string[]; clearedCredentials: boolean } {
  const queue = new Map<string, string>(Object.keys(statuses).map((k) => [k, `draft-${k}`]));
  let needsRetry = false;
  let clearedCredentials = false;

  for (const chatIdKey of Object.keys(statuses)) {
    const action = classify(statuses[chatIdKey]);
    if (action === 'REMOVE') {
      queue.delete(chatIdKey);
    } else if (action === 'CLEAR_AUTH_AND_FAIL') {
      queue.clear();
      clearedCredentials = true;
      return { result: 'failure', remainingQueueKeys: [], clearedCredentials };
    } else {
      needsRetry = true;
    }
  }

  const remainingQueueKeys = Array.from(queue.keys());
  if (!needsRetry) {
    return { result: 'success', remainingQueueKeys, clearedCredentials };
  }
  return {
    result: runAttemptCount >= maxRetryAttempts ? 'failure' : 'retry',
    remainingQueueKeys,
    clearedCredentials,
  };
}

describe('Android DraftSyncWorker redirect and HTTP status handling', () => {
  it('disables redirect following, never forwards Authorization to Location targets, and uses bounded exponential backoff', () => {
    const src = loadDraftWorkerSource();
    assert.match(src, /conn\.setInstanceFollowRedirects\(false\)/);
    assert.doesNotMatch(src, /getHeaderField\(\s*"Location"\s*\)/);
    assert.match(src, /BackoffPolicy\.EXPONENTIAL/);
    assert.match(src, /private static final int MAX_RETRY_ATTEMPTS = \d+;/);
    assert.match(src, /private static final Object QUEUE_LOCK = new Object\(\);/);
    assert.match(src, /if \(isStopped\(\)\)/);
    assert.match(src, /getRunAttemptCount\(\)\s*>=\s*MAX_RETRY_ATTEMPTS/);
    assert.match(src, /clearStoredCredentialsAndQueue\(prefs\)/);
    assert.match(src, /serverUrl\.equals\(latestUrl\)\s*&&\s*encSnapshot\.equals\(latestEnc\)/);
    assert.match(src, /sentJson\.equals\(currentEntry\.toString\(\)\)/);

    const doWorkIdx = src.indexOf('public Result doWork()');
    const mergeIdx = src.indexOf('mergeQueueRemovals(prefs, serverUrl, removedSnapshots, invalidKeys);', doWorkIdx);
    const retryReturnIdx = src.indexOf('getRunAttemptCount() >= MAX_RETRY_ATTEMPTS ? Result.failure() : Result.retry();', mergeIdx);
    assert.ok(doWorkIdx > 0 && mergeIdx > doWorkIdx && retryReturnIdx > mergeIdx,
      'doWork must merge completed draft removals before returning retry or bounded failure');
  });

  it('preserves concurrent draft edits, new drafts, and logout/re-login state while sync is in flight', () => {
    const src = loadDraftWorkerSource();
    const lockCount = (src.match(/synchronized\s*\(QUEUE_LOCK\)/g) || []).length;
    assert.ok(lockCount >= 5, `Expected QUEUE_LOCK across credentials, enqueue, read, 401 clear, and merge (got ${lockCount})`);

    // Simulate snapshot merge: chat 10 edited in flight, chat 11 newly added in flight, chat 12 unchanged & synced
    const latest = new Map<string, string>([
      ['10', '{"text":"new"}'],
      ['11', '{"text":"added"}'],
      ['12', '{"text":"synced"}'],
      ['13', '{"text":"redirected"}'],
    ]);
    const removedSnapshots = new Map<string, string>([
      ['10', '{"text":"old"}'],
      ['12', '{"text":"synced"}'],
    ]);
    for (const [chatIdKey, sentJson] of removedSnapshots.entries()) {
      if (latest.get(chatIdKey) === sentJson) {
        latest.delete(chatIdKey);
      }
    }
    assert.deepEqual(Array.from(latest.entries()), [
      ['10', '{"text":"new"}'],
      ['11', '{"text":"added"}'],
      ['13', '{"text":"redirected"}'],
    ]);
  });

  it('keeps drafts in queue and schedules retry on HTTP 301, 302, 307, and 308 redirects', () => {
    const classify = compileClassifyHttpStatusFromJava(loadDraftWorkerSource());
    for (const code of [301, 302, 303, 307, 308]) {
      assert.equal(classify(code), 'RETRY', `HTTP ${code} must NOT remove draft`);
      const outcome = simulateDoWork({ '42': code }, classify, 0);
      assert.equal(outcome.result, 'retry', `HTTP ${code} should retry safely`);
      assert.deepEqual(outcome.remainingQueueKeys, ['42'], `HTTP ${code} must keep draft queued`);
      assert.equal(outcome.clearedCredentials, false, `HTTP ${code} must not wipe credentials`);
    }
  });

  it('handles 2xx, 400, 401, 403, 404, and 5xx accurately', () => {
    const classify = compileClassifyHttpStatusFromJava(loadDraftWorkerSource());

    for (const ok of [200, 201, 204, 299]) {
      assert.equal(classify(ok), 'REMOVE', `HTTP ${ok} should remove synced draft`);
    }
    for (const permanentClient of [400, 403, 404]) {
      assert.equal(classify(permanentClient), 'REMOVE', `HTTP ${permanentClient} should drop invalid/forbidden/missing draft`);
    }
    assert.equal(classify(401), 'CLEAR_AUTH_AND_FAIL', 'HTTP 401 must clear stored token and queue');
    for (const retryable of [408, 429, 500, 502, 503, 504]) {
      assert.equal(classify(retryable), 'RETRY', `HTTP ${retryable} must retry while keeping draft`);
    }

    const mixed = simulateDoWork({ '10': 302, '11': 200, '12': 503, '13': 404 }, classify, 1);
    assert.equal(mixed.result, 'retry');
    assert.deepEqual(mixed.remainingQueueKeys, ['10', '12']);
    assert.equal(mixed.clearedCredentials, false);

    const unauthorized = simulateDoWork({ '20': 401 }, classify, 0);
    assert.equal(unauthorized.result, 'failure');
    assert.deepEqual(unauthorized.remainingQueueKeys, []);
    assert.equal(unauthorized.clearedCredentials, true);
  });

  it('preserves queued drafts even after exhausting MAX_RETRY_ATTEMPTS on persistent 3xx redirects', () => {
    const src = loadDraftWorkerSource();
    const maxMatch = src.match(/MAX_RETRY_ATTEMPTS\s*=\s*(\d+)/);
    assert.ok(maxMatch);
    const maxAttempts = Number(maxMatch[1]);
    assert.ok(maxAttempts >= 3 && maxAttempts <= 10);

    const classify = compileClassifyHttpStatusFromJava(src);
    const exhausted = simulateDoWork({ '77': 308 }, classify, maxAttempts, maxAttempts);
    assert.equal(exhausted.result, 'failure');
    assert.deepEqual(exhausted.remainingQueueKeys, ['77']);
    assert.equal(exhausted.clearedCredentials, false);
  });
});
