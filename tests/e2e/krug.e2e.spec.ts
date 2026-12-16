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
  });
});
