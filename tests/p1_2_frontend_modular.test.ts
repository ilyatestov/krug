import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const FRONTEND_DIR = path.join(ROOT_DIR, 'frontend');

function collectJsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out.sort();
}

function parseStaticImports(source: string): string[] {
  const specs: string[] = [];
  const re = /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source)) !== null) {
    const spec = match[1];
    if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
      specs.push(spec);
    }
  }
  return specs;
}

function resolveFrontendImport(fromFile: string, spec: string): string {
  if (spec.startsWith('/')) {
    return path.join(FRONTEND_DIR, spec.slice(1));
  }
  return path.resolve(path.dirname(fromFile), spec);
}

test('P1-2: every frontend JS module stays within max 580/600 lines and SW caches all modules', () => {
  const files = collectJsFiles(FRONTEND_DIR);
  assert.ok(files.length >= 25, `Expected modular frontend layout (>= 25 JS files), got ${files.length}`);

  const swSource = fs.readFileSync(path.join(FRONTEND_DIR, 'sw.js'), 'utf8');
  assert.match(swSource, /const CACHE_NAME = 'krug-shell-v(1[3-9]|[2-9]\d)'/);

  for (const file of files) {
    const rel = '/' + path.relative(FRONTEND_DIR, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).length;
    assert.ok(lines <= 580, `Frontend module ${rel} has ${lines} lines (expected <= 580)`);
    if (rel !== '/sw.js') {
      assert.ok(
        swSource.includes(`'${rel}'`),
        `frontend/sw.js SHELL_ASSETS is missing modular script ${rel}`
      );
    }
  }
});

test('P1-2: frontend ES module dependency graph is valid and strictly acyclic', () => {
  const files = collectJsFiles(FRONTEND_DIR).filter((f) => path.basename(f) !== 'sw.js');
  const graph = new Map<string, string[]>();

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const deps = parseStaticImports(src).map((spec) => resolveFrontendImport(file, spec));
    for (const dep of deps) {
      assert.ok(fs.existsSync(dep), `Broken frontend import in ${path.relative(FRONTEND_DIR, file)}: ${dep}`);
    }
    graph.set(file, deps);
  }

  const state = new Map<string, 'visiting' | 'visited'>();
  const stack: string[] = [];

  function dfs(node: string) {
    state.set(node, 'visiting');
    stack.push(node);
    for (const dep of graph.get(node) || []) {
      const s = state.get(dep);
      if (s === 'visiting') {
        const cycle = [...stack.slice(stack.indexOf(dep)), dep]
          .map((p) => path.relative(FRONTEND_DIR, p))
          .join(' -> ');
        assert.fail(`Circular frontend module dependency detected: ${cycle}`);
      }
      if (!s) dfs(dep);
    }
    stack.pop();
    state.set(node, 'visited');
  }

  for (const file of files) {
    if (!state.has(file)) dfs(file);
  }
});

test('P1-2: format.js and modals.js barrels re-export all split submodule symbols', async () => {
  const formatBarrel = await import(pathToFileURL(path.join(FRONTEND_DIR, 'format.js')).href);
  const formatMarkdown = await import(pathToFileURL(path.join(FRONTEND_DIR, 'format-markdown.js')).href);
  const formatStorage = await import(pathToFileURL(path.join(FRONTEND_DIR, 'format-storage.js')).href);
  const formatChats = await import(pathToFileURL(path.join(FRONTEND_DIR, 'format-chats.js')).href);

  for (const mod of [formatMarkdown, formatStorage, formatChats]) {
    for (const key of Object.keys(mod)) {
      assert.ok(key in formatBarrel, `Missing format.js barrel re-export for ${key}`);
      assert.equal(formatBarrel[key], mod[key]);
    }
  }

  const modalsBarrel = await import(pathToFileURL(path.join(FRONTEND_DIR, 'modals.js')).href);
  const modalSubFiles = [
    'avatars.js',
    'search-help.js',
    'chat-actions.js',
    'chat-manage.js',
    'user-modals.js',
    'admin-modals.js',
    'media-modals.js',
  ];
  for (const sub of modalSubFiles) {
    const mod = await import(pathToFileURL(path.join(FRONTEND_DIR, 'modals', sub)).href);
    for (const key of Object.keys(mod)) {
      assert.ok(key in modalsBarrel, `Missing modals.js barrel re-export for ${key} from modals/${sub}`);
      assert.equal(modalsBarrel[key], mod[key]);
    }
  }
});

test('P1-2: extracted frontend/state.js helpers work cleanly in Node runtime', async () => {
  const stateMod = await import(pathToFileURL(path.join(FRONTEND_DIR, 'state.js')).href);
  const appState = stateMod.createAppState('?invite=invite_token_12345');
  assert.equal(appState.pendingInviteToken, 'invite_token_12345');
  assert.equal(appState.activeFolder, 'all');
  assert.equal(appState.showArchived, 0);
  assert.ok(appState.selectedMsgIds instanceof Set);

  assert.equal(stateMod.localizeChatKind('direct'), 'Личный');
  assert.equal(stateMod.localizeChatKind('channel'), 'Канал');
  assert.equal(stateMod.localizeChatKind('topic'), 'Тема');
  assert.equal(stateMod.localizeChatKind('group'), 'Группа');

  assert.equal(stateMod.formatTime(''), '');
  assert.match(stateMod.formatTime('2026-06-15T12:34:00Z'), /^\d{2}:\d{2}$/);
});
