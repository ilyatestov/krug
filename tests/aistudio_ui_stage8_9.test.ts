import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = process.cwd();
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('AI Studio Stage 8/9 UI polish is integrated without changing API behavior', () => {
  const html = read('frontend/index.html');
  assert.match(html, /class="notif-label-full"/);
  assert.match(html, /class="notif-label-short"/);

  const css = read('frontend/styles.css');
  assert.match(css, /\.card-item-title\s*\{/);
  assert.match(css, /\.profile-bio-value\s*\{/);
  assert.match(css, /\.msg-edit-save-btn\s*\{/);
  assert.match(css, /\.preview-media-audio\s*\{/);
  assert.match(css, /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /min-height:\s*34px;\s*min-width:\s*46px;/);
  assert.match(css, /padding:\s*0\.42rem 0\.55rem 0\.24rem;/);
  assert.equal((css.match(/\{/g) || []).length, (css.match(/\}/g) || []).length);

  assert.match(read('frontend/modals/org-modals.js'), /title\.className = 'card-item-title'/);
  assert.match(read('frontend/modals/bot-modals.js'), /name\.className = 'card-item-title'/);
  assert.match(read('frontend/modals/ai-modals.js'), /head\.className = 'card-item-title'/);
  assert.match(read('frontend/modals/user-modals.js'), /bioVal\.className = 'profile-bio-value'/);
  assert.doesNotMatch(read('frontend/modals/user-modals.js'), /bioVal\.style\.marginTop/);
  assert.match(read('frontend/message-item.js'), /save\.className = 'msg-edit-save-btn'/);
  assert.doesNotMatch(read('frontend/message-item.js'), /save\.style\.marginTop/);
  assert.match(read('frontend/ui.js'), /audio\.className = 'preview-media-audio'/);
  assert.doesNotMatch(read('frontend/ui.js'), /audio\.style\.width/);
});
