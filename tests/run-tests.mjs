import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const SERVER_DIR = path.join(REPO_ROOT, 'sidecars', 'hub_server');

const { parseFrontmatter, scanInventory } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'scanner.mjs')));
const { parseGitHubUrl } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'github.mjs')));
const { loadRegistry, upsertRegistryItem } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'registry.mjs')));
const { moveToRecycleBin } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'recycle.mjs')));
const { getPluginStatus, installPlugin, RUNTIME_ENTRIES, uninstallPlugin } = await import(
  pathToUrl(path.join(REPO_ROOT, 'install.mjs'))
);

function pathToUrl(p) {
  return new URL(`file:///${p.replace(/\\/g, '/')}`).href;
}

async function recycleIfWindows(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return;
  if (process.platform === 'win32') {
    await moveToRecycleBin(dirPath).catch(() => {});
  }
}

test('1. parseFrontmatter and scanInventory return valid inventory structure', () => {
  const tmpDataDir = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-inv-'));
  try {
    const fm = parseFrontmatter('---\nname: demo-skill\ndescription: >-\n  Hello world\n---\n# Body');
    assert.equal(fm.name, 'demo-skill');
    assert.equal(fm.description, 'Hello world');

    const inv = scanInventory(tmpDataDir);
    assert.ok(inv && typeof inv === 'object');
    assert.ok(inv.summary && typeof inv.summary.totalCount === 'number');
    assert.ok(Array.isArray(inv.items));
  } finally {
    recycleIfWindows(tmpDataDir);
  }
});

test('2. parseGitHubUrl accepts valid GitHub URLs and rejects unsafe inputs', () => {
  const parsed = parseGitHubUrl('https://github.com/JolieWu591/antigravity-skill-plugin-manager');
  assert.equal(parsed.owner, 'JolieWu591');
  assert.equal(parsed.repo, 'antigravity-skill-plugin-manager');
  assert.equal(parsed.repoUrl, 'https://github.com/JolieWu591/antigravity-skill-plugin-manager');

  const withTree = parseGitHubUrl('https://github.com/example/repo/tree/main/skills/my-skill');
  assert.equal(withTree.branch, 'main');
  assert.equal(withTree.subpath, 'skills/my-skill');

  assert.throws(() => parseGitHubUrl('file:///etc/passwd'));
  assert.throws(() => parseGitHubUrl('https://evil.com/foo;calc'));
  assert.throws(() => parseGitHubUrl('https://github.com/foo/bar/../baz'));
});

test('3. registry loadRegistry and upsertRegistryItem persist atomically in temp dir', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-reg-'));
  try {
    const empty = loadRegistry(tmpDataDir);
    assert.equal(empty.version, 1);
    assert.deepEqual(empty.items, {});

    upsertRegistryItem(tmpDataDir, 'skill:demo', {
      kind: 'skill',
      id: 'demo',
      repoUrl: 'https://github.com/example/demo',
      status: 'up-to-date',
    });

    const reloaded = loadRegistry(tmpDataDir);
    assert.equal(reloaded.items['skill:demo'].repoUrl, 'https://github.com/example/demo');
    assert.equal(reloaded.items['skill:demo'].status, 'up-to-date');
  } finally {
    await recycleIfWindows(tmpDataDir);
  }
});

test('4. recycle moveToRecycleBin moves throwaway directory safely to Windows Recycle Bin', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows Recycle Bin test runs only on win32');
    return;
  }
  const tmpParent = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-rec-'));
  const throwaway = path.join(tmpParent, 'throwaway');
  fs.mkdirSync(throwaway, { recursive: true });
  fs.writeFileSync(path.join(throwaway, 'smoke.txt'), 'safe recycle test', 'utf8');

  try {
    const res = await moveToRecycleBin(throwaway);
    assert.equal(res.moved, true);
    assert.equal(fs.existsSync(throwaway), false);
  } finally {
    await recycleIfWindows(tmpParent);
  }
});

test('5. standalone HTTP server serves UI assets and inventory endpoint', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-srv-'));
  const serverPath = path.join(SERVER_DIR, 'server.mjs');
  const child = spawn(
    process.execPath,
    [serverPath, '--standalone', '--port', '0', '--data-dir', tmpDataDir],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  );

  try {
    const baseUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for standalone server')), 10000);
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString();
        const m = buf.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      });
      child.stderr.on('data', (chunk) => {
        buf += chunk.toString();
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${buf}`));
      });
    });

    const htmlRes = await fetch(`${baseUrl}/global`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.ok(html.includes('外部扩展与技能更新中心'));

    const cssRes = await fetch(`${baseUrl}/app.css`);
    assert.equal(cssRes.status, 200);

    const jsRes = await fetch(`${baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);

    const invRes = await fetch(`${baseUrl}/api/inventory`);
    assert.equal(invRes.status, 200);
    const invJson = await invRes.json();
    assert.ok(Array.isArray(invJson.items));
  } finally {
    child.kill();
    await recycleIfWindows(tmpDataDir);
  }
});

test('6. install.mjs deploys pure runtime entries and cleanly uninstalls to Recycle Bin', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows Recycle Bin installer test runs only on win32');
    return;
  }
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-inst-'));
  const targetDir = path.join(tmpRoot, 'plugins', 'extension-hub');

  try {
    const res = await installPlugin({ targetDir, skipValidate: true });
    assert.equal(res.ok, true);
    assert.equal(res.version, '1.0.2');

    const deployedEntries = fs.readdirSync(targetDir).sort();
    assert.deepEqual(deployedEntries, [...RUNTIME_ENTRIES].sort());
    assert.equal(fs.existsSync(path.join(targetDir, 'tests')), false);
    assert.equal(fs.existsSync(path.join(targetDir, 'install.mjs')), false);

    const manifest = JSON.parse(fs.readFileSync(path.join(targetDir, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'extension-hub');
    assert.equal(manifest.author?.name, 'JolieWu591');

    const st = await getPluginStatus({ targetDir, skipValidate: true });
    assert.equal(st.installed, true);
    assert.equal(st.sidecarPresent, true);

    const un = await uninstallPlugin({ targetDir });
    assert.equal(un.ok, true);
    assert.equal(un.movedToRecycleBin, true);
    assert.equal(fs.existsSync(targetDir), false);
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});
