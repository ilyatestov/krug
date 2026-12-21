import assert from 'node:assert/strict';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  writeSnapshotAtomically,
  writeSnapshotAtomicallyAsync,
} from '../src/backupStorage.ts';

function createBlockedTarget(): { root: string; target: string; sentinel: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'krug-backup-atomic-'));
  const target = path.join(root, 'blocked.json');
  mkdirSync(target);
  const sentinel = path.join(target, 'keep.txt');
  writeFileSync(sentinel, 'keep existing target contents', 'utf-8');
  return { root, target, sentinel };
}

describe('atomic backup snapshot writes', () => {
  it('removes the synchronous temporary file when rename fails', () => {
    const { root, target, sentinel } = createBlockedTarget();
    try {
      assert.throws(() => writeSnapshotAtomically(target, 'replacement payload'));
      assert.deepEqual(readdirSync(root), ['blocked.json']);
      assert.equal(readFileSync(sentinel, 'utf-8'), 'keep existing target contents');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes the asynchronous temporary file when rename fails', async () => {
    const { root, target, sentinel } = createBlockedTarget();
    try {
      await assert.rejects(writeSnapshotAtomicallyAsync(target, 'replacement payload'));
      assert.deepEqual(readdirSync(root), ['blocked.json']);
      assert.equal(readFileSync(sentinel, 'utf-8'), 'keep existing target contents');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
