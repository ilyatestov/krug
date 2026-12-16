import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type net from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../server.ts';
import { cacheClear } from '../src/cache.ts';
import { resetStore } from '../src/store.ts';

function readPngDimensions(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  assert.ok(buf.subarray(0, 8).equals(pngSig), `Invalid PNG signature: ${filePath}`);
  assert.equal(buf.subarray(12, 16).toString('ascii'), 'IHDR', `Missing IHDR chunk: ${filePath}`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe('Block 3: PWA Icons, Manifest, Service Worker & Asset Serving', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const frontendDir = path.join(root, 'frontend');
  let server: http.Server;
  let baseUrl = '';

  before(async () => {
    resetStore();
    cacheClear();
    const app = createApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address() as net.AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('provides valid PNG icons at exact PWA/iOS dimensions and a multi-resolution favicon.ico', () => {
    assert.deepEqual(readPngDimensions(path.join(frontendDir, 'icon-192.png')), { width: 192, height: 192 });
    assert.deepEqual(readPngDimensions(path.join(frontendDir, 'icon-512.png')), { width: 512, height: 512 });
    assert.deepEqual(readPngDimensions(path.join(frontendDir, 'icon-maskable-192.png')), { width: 192, height: 192 });
    assert.deepEqual(readPngDimensions(path.join(frontendDir, 'icon-maskable-512.png')), { width: 512, height: 512 });
    assert.deepEqual(readPngDimensions(path.join(frontendDir, 'apple-touch-icon.png')), { width: 180, height: 180 });

    const ico = fs.readFileSync(path.join(frontendDir, 'favicon.ico'));
    assert.equal(ico.readUInt16LE(0), 0);
    assert.equal(ico.readUInt16LE(2), 1); // ICO type
    assert.ok(ico.readUInt16LE(4) >= 3); // multi-size ICO (16, 32, 48)
  });

  it('configures manifest.json, sw.js cache v2, and index.html PWA tags cleanly', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(frontendDir, 'manifest.json'), 'utf-8')) as {
      id: string;
      name: string;
      short_name: string;
      start_url: string;
      scope: string;
      display: string;
      theme_color: string;
      background_color: string;
      icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
    };

    assert.equal(manifest.id, '/');
    assert.equal(manifest.start_url, '/');
    assert.equal(manifest.scope, '/');
    assert.equal(manifest.display, 'standalone');
    assert.ok(manifest.short_name.length > 0 && manifest.short_name.length <= 12);
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 4);

    for (const icon of manifest.icons) {
      assert.ok(icon.purpose === 'any' || icon.purpose === 'maskable');
      assert.equal(icon.type, 'image/png');
      const iconPath = path.join(frontendDir, icon.src.replace(/^\//, ''));
      assert.ok(fs.existsSync(iconPath), `Missing manifest icon: ${icon.src}`);
      const [w, h] = icon.sizes.split('x').map(Number);
      assert.deepEqual(readPngDimensions(iconPath), { width: w, height: h });
    }

    const sw = fs.readFileSync(path.join(frontendDir, 'sw.js'), 'utf-8');
    assert.ok(!sw.includes("'krug-shell-v1'"));
    assert.ok(/'krug-shell-v(?:1\d+|[2-9]\d*)'/.test(sw));
    assert.ok(sw.includes('/icon-192.png'));
    assert.ok(sw.includes('/icon-512.png'));
    assert.ok(sw.includes('/icon-maskable-512.png'));
    assert.ok(sw.includes('/apple-touch-icon.png'));
    assert.ok(sw.includes("addEventListener('push'"));
    assert.ok(sw.includes("addEventListener('notificationclick'"));

    const html = fs.readFileSync(path.join(frontendDir, 'index.html'), 'utf-8');
    assert.ok(html.includes('href="/manifest.json"'));
    assert.ok(html.includes('href="/apple-touch-icon.png"'));
    assert.ok(html.includes('name="theme-color"'));
    assert.ok(html.includes('id="installPwaBtn"'));
    assert.ok(html.includes('id="googleLoginBtn"'));
  });

  it('serves index, manifest, sw.js, favicon, and all PWA PNG icons with HTTP 200', async () => {
    const paths = [
      { url: '/', type: 'text/html' },
      { url: '/ui', type: 'text/html' },
      { url: '/manifest.json', type: 'application/json' },
      { url: '/sw.js', type: 'javascript' },
      { url: '/favicon.ico', type: 'icon' },
      { url: '/icon-192.png', type: 'image/png' },
      { url: '/icon-512.png', type: 'image/png' },
      { url: '/icon-maskable-192.png', type: 'image/png' },
      { url: '/icon-maskable-512.png', type: 'image/png' },
      { url: '/apple-touch-icon.png', type: 'image/png' },
    ];

    for (const item of paths) {
      const res = await fetch(`${baseUrl}${item.url}`);
      assert.equal(res.status, 200, `Expected 200 for ${item.url}, got ${res.status}`);
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      assert.ok(ctype.includes(item.type), `Expected ${item.type} for ${item.url}, got ${ctype}`);
    }
  });
});
