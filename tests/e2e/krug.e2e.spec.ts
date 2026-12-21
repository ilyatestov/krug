// E2E spec for Playwright (`npx playwright test`)
// Placed outside tests/*.test.ts so `node --test` runs cleanly in environments without Playwright browsers.
import { test, expect } from '@playwright/test';

test.describe('Krug E2E Flows', () => {
  test('Register, create chat, send/edit message, upload file, toggle theme, offline queue', async ({ page }) => {
    const suffix = Date.now().toString(36);
    const username = `e2e_${suffix}`;

    await page.goto('/');
    await expect(page.locator('#auth')).toBeVisible();

    // Register & auto-login
    await page.fill('#u', username);
    await page.fill('#p', 'StrongPass123!');
    await page.click('#regBtn');
    await expect(page.locator('#app')).toBeVisible({ timeout: 10_000 });

    // Light/dark theme toggle
    await page.click('#themeBtn');
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');

    // Create chat
    await page.click('#newChatBtn');
    await page.fill('#modalBody input[placeholder="Название чата"]', `E2E Чат ${suffix}`);
    await page.click('#modalBody button:has-text("Создать")');
    await expect(page.locator('#chatHeaderTitle')).toContainText(`E2E Чат ${suffix}`);

    // Send message
    await page.fill('#msgInput', 'Привет из E2E');
    await page.click('#composer button[type="submit"]');
    await expect(page.locator('#messages')).toContainText('Привет из E2E');

    // Edit message
    const firstMsg = page.locator('.msg', { hasText: 'Привет из E2E' }).first();
    await firstMsg.hover();
    await firstMsg.locator('button:has-text("✎")').click();
    await page.fill('#modalBody textarea', 'Привет (отредактировано)');
    await page.click('#modalBody button:has-text("Сохранить")');
    await expect(page.locator('#messages')).toContainText('Привет (отредактировано)');

    // File attachment (opens attachment caption modal)
    await page.setInputFiles('#fileInput', {
      name: 'note.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('hello attachment'),
    });
    await page.click('#modalBody button:has-text("Отправить")');
    await expect(page.locator('#messages')).toContainText('note.txt');

    // Offline queue simulation
    await page.context().setOffline(true);
    await page.fill('#msgInput', 'Офлайн сообщение');
    await page.click('#composer button[type="submit"]');
    await page.context().setOffline(false);
    await expect(page.locator('#messages')).toContainText('Офлайн сообщение', { timeout: 10_000 });

    // 2FA setup flow in Profile modal
    await page.click('#profileBtn');
    await page.click('#modalBody button:has-text("Настроить 2FA")');
    await expect(page.locator('#modalBody')).toContainText('Секрет TOTP:');
    await page.keyboard.press('Escape');

    // Keyboard shortcuts help modal (? / Escape)
    await page.locator('#chatHeaderTitle').click();
    await page.keyboard.press('?');
    await expect(page.locator('#modalTitle')).toContainText('Справка');
    await expect(page.locator('#modalBody')).toContainText('Alt + W / M / T');
    await page.keyboard.press('Escape');
    await expect(page.locator('#modalBackdrop')).not.toBeVisible();
  });

  test('Accessibility audit & responsive layout / visual regression guard', async ({ page }) => {
    const consoleErrors: string[] = [];
    page.on('pageerror', (err) => consoleErrors.push(err.message));

    await page.setViewportSize({ width: 1280, height: 720 });
    await page.goto('/');
    await expect(page.locator('#auth')).toBeVisible();

    // Every visible button on auth screen must have an accessible name
    const unnamedButtons = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('button'))
        .filter((btn) => {
          const style = window.getComputedStyle(btn);
          return style.display !== 'none' && style.visibility !== 'hidden' && btn.offsetParent !== null;
        })
        .filter((btn) => !(btn.textContent?.trim() || btn.getAttribute('aria-label')?.trim() || btn.getAttribute('title')?.trim()))
        .map((btn) => btn.id || btn.className);
    });
    expect(unnamedButtons).toEqual([]);

    // No horizontal overflow on desktop viewport
    const desktopOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(desktopOverflow).toBe(false);

    // Optional baseline visual snapshot when KRUG_VISUAL_SNAPSHOTS=1
    if (process.env.KRUG_VISUAL_SNAPSHOTS === '1') {
      await expect(page).toHaveScreenshot('krug-auth-desktop.png', { fullPage: true, maxDiffPixelRatio: 0.02 });
    }

    // No horizontal overflow on mobile viewport
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1
    );
    expect(mobileOverflow).toBe(false);

    if (process.env.KRUG_VISUAL_SNAPSHOTS === '1') {
      await expect(page).toHaveScreenshot('krug-auth-mobile.png', { fullPage: true, maxDiffPixelRatio: 0.02 });
    }

    expect(consoleErrors).toEqual([]);
  });
});
