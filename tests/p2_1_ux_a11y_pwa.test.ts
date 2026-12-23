import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const ROOT = process.cwd();
const FRONTEND_DIR = path.join(ROOT, 'frontend');

describe('P2-1: UX, Accessibility & Graceful SW Update', () => {
  it('UX-03: sw.js bumps cache to v15+, caches /ui, and defers skipWaiting to message', () => {
    const sw = fs.readFileSync(path.join(FRONTEND_DIR, 'sw.js'), 'utf8');
    assert.match(sw, /const CACHE_NAME = 'krug-shell-v(1[5-9]|[2-9]\d)'/);
    assert.ok(sw.includes("'/ui'"), 'SHELL_ASSETS should include /ui');

    const installStart = sw.indexOf("addEventListener('install'");
    assert.ok(installStart >= 0, 'install listener must exist');
    const installBlock = sw.slice(installStart, sw.indexOf('});', installStart) + 3);
    assert.ok(!installBlock.includes('self.skipWaiting()'), 'install must not unconditionally call skipWaiting()');
    assert.match(sw, /addEventListener\('message'/);
    assert.ok(sw.includes("event.data.type === 'SKIP_WAITING'"));
    assert.ok(sw.includes('self.skipWaiting()'));
  });

  it('UX-03: pwa.js and index.html wire non-intrusive update banner', () => {
    const pwa = fs.readFileSync(path.join(FRONTEND_DIR, 'pwa.js'), 'utf8');
    const html = fs.readFileSync(path.join(FRONTEND_DIR, 'index.html'), 'utf8');

    assert.ok(html.includes('id="swUpdateBanner"'));
    assert.ok(html.includes('id="swUpdateBtn"'));
    assert.ok(html.includes('id="swUpdateDismissBtn"'));
    assert.ok(html.includes('aria-labelledby="modalTitle"'));
    assert.ok(html.includes('id="sidebarToggleBtn"'));

    assert.ok(pwa.includes('updatefound'));
    assert.ok(pwa.includes('reg.waiting'));
    assert.ok(pwa.includes('SKIP_WAITING'));
    assert.ok(pwa.includes('controllerchange'));
  });

  it('UX-02: format-storage.js & format.js persist text scale and sidebar collapse preferences', async () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const fmt = (await import('../frontend/format.js')) as {
      getTextScalePreference: (s: typeof storage) => string;
      setTextScalePreference: (s: typeof storage, v: string) => string;
      getSidebarCollapsedPreference: (s: typeof storage) => boolean;
      setSidebarCollapsedPreference: (s: typeof storage, v: boolean) => boolean;
    };

    assert.equal(fmt.getTextScalePreference(storage), 'md');
    assert.equal(fmt.setTextScalePreference(storage, 'lg'), 'lg');
    assert.equal(fmt.getTextScalePreference(storage), 'lg');
    assert.equal(fmt.setTextScalePreference(storage, 'invalid'), 'md');
    assert.equal(fmt.getTextScalePreference(storage), 'md');

    assert.equal(fmt.getSidebarCollapsedPreference(storage), false);
    assert.equal(fmt.setSidebarCollapsedPreference(storage, true), true);
    assert.equal(fmt.getSidebarCollapsedPreference(storage), true);
    assert.equal(fmt.setSidebarCollapsedPreference(storage, false), false);
    assert.equal(fmt.getSidebarCollapsedPreference(storage), false);
  });

  it('UX-02: ui.js trapFocusInContainer wraps Tab and Shift+Tab cleanly', async () => {
    const ui = (await import('../frontend/ui.js')) as {
      trapFocusInContainer: (
        container: unknown,
        event: { key: string; shiftKey?: boolean; preventDefault: () => void },
        doc?: { activeElement: unknown }
      ) => boolean;
    };

    let focused: unknown = null;
    const makeBtn = (name: string) => ({
      name,
      disabled: false,
      hidden: false,
      style: { display: '' },
      getAttribute: () => null,
      closest: () => null,
      focus() {
        focused = this;
      },
    });
    const first = makeBtn('first');
    const last = makeBtn('last');
    const container = {
      querySelectorAll: () => [first, last],
      contains: (el: unknown) => el === first || el === last,
    };

    let prevented = false;
    assert.equal(
      ui.trapFocusInContainer(
        container,
        {
          key: 'Tab',
          shiftKey: false,
          preventDefault: () => {
            prevented = true;
          },
        },
        { activeElement: last }
      ),
      true
    );
    assert.equal(prevented, true);
    assert.equal(focused, first);

    prevented = false;
    assert.equal(
      ui.trapFocusInContainer(
        container,
        {
          key: 'Tab',
          shiftKey: true,
          preventDefault: () => {
            prevented = true;
          },
        },
        { activeElement: first }
      ),
      true
    );
    assert.equal(prevented, true);
    assert.equal(focused, last);
  });

  it('UX-01 & UX-02: styles.css defines mobile bottom sheet, >=44px targets, text scale, and reduced motion', () => {
    const css = fs.readFileSync(path.join(FRONTEND_DIR, 'styles.css'), 'utf8');
    assert.ok(css.includes('html[data-text-scale="sm"]'));
    assert.ok(css.includes('html[data-text-scale="lg"]'));
    assert.ok(css.includes('body.sidebar-collapsed #sidebar'));
    assert.ok(css.includes('border-radius: 20px 20px 0 0'));
    assert.ok(css.includes('#modalCard::before'));
    assert.ok(css.includes('min-height: 52px'));
    assert.ok(css.includes('min-height: 54px'));
    assert.ok(css.includes('env(safe-area-inset-top, 0px)'));
    assert.ok(css.includes('animation: none !important;'));
    assert.ok(css.includes('#chatHeaderActions button'));
    assert.ok(css.includes('.reaction-chip'));
    assert.ok(css.includes('.emoji-picker-btn'));
  });
});
