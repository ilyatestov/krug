import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { adminAuth, firebaseConfig } from '../src/lib/firebase-admin.ts';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close(() => reject(new Error('Failed to allocate free port')));
        return;
      }
      const port = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(port: number, proc: ChildProcess, timeoutMs = 8000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let exitedCode: number | null = null;
  let stderr = '';
  proc.stderr?.on('data', (chunk) => {
    stderr += String(chunk);
  });
  proc.once('exit', (code) => {
    exitedCode = code ?? 0;
  });

  while (Date.now() < deadline) {
    if (exitedCode !== null) {
      throw new Error(`Server exited prematurely with code ${exitedCode}. stderr=${stderr}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) {
        return (await res.json()) as Record<string, unknown>;
      }
    } catch {
      // Retry until ready
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for /health on port ${port}. stderr=${stderr}`);
}

async function stopProc(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      resolve();
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    proc.kill('SIGTERM');
  });
}

describe('Container & Cloud Run Startup Reliability', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');
  const tempDirs: string[] = [];

  after(() => {
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts and listens on configured PORT when launched via node server.ts in production mode', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-start-direct-'));
    tempDirs.push(tmpDir);
    const port = await getFreePort();
    const proc = spawn(process.execPath, [path.join(rootDir, 'server.ts')], {
      cwd: tmpDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: ` ${port} `,
        HOST: '127.0.0.1',
        KRUG_DATA_DIR: path.join(tmpDir, 'data'),
        KRUG_AUTO_RESTORE: '0',
        KRUG_AUTO_PERSIST: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const health = await waitForHealth(port, proc);
      assert.equal(health.status, 'ok');
    } finally {
      await stopProc(proc);
    }
  });

  it('starts and listens when invoked through a symlinked directory or file', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-start-link-'));
    tempDirs.push(tmpDir);
    const linkedRoot = path.join(tmpDir, 'workspace-link');
    fs.symlinkSync(rootDir, linkedRoot, 'dir');

    const port = await getFreePort();
    const proc = spawn(process.execPath, [path.join(linkedRoot, 'server.ts')], {
      cwd: tmpDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        HOST: '127.0.0.1',
        KRUG_DATA_DIR: path.join(tmpDir, 'data'),
        KRUG_AUTO_RESTORE: '0',
        KRUG_AUTO_PERSIST: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const health = await waitForHealth(port, proc);
      assert.equal(health.status, 'ok');
    } finally {
      await stopProc(proc);
    }
  });

  it('starts and listens via node --import tsx (Dockerfile entrypoint)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-start-tsx-'));
    tempDirs.push(tmpDir);
    const port = await getFreePort();
    const proc = spawn(process.execPath, ['--import', 'tsx', path.join(rootDir, 'server.ts')], {
      cwd: rootDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        HOST: '127.0.0.1',
        KRUG_DATA_DIR: path.join(tmpDir, 'data'),
        KRUG_AUTO_RESTORE: '0',
        KRUG_AUTO_PERSIST: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const health = await waitForHealth(port, proc);
      assert.equal(health.status, 'ok');
    } finally {
      await stopProc(proc);
    }
  });

  it('starts on 0.0.0.0 and answers /health and / immediately under Cloud Run K_SERVICE even with HOST=1, unreachable Redis, and unreachable SQL_HOST', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-start-cloudrun-'));
    tempDirs.push(tmpDir);
    const port = await getFreePort();
    const proc = spawn(process.execPath, [path.join(rootDir, 'server.ts')], {
      cwd: tmpDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        HOST: '1',
        K_SERVICE: 'krug-studio',
        KRUG_REDIS_URL: 'redis://127.0.0.1:1/0',
        SQL_HOST: '127.0.0.1',
        SQL_USER: 'krug',
        SQL_PASSWORD: 'invalid',
        SQL_DB_NAME: 'krug',
        KRUG_DATA_DIR: path.join(tmpDir, 'data'),
        KRUG_AUTO_RESTORE: '0',
        KRUG_AUTO_PERSIST: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const startMs = Date.now();
      const health = await waitForHealth(port, proc);
      assert.equal(health.status, 'ok');
      const rootRes = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(rootRes.status, 200);
      assert.ok(Date.now() - startMs < 5000);
    } finally {
      await stopProc(proc);
    }
  });

  it('ignores non-IP HOST=1 even outside Cloud Run and falls back to 0.0.0.0', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-start-badhost-'));
    tempDirs.push(tmpDir);
    const port = await getFreePort();
    const env = { ...process.env };
    delete env.K_SERVICE;
    delete env.K_REVISION;
    const proc = spawn(process.execPath, [path.join(rootDir, 'server.ts')], {
      cwd: tmpDir,
      env: {
        ...env,
        NODE_ENV: 'production',
        PORT: String(port),
        HOST: '1',
        KRUG_DATA_DIR: path.join(tmpDir, 'data'),
        KRUG_AUTO_RESTORE: '0',
        KRUG_AUTO_PERSIST: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    try {
      const health = await waitForHealth(port, proc);
      assert.equal(health.status, 'ok');
    } finally {
      await stopProc(proc);
    }
  });

  it('starts and listens when imported dynamically under K_SERVICE', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'krug-start-import-'));
    tempDirs.push(tmpDir);
    const port = await getFreePort();
    const serverUrl = new URL('../server.ts', import.meta.url).href;
    const proc = spawn(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(serverUrl)});`],
      {
        cwd: tmpDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          PORT: String(port),
          HOST: '1',
          K_SERVICE: 'krug-studio',
          KRUG_DATA_DIR: path.join(tmpDir, 'data'),
          KRUG_AUTO_RESTORE: '0',
          KRUG_AUTO_PERSIST: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    try {
      const health = await waitForHealth(port, proc);
      assert.equal(health.status, 'ok');
    } finally {
      await stopProc(proc);
    }
  });

  it('ships .dockerignore and glibc-based Dockerfile without dead config dependencies', () => {
    assert.ok(fs.existsSync(path.join(rootDir, '.dockerignore')));
    const dockerfile = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf-8');
    assert.ok(dockerfile.includes('node:22-slim'));
    assert.ok(dockerfile.includes('CMD ["node", "server.ts"]'));
    assert.ok(!dockerfile.includes('firebase-applet-config.json'));
  });

  it('exposes firebaseConfig safely and rejects invalid tokens cleanly', async () => {
    assert.equal(typeof firebaseConfig.projectId, 'string');
    await assert.rejects(() => adminAuth.verifyIdToken('not.a.valid.jwt'));
  });
});
