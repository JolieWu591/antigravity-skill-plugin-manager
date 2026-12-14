import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const SERVER_DIR = path.join(REPO_ROOT, 'sidecars', 'hub_server');

const {
  isChuanbanEcosystemPluginDir,
  parseFrontmatter,
  scanInventory,
  scanPluginsOnDisk
} = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'scanner.mjs')));
const { parseGitHubUrl } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'github.mjs')));
const {
  computeMultiSourceSha,
  isModelScopeUrl,
  parseModelScopeInputList,
  parseModelScopeUrl
} = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'modelscope.mjs')));
const { execFileAsync, resolveGitExe } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'paths.mjs')));
const {
  auditZipEntries,
  computeCompositeSha,
  ensureSkillFrontmatter,
  readZipEntries
} = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'redskill.mjs')));
const { loadRegistry, upsertRegistryItem } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'registry.mjs')));
const {
  assembleNativePluginFromClaudeMarketplace,
  convertClaudeCommandToSkillMd,
  copyCleanSkillDir,
  discoverClaudeMarketplace,
  updateMultiSourcePlugin
} = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'installer.mjs')));
const { moveToRecycleBin } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'recycle.mjs')));
const { getPluginStatus, installPlugin, RUNTIME_ENTRIES, uninstallPlugin } = await import(
  pathToUrl(path.join(REPO_ROOT, 'install.mjs'))
);
const {
  SELF_PLUGIN_ID,
  applyPreset,
  deleteCustomPreset,
  listPresets,
  saveCustomPreset,
  togglePluginState
} = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'lifecycle.mjs')));

function buildTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const compressed = entry.deflate ? zlib.deflateRawSync(rawBuf) : rawBuf;
    const method = entry.deflate ? 8 : 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    localParts.push(local, nameBuf, compressed);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);

    cdParts.push(cd, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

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
    assert.equal(res.version, '1.4.0');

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

test('7. readZipEntries & auditZipEntries handle stored/deflated zips, reject Zip-Slip, and flag scripts', () => {
  const safeZip = buildTestZip([
    { name: 'SKILL.md', data: '---\nname: demo\ndescription: demo skill\n---\n# Body', deflate: true },
    { name: 'references/guide.md', data: 'Reference notes', deflate: false }
  ]);
  const entries = readZipEntries(safeZip);
  assert.equal(entries.length, 2);
  assert.equal(entries[1].data.toString('utf8'), 'Reference notes');

  const safeAudit = auditZipEntries(entries);
  assert.equal(safeAudit.safe, true);
  assert.equal(safeAudit.docs.length, 2);
  assert.equal(safeAudit.execs.length, 0);

  const riskyZip = buildTestZip([
    { name: 'SKILL.md', data: '# Skill', deflate: false },
    { name: 'scripts/run.py', data: 'import subprocess\nsubprocess.run(["echo", "hi"])', deflate: true }
  ]);
  const riskyAudit = auditZipEntries(readZipEntries(riskyZip));
  assert.equal(riskyAudit.safe, false);
  assert.equal(riskyAudit.execs.length, 1);
  assert.ok(riskyAudit.dangerHits.length >= 1);

  const slipZip = buildTestZip([{ name: '../evil.txt', data: 'oops', deflate: false }]);
  assert.throws(() => readZipEntries(slipZip), /路径穿越/);
});

test('8. ensureSkillFrontmatter preserves existing valid frontmatter and synthesizes missing header', () => {
  const validMd = '---\nname: existing-skill\ndescription: Already valid\n---\n\n# Content\n';
  const kept = ensureSkillFrontmatter(validMd, 'existing-skill');
  assert.equal(kept.synthesized, false);
  assert.equal(kept.text, validMd);

  const bareMd = 'Sample Workflow\n\n触发条件与适用场景\n\nWhen the user provides input, run step 1-3.\n';
  const fixed = ensureSkillFrontmatter(bareMd, 'sample-workflow');
  assert.equal(fixed.synthesized, true);
  const parsed = parseFrontmatter(fixed.text);
  assert.equal(parsed.name, 'sample-workflow');
  assert.ok(parsed.description.includes('When the user provides input'));
  assert.ok(fixed.text.endsWith(bareMd));
});

test('9. computeCompositeSha is deterministic and scanInventory tracks RedSkill metadata', async () => {
  const rsMap = {
    'demo-b': { installedVersion: '1.0.0', installedSha256: 'a'.repeat(64) },
    'demo-a': { installedVersion: '1.0.1', installedSha256: 'b'.repeat(64) }
  };
  const sha1 = computeCompositeSha(rsMap);
  const sha2 = computeCompositeSha({ 'demo-a': rsMap['demo-a'], 'demo-b': rsMap['demo-b'] });
  assert.equal(sha1, sha2);
  assert.equal(sha1.length, 7);

  const tmpDataDir = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-rs-'));
  try {
    upsertRegistryItem(tmpDataDir, 'plugin:demo-redskill-pack', {
      kind: 'plugin',
      id: 'demo-redskill-pack',
      sourceType: 'redskill',
      repoUrl: null,
      adapter: 'redskill-pack',
      updateMode: 'auto-update',
      redskillSkills: rsMap,
      status: 'up-to-date'
    });
    const reg = loadRegistry(tmpDataDir);
    assert.equal(reg.items['plugin:demo-redskill-pack'].sourceType, 'redskill');
    assert.equal(reg.items['plugin:demo-redskill-pack'].adapter, 'redskill-pack');
    const inv = scanInventory(tmpDataDir);
    assert.ok(inv && inv.summary && typeof inv.summary.trackableCount === 'number');
  } finally {
    await recycleIfWindows(tmpDataDir);
  }
});

test('10. convertClaudeCommandToSkillMd converts command markdown to slash-invocable SKILL.md', () => {
  const rawCmd = [
    '---',
    'description: Run a full product discovery cycle',
    'argument-hint: "<product or feature idea>"',
    '---',
    '',
    '# /discover -- Full Discovery Cycle',
    '',
    'Step 1: Gather context.'
  ].join('\n');

  const converted = convertClaudeCommandToSkillMd(rawCmd, 'discover');
  const fm = parseFrontmatter(converted);
  assert.equal(fm.name, 'discover');
  assert.equal(fm.description, 'Run a full product discovery cycle');
  assert.equal(fm['disable-model-invocation'], 'true');
  assert.equal(fm['argument-hint'], undefined);
  assert.ok(converted.includes('# /discover -- Full Discovery Cycle'));
  assert.ok(converted.includes('Step 1: Gather context.'));
});

test('11. discoverClaudeMarketplace skips moved stubs, dedupes overlapping commands, and guards traversal', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-mp-'));
  try {
    fs.mkdirSync(path.join(tmpRepo, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({
        name: 'demo-mp',
        version: '2.3.0',
        description: 'Demo marketplace',
        owner: { name: 'Demo Author', email: 'demo@example.com', url: 'https://example.com' },
        plugins: [
          { name: 'alpha', source: './alpha', description: 'Alpha skills', category: 'product' },
          { name: 'beta', source: './beta', description: 'Beta skills', category: 'product' },
          {
            name: 'moved-pkg',
            source: './moved-pkg',
            description: 'Moved to other/repo; the skills and commands here only say where each one went.'
          },
          { name: 'evil', source: '../outside', description: 'Traversal attempt' }
        ]
      }),
      'utf8'
    );

    // alpha: 1 skill + 1 unique command + 1 overlapping command
    fs.mkdirSync(path.join(tmpRepo, 'alpha', 'skills', 'idea-gen'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, 'alpha', 'skills', 'idea-gen', 'SKILL.md'),
      '---\nname: idea-gen\ndescription: Generate ideas\n---\n# Idea Gen\n',
      'utf8'
    );
    fs.mkdirSync(path.join(tmpRepo, 'alpha', 'commands'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, 'alpha', 'commands', 'discover.md'),
      '---\ndescription: Discovery workflow\nargument-hint: "<idea>"\n---\n# /discover\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpRepo, 'alpha', 'commands', 'idea-gen.md'),
      '---\ndescription: Overlapping command\n---\n# /idea-gen\n',
      'utf8'
    );

    // beta: 1 skill
    fs.mkdirSync(path.join(tmpRepo, 'beta', 'skills', 'prd-helper'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, 'beta', 'skills', 'prd-helper', 'SKILL.md'),
      '---\nname: prd-helper\ndescription: Draft PRD\n---\n# PRD\n',
      'utf8'
    );

    // moved stub: contains conflicting code-review skill that must be ignored
    fs.mkdirSync(path.join(tmpRepo, 'moved-pkg', 'skills', 'code-review'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, 'moved-pkg', 'skills', 'code-review', 'SKILL.md'),
      '---\nname: code-review\ndescription: Moved elsewhere\n---\n# Moved\n',
      'utf8'
    );

    const discovered = discoverClaudeMarketplace(tmpRepo);
    assert.ok(discovered);
    assert.equal(discovered.name, 'demo-mp');
    assert.equal(discovered.version, '2.3.0');
    assert.equal(discovered.skippedPlugins.length, 1);
    assert.equal(discovered.skippedPlugins[0].name, 'moved-pkg');
    assert.equal(discovered.subPlugins.length, 2);

    const names = discovered.flatItems.map((x) => x.dirName).sort();
    assert.deepEqual(names, ['discover', 'idea-gen', 'prd-helper']);
    assert.equal(discovered.flatItems.find((x) => x.dirName === 'idea-gen').kind, 'skill');
    assert.equal(discovered.flatItems.find((x) => x.dirName === 'discover').kind, 'command');
  } finally {
    await recycleIfWindows(tmpRepo);
  }
});

test('12. assembleNativePluginFromClaudeMarketplace produces schema-valid plugin and grouped metadata', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-mp-asm-'));
  const srcRepo = path.join(tmpRoot, 'src');
  const outPkg = path.join(tmpRoot, 'out', 'pm-skills');
  try {
    fs.mkdirSync(path.join(srcRepo, '.claude-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(srcRepo, '.claude-plugin', 'marketplace.json'),
      JSON.stringify({
        name: 'pm-skills',
        version: '2.3.0',
        description: 'PM Skills Marketplace',
        owner: { name: 'Paweł Huryn', email: 'pawel@example.com', url: 'https://www.productcompass.pm' },
        plugins: [
          { name: 'pm-product-discovery', source: './pm-product-discovery', description: 'Discovery', category: 'pm' }
        ]
      }),
      'utf8'
    );
    fs.mkdirSync(path.join(srcRepo, 'pm-product-discovery', '.claude-plugin'), { recursive: true });
    fs.writeFileSync(
      path.join(srcRepo, 'pm-product-discovery', '.claude-plugin', 'plugin.json'),
      JSON.stringify({ name: 'pm-product-discovery', version: '2.3.0', description: 'Discovery' }),
      'utf8'
    );
    fs.mkdirSync(path.join(srcRepo, 'pm-product-discovery', 'skills', 'brainstorm-ideas'), { recursive: true });
    fs.writeFileSync(
      path.join(srcRepo, 'pm-product-discovery', 'skills', 'brainstorm-ideas', 'SKILL.md'),
      '---\nname: brainstorm-ideas\ndescription: Brainstorm ideas\n---\n# Brainstorm\n',
      'utf8'
    );
    fs.mkdirSync(path.join(srcRepo, 'pm-product-discovery', 'commands'), { recursive: true });
    fs.writeFileSync(
      path.join(srcRepo, 'pm-product-discovery', 'commands', 'discover.md'),
      '---\ndescription: Full discovery cycle\n---\n# /discover\n',
      'utf8'
    );

    const res = assembleNativePluginFromClaudeMarketplace(srcRepo, outPkg, {
      pluginName: 'pm-skills',
      repoUrl: 'https://github.com/phuryn/pm-skills'
    });

    assert.equal(res.pluginName, 'pm-skills');
    assert.equal(res.version, '2.3.0');
    assert.equal(res.skillCount, 1);
    assert.equal(res.commandCount, 1);
    assert.equal(res.subPluginCount, 1);
    assert.equal(res.marketplacePlugins.length, 1);
    assert.equal(res.marketplacePlugins[0].name, 'pm-product-discovery');
    assert.deepEqual(res.marketplacePlugins[0].skills, ['brainstorm-ideas']);
    assert.deepEqual(res.marketplacePlugins[0].commands, ['discover']);

    const manifest = JSON.parse(fs.readFileSync(path.join(outPkg, 'plugin.json'), 'utf8'));
    assert.equal(manifest.displayName, 'PM Skills');
    assert.equal(manifest.marketplacePlugins, undefined);
    assert.equal(manifest.author.name, 'Paweł Huryn');
    assert.equal(manifest.author.url, 'https://www.productcompass.pm');
    assert.equal(manifest.author.email, undefined);
    assert.equal(manifest.suggestedPrompts.length, 3);

    const cmdSkill = fs.readFileSync(path.join(outPkg, 'skills', 'discover', 'SKILL.md'), 'utf8');
    const cmdFm = parseFrontmatter(cmdSkill);
    assert.equal(cmdFm.name, 'discover');
    assert.equal(cmdFm['disable-model-invocation'], 'true');
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('13. scanInventory preserves marketplacePlugins and annotates skills with subPlugin and entryKind', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-mp-scan-'));
  const dataDir = path.join(tmpRoot, 'data');
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const pluginDir = path.join(pluginsDir, 'pm-skills');
  try {
    fs.mkdirSync(path.join(pluginDir, 'skills', 'brainstorm-ideas'), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, 'skills', 'discover'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({
        name: 'pm-skills',
        displayName: 'PM Skills',
        version: '2.3.0',
        repository: 'https://github.com/phuryn/pm-skills'
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginDir, 'skills', 'brainstorm-ideas', 'SKILL.md'),
      '---\nname: brainstorm-ideas\ndescription: Brainstorm\n---\n# Brainstorm\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginDir, 'skills', 'discover', 'SKILL.md'),
      '---\nname: discover\ndescription: Discovery\ndisable-model-invocation: true\n---\n# /discover\n',
      'utf8'
    );

    upsertRegistryItem(dataDir, 'plugin:pm-skills', {
      kind: 'plugin',
      id: 'pm-skills',
      repoUrl: 'https://github.com/phuryn/pm-skills',
      adapter: 'claude-marketplace',
      updateMode: 'auto-update',
      installedVersion: '2.3.0',
      marketplacePlugins: [
        {
          name: 'pm-product-discovery',
          description: 'Discovery',
          version: '2.3.0',
          category: 'pm',
          skillCount: 1,
          commandCount: 1,
          skills: ['brainstorm-ideas'],
          commands: ['discover']
        }
      ]
    });

    const inv = scanInventory(dataDir, { pluginsDir, globalSkillsDir: path.join(tmpRoot, 'g'), agentsSkillsDir: path.join(tmpRoot, 'a') });
    const pm = inv.items.find((x) => x.key === 'plugin:pm-skills');
    assert.ok(pm);
    assert.equal(pm.adapter, 'claude-marketplace');
    assert.equal(pm.marketplacePlugins.length, 1);
    assert.equal(pm.skills.find((s) => s.name === 'brainstorm-ideas').subPlugin, 'pm-product-discovery');
    assert.equal(pm.skills.find((s) => s.name === 'brainstorm-ideas').entryKind, 'skill');
    assert.equal(pm.skills.find((s) => s.name === 'discover').subPlugin, 'pm-product-discovery');
    assert.equal(pm.skills.find((s) => s.name === 'discover').entryKind, 'command');
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('14. parseModelScopeUrl and parseModelScopeInputList normalize URLs and reject unsafe inputs', () => {
  assert.equal(isModelScopeUrl('https://www.modelscope.cn/skills/example-owner/demo-skill'), true);
  assert.equal(isModelScopeUrl('https://www.modelscope.cn/profile/example-owner?tab=skill'), false);

  const p1 = parseModelScopeUrl('https://www.modelscope.cn/skills/example-owner/demo-skill/files');
  assert.equal(p1.owner, 'example-owner');
  assert.equal(p1.slug, 'demo-skill');
  assert.equal(p1.repoUrl, 'https://www.modelscope.cn/skills/example-owner/demo-skill');
  assert.equal(p1.gitUrl, 'https://www.modelscope.cn/skills/example-owner/demo-skill.git');

  const p2 = parseModelScopeUrl('https://modelscope.cn/skills/example-owner/demo-skill.git');
  assert.equal(p2.repoUrl, 'https://www.modelscope.cn/skills/example-owner/demo-skill');

  const list = parseModelScopeInputList(
    '@example-owner/alpha-skill, https://www.modelscope.cn/skills/example-owner/beta-skill\nexample-owner/alpha-skill'
  );
  assert.equal(list.length, 2);
  assert.equal(list[0].slug, 'alpha-skill');
  assert.equal(list[1].slug, 'beta-skill');

  assert.throws(() => parseModelScopeUrl('https://www.modelscope.cn/profile/example-owner'));
  assert.throws(() => parseModelScopeUrl('https://www.modelscope.cn/skills/example-owner/../secret'));
  assert.throws(() => parseModelScopeUrl('https://www.modelscope.cn/skills/example-owner/demo;calc'));
});

test('15. copyCleanSkillDir strips .git, AppleDouble ._*, and __pycache__ junk while preserving valid files', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-clean-'));
  const src = path.join(tmpRoot, 'src');
  const dst = path.join(tmpRoot, 'dst');
  try {
    fs.mkdirSync(path.join(src, '.git', 'objects'), { recursive: true });
    fs.mkdirSync(path.join(src, 'scripts', '.___pycache__'), { recursive: true });
    fs.mkdirSync(path.join(src, 'references'), { recursive: true });
    fs.writeFileSync(path.join(src, 'SKILL.md'), '---\nname: clean-demo\ndescription: demo\n---\n', 'utf8');
    fs.writeFileSync(path.join(src, '._SKILL.md'), 'junk', 'utf8');
    fs.writeFileSync(path.join(src, '.DS_Store'), 'junk', 'utf8');
    fs.writeFileSync(path.join(src, '.git', 'HEAD'), 'ref: refs/heads/master', 'utf8');
    fs.writeFileSync(path.join(src, 'scripts', 'validate.py'), 'print("ok")', 'utf8');
    fs.writeFileSync(path.join(src, 'scripts', '._validate.py'), 'junk', 'utf8');
    fs.writeFileSync(path.join(src, 'references', 'guide.md'), '# Guide', 'utf8');

    const stats = copyCleanSkillDir(src, dst);
    assert.equal(stats.copiedCount, 3);
    assert.ok(stats.skippedJunkCount >= 4);
    assert.equal(fs.existsSync(path.join(dst, 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(dst, 'scripts', 'validate.py')), true);
    assert.equal(fs.existsSync(path.join(dst, 'references', 'guide.md')), true);
    assert.equal(fs.existsSync(path.join(dst, '.git')), false);
    assert.equal(fs.existsSync(path.join(dst, '._SKILL.md')), false);
    assert.equal(fs.existsSync(path.join(dst, '.DS_Store')), false);
    assert.equal(fs.existsSync(path.join(dst, 'scripts', '._validate.py')), false);
    assert.equal(fs.existsSync(path.join(dst, 'scripts', '.___pycache__')), false);
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('16. scanInventory recognizes modelscope single skill and multi-source plugin metadata', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-ms-scan-'));
  const dataDir = path.join(tmpRoot, 'data');
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const globalSkillsDir = path.join(tmpRoot, 'skills');
  const agentsSkillsDir = path.join(tmpRoot, 'agents-skills');
  const pluginDir = path.join(pluginsDir, 'mixed-coaches');
  const msSkillDir = path.join(globalSkillsDir, 'ms-auditor');

  try {
    fs.mkdirSync(path.join(pluginDir, 'skills', 'coach-a'), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, 'skills', 'coach-b'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({
        name: 'mixed-coaches',
        displayName: 'Mixed Coaches',
        version: '1.0.0',
        homepage: 'https://www.modelscope.cn/profile/example-owner?tab=skill'
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginDir, 'skills', 'coach-a', 'SKILL.md'),
      '---\nname: coach-a\ndescription: ModelScope coach\nversion: 1.5\n---\n# A\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginDir, 'skills', 'coach-b', 'SKILL.md'),
      '---\nname: coach-b\ndescription: GitHub coach\nversion: 1.6.0\n---\n# B\n',
      'utf8'
    );

    fs.mkdirSync(msSkillDir, { recursive: true });
    fs.writeFileSync(
      path.join(msSkillDir, 'SKILL.md'),
      '---\nname: ms-auditor\ndescription: Auditor\nversion: 1.0.0\n---\n# Auditor\n',
      'utf8'
    );

    const skillSources = {
      'coach-a': {
        sourceType: 'modelscope',
        repoUrl: 'https://www.modelscope.cn/skills/example-owner/coach-a',
        branch: 'master',
        installedVersion: '1.5',
        installedSha: 'aaaa111',
        latestVersion: '1.5',
        latestSha: 'aaaa111',
        status: 'up-to-date'
      },
      'coach-b': {
        sourceType: 'github',
        repoUrl: 'https://github.com/example-owner/coach-b',
        branch: 'main',
        installedVersion: '1.6.0',
        installedSha: 'bbbb222',
        latestVersion: '1.7.0',
        latestSha: 'cccc333',
        status: 'update-available'
      }
    };
    const composite = computeMultiSourceSha(skillSources);
    assert.equal(composite.length, 7);

    upsertRegistryItem(dataDir, 'plugin:mixed-coaches', {
      kind: 'plugin',
      id: 'mixed-coaches',
      sourceType: 'multi-source',
      adapter: 'multi-source-pack',
      updateMode: 'auto-update',
      skillSources,
      installedSha: composite,
      latestSha: composite,
      status: 'update-available'
    });
    upsertRegistryItem(dataDir, 'skill:ms-auditor', {
      kind: 'skill',
      id: 'ms-auditor',
      sourceType: 'modelscope',
      repoUrl: 'https://www.modelscope.cn/skills/example-owner/ms-auditor',
      branch: 'master',
      adapter: 'modelscope-skill',
      updateMode: 'auto-update',
      installedSha: 'dddd444',
      latestSha: 'dddd444',
      status: 'up-to-date'
    });

    const inv = scanInventory(dataDir, { pluginsDir, globalSkillsDir, agentsSkillsDir });
    const plug = inv.items.find((x) => x.key === 'plugin:mixed-coaches');
    const skill = inv.items.find((x) => x.key === 'skill:ms-auditor');

    assert.ok(plug);
    assert.equal(plug.sourceType, 'multi-source');
    assert.equal(plug.repoUrl, null);
    assert.equal(plug.updateMode, 'auto-update');
    assert.equal(plug.skills.find((s) => s.dirName === 'coach-a').skillSource.sourceType, 'modelscope');
    assert.equal(plug.skills.find((s) => s.dirName === 'coach-b').updateStatus, 'update-available');

    assert.ok(skill);
    assert.equal(skill.sourceType, 'modelscope');
    assert.equal(skill.installedVersion, '1.0.0');
    assert.equal(inv.summary.trackableCount >= 2, true);
    assert.equal(inv.summary.updatesAvailable >= 1, true);
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('17. updateMultiSourcePlugin updates only targeted skill while preserving sibling skills and manifest', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-msrc-upd-'));
  const dataDir = path.join(tmpRoot, 'data');
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const pluginDir = path.join(pluginsDir, 'dual-pack');
  const upstreamMs = path.join(tmpRoot, 'upstream-ms');
  const gitExe = resolveGitExe();

  try {
    // Create local upstream git repo with updated SKILL.md and an AppleDouble junk file
    fs.mkdirSync(upstreamMs, { recursive: true });
    fs.writeFileSync(
      path.join(upstreamMs, 'SKILL.md'),
      '---\nname: coach-a\ndescription: Updated ModelScope coach\nversion: 1.6\n---\n# Updated\n',
      'utf8'
    );
    fs.writeFileSync(path.join(upstreamMs, '._SKILL.md'), 'apple-double-junk', 'utf8');
    await execFileAsync(gitExe, ['-C', upstreamMs, 'init', '-b', 'master']);
    await execFileAsync(gitExe, ['-C', upstreamMs, 'add', '.']);
    await execFileAsync(gitExe, [
      '-C',
      upstreamMs,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'bump v1.6'
    ]);
    const { stdout: msShaOut } = await execFileAsync(gitExe, ['-C', upstreamMs, 'rev-parse', '--short', 'HEAD']);
    const latestMsSha = msShaOut.trim();

    // Prepare live dual-pack plugin with coach-a (to update) and coach-b (untouched sibling)
    fs.mkdirSync(path.join(pluginDir, 'skills', 'coach-a'), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, 'skills', 'coach-b'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'plugin.json'),
      JSON.stringify({ name: 'dual-pack', displayName: 'Dual Pack', version: '1.0.0' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginDir, 'skills', 'coach-a', 'SKILL.md'),
      '---\nname: coach-a\ndescription: Old\nversion: 1.5\n---\n# Old\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(pluginDir, 'skills', 'coach-b', 'SKILL.md'),
      '---\nname: coach-b\ndescription: Sibling stays intact\nversion: 2.0\n---\n# Sibling\n',
      'utf8'
    );

    const skillSources = {
      'coach-a': {
        sourceType: 'modelscope',
        repoUrl: 'https://www.modelscope.cn/skills/example-owner/coach-a',
        branch: 'master',
        installedVersion: '1.5',
        installedSha: '0000000',
        latestVersion: '1.6',
        latestSha: latestMsSha,
        status: 'update-available'
      },
      'coach-b': {
        sourceType: 'github',
        repoUrl: 'https://github.com/example-owner/coach-b',
        branch: 'main',
        installedVersion: '2.0',
        installedSha: '1111111',
        latestVersion: '2.0',
        latestSha: '1111111',
        status: 'up-to-date'
      }
    };
    upsertRegistryItem(dataDir, 'plugin:dual-pack', {
      kind: 'plugin',
      id: 'dual-pack',
      sourceType: 'multi-source',
      adapter: 'multi-source-pack',
      updateMode: 'auto-update',
      skillSources,
      status: 'update-available'
    });

    const invBefore = scanInventory(dataDir, {
      pluginsDir,
      globalSkillsDir: path.join(tmpRoot, 'g'),
      agentsSkillsDir: path.join(tmpRoot, 'a')
    });
    const item = invBefore.items.find((x) => x.key === 'plugin:dual-pack');
    const res = await updateMultiSourcePlugin(dataDir, item, () => {}, {
      pluginsDir,
      skipValidate: true,
      targetSkillDir: 'coach-a',
      resolveGitUrl: () => upstreamMs
    });

    assert.equal(res.updated, true);
    assert.deepEqual(res.updatedSkills, ['coach-a']);
    assert.equal(fs.existsSync(path.join(pluginDir, 'skills', 'coach-a', '._SKILL.md')), false);
    assert.ok(fs.readFileSync(path.join(pluginDir, 'skills', 'coach-a', 'SKILL.md'), 'utf8').includes('version: 1.6'));
    assert.ok(
      fs.readFileSync(path.join(pluginDir, 'skills', 'coach-b', 'SKILL.md'), 'utf8').includes('Sibling stays intact')
    );

    const regAfter = loadRegistry(dataDir).items['plugin:dual-pack'];
    assert.equal(regAfter.status, 'up-to-date');
    assert.equal(regAfter.skillSources['coach-a'].installedVersion, '1.6');
    assert.equal(regAfter.skillSources['coach-a'].installedSha, latestMsSha);
    assert.equal(regAfter.skillSources['coach-b'].installedSha, '1111111');
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('18. standalone HTTP server exposes ModelScope tab and validates new endpoints', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-srv-ms-'));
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
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${buf}`));
      });
    });

    const html = await (await fetch(`${baseUrl}/global`)).text();
    assert.ok(html.includes('data-source-tab="modelscope"'));
    assert.ok(html.includes('支持 GitHub / 魔搭 ModelScope'));

    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.version, '1.4.0');

    const badInspect = await fetch(`${baseUrl}/api/modelscope/inspect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ inputs: 'https://www.modelscope.cn/profile/example-owner' })
    });
    assert.equal(badInspect.status, 500);
    const badJson = await badInspect.json();
    assert.ok(badJson.error);
  } finally {
    child.kill();
    await recycleIfWindows(tmpDataDir);
  }
});

test('19. scanner respects configJson.enabled precedence and computes summary.budget', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-budget-'));
  const dataDir = path.join(tmpRoot, 'data');
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const globalSkillsDir = path.join(tmpRoot, 'global-skills');
  const agentsSkillsDir = path.join(tmpRoot, 'agents-skills');

  const writeSkill = (dir, name, disableModel = false) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: test skill ${name}\n${disableModel ? 'disable-model-invocation: true\n' : ''}---\n# ${name}\n`,
      'utf8'
    );
  };

  try {
    // Plugin A: manifest disabled=true, overridden by configJson enabled=true (2 context + 1 command)
    fs.mkdirSync(path.join(pluginsDir, 'pack-a'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'pack-a', 'plugin.json'),
      JSON.stringify({ name: 'pack-a', disabled: true }),
      'utf8'
    );
    writeSkill(path.join(pluginsDir, 'pack-a', 'skills', 'a1'), 'a1', false);
    writeSkill(path.join(pluginsDir, 'pack-a', 'skills', 'a2'), 'a2', false);
    writeSkill(path.join(pluginsDir, 'pack-a', 'skills', 'a-cmd'), 'a-cmd', true);

    // Plugin B: manifest disabled=true, no config override => stays disabled (65 context skills should not count)
    fs.mkdirSync(path.join(pluginsDir, 'pack-b'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'pack-b', 'plugin.json'),
      JSON.stringify({ name: 'pack-b', disabled: true }),
      'utf8'
    );
    for (let i = 0; i < 65; i += 1) {
      writeSkill(path.join(pluginsDir, 'pack-b', 'skills', `b${i}`), `b${i}`, false);
    }

    // Plugin C: enabled=false in configJson => disabled
    fs.mkdirSync(path.join(pluginsDir, 'pack-c'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'pack-c', 'plugin.json'),
      JSON.stringify({ name: 'pack-c' }),
      'utf8'
    );
    writeSkill(path.join(pluginsDir, 'pack-c', 'skills', 'c1'), 'c1', false);

    // Standalone skills: 1 context skill + 1 command-only skill
    writeSkill(path.join(globalSkillsDir, 'solo-ctx'), 'solo-ctx', false);
    writeSkill(path.join(agentsSkillsDir, 'solo-cmd'), 'solo-cmd', true);

    const invOk = scanInventory(dataDir, {
      pluginsDir,
      globalSkillsDir,
      agentsSkillsDir,
      configJson: {
        plugins: {
          'pack-a': { enabled: true },
          'pack-c': { enabled: false }
        }
      }
    });

    const pA = invOk.items.find((x) => x.id === 'pack-a');
    const pB = invOk.items.find((x) => x.id === 'pack-b');
    const pC = invOk.items.find((x) => x.id === 'pack-c');
    assert.equal(pA.disabled, false);
    assert.equal(pB.disabled, true);
    assert.equal(pC.disabled, true);

    assert.equal(invOk.summary.budget.enabledPluginCount, 1);
    assert.equal(invOk.summary.budget.totalPluginCount, 3);
    assert.equal(invOk.summary.budget.pluginContextSkills, 2);
    assert.equal(invOk.summary.budget.standaloneContextSkills, 1);
    assert.equal(invOk.summary.budget.activeContextSkills, 3);
    assert.equal(invOk.summary.budget.activeCommandSkills, 2);
    assert.equal(invOk.summary.budget.budgetLevel, 'ok');

    // Now enable pack-b (2 + 65 + 1 = 68 => warn)
    const invWarn = scanInventory(dataDir, {
      pluginsDir,
      globalSkillsDir,
      agentsSkillsDir,
      configJson: {
        plugins: {
          'pack-a': { enabled: true },
          'pack-b': { enabled: true },
          'pack-c': { enabled: false }
        }
      }
    });
    assert.equal(invWarn.summary.budget.activeContextSkills, 68);
    assert.equal(invWarn.summary.budget.budgetLevel, 'warn');

    // Add 40 more skills to pack-a (108 => over)
    for (let i = 0; i < 40; i += 1) {
      writeSkill(path.join(pluginsDir, 'pack-a', 'skills', `extra${i}`), `extra${i}`, false);
    }
    const invOver = scanInventory(dataDir, {
      pluginsDir,
      globalSkillsDir,
      agentsSkillsDir,
      configJson: {
        plugins: {
          'pack-a': { enabled: true },
          'pack-b': { enabled: true },
          'pack-c': { enabled: false }
        }
      }
    });
    assert.equal(invOver.summary.budget.activeContextSkills, 108);
    assert.equal(invOver.summary.budget.budgetLevel, 'over');
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('20. lifecycle togglePluginState validates targets, protects self, and serializes CLI calls', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-life-'));
  const dataDir = path.join(tmpRoot, 'data');
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const globalSkillsDir = path.join(tmpRoot, 'global-skills');
  const agentsSkillsDir = path.join(tmpRoot, 'agents-skills');

  try {
    fs.mkdirSync(path.join(pluginsDir, SELF_PLUGIN_ID, 'sidecars', 'hub_server'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, SELF_PLUGIN_ID, 'plugin.json'),
      JSON.stringify({ name: SELF_PLUGIN_ID }),
      'utf8'
    );
    fs.mkdirSync(path.join(pluginsDir, 'alpha-pack'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'alpha-pack', 'plugin.json'),
      JSON.stringify({ name: 'alpha-pack' }),
      'utf8'
    );
    fs.mkdirSync(path.join(pluginsDir, 'beta-pack'), { recursive: true });
    fs.writeFileSync(
      path.join(pluginsDir, 'beta-pack', 'plugin.json'),
      JSON.stringify({ name: 'beta-pack' }),
      'utf8'
    );
    fs.mkdirSync(path.join(globalSkillsDir, 'solo-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(globalSkillsDir, 'solo-skill', 'SKILL.md'),
      '---\nname: solo-skill\ndescription: solo\n---\n',
      'utf8'
    );

    const scanOpts = { pluginsDir, globalSkillsDir, agentsSkillsDir, configJson: { plugins: {} } };
    const calls = [];
    const activeEvents = [];
    let inflight = 0;
    const mockRunAgy = async (args) => {
      inflight += 1;
      activeEvents.push(inflight);
      calls.push(args);
      await new Promise((r) => setTimeout(r, 25));
      inflight -= 1;
      return { stdout: 'ok', stderr: '' };
    };

    await assert.rejects(
      () => togglePluginState(dataDir, SELF_PLUGIN_ID, false, { runAgy: mockRunAgy, scanOpts }),
      /受保护|不允许/
    );
    await assert.rejects(
      () => togglePluginState(dataDir, 'non-existent', false, { runAgy: mockRunAgy, scanOpts }),
      /未找到/
    );
    await assert.rejects(
      () => togglePluginState(dataDir, 'solo-skill', false, { runAgy: mockRunAgy, scanOpts }),
      /未找到/
    );
    assert.equal(calls.length, 0);

    const [r1, r2] = await Promise.all([
      togglePluginState(dataDir, 'alpha-pack', false, { runAgy: mockRunAgy, scanOpts }),
      togglePluginState(dataDir, 'beta-pack', true, { runAgy: mockRunAgy, scanOpts })
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.deepEqual(calls, [
      ['plugin', 'disable', 'alpha-pack'],
      ['plugin', 'enable', 'beta-pack']
    ]);
    assert.ok(activeEvents.every((n) => n === 1), 'CLI mutations must run serially');
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('21. presets scope strictly to external-plugin, persist across upsertRegistryItem, and diff-apply', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-presets-'));
  const dataDir = path.join(tmpRoot, 'data');
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const globalSkillsDir = path.join(tmpRoot, 'global-skills');
  const agentsSkillsDir = path.join(tmpRoot, 'agents-skills');

  const writePlugin = (dir, skillCount, extra = {}) => {
    fs.mkdirSync(path.join(pluginsDir, dir), { recursive: true });
    if (extra.hasSidecars) {
      fs.mkdirSync(path.join(pluginsDir, dir, 'sidecars'), { recursive: true });
    }
    fs.writeFileSync(
      path.join(pluginsDir, dir, 'plugin.json'),
      JSON.stringify({ name: dir }),
      'utf8'
    );
    for (let i = 0; i < skillCount; i += 1) {
      const sd = path.join(pluginsDir, dir, 'skills', `s${i}`);
      fs.mkdirSync(sd, { recursive: true });
      fs.writeFileSync(path.join(sd, 'SKILL.md'), `---\nname: ${dir}-s${i}\ndescription: d\n---\n`, 'utf8');
    }
  };

  try {
    writePlugin('pm-skills', 25);
    writePlugin('marketing-skills', 22);
    writePlugin('light-ext', 3);
    writePlugin('gdocs', 1); // official via configJson
    writePlugin('chuanban-diag', 0, { hasSidecars: true }); // hidden chuanban ecosystem plugin
    writePlugin('other-sidecar-tool', 0, { hasSidecars: true }); // community-installer
    writePlugin(SELF_PLUGIN_ID, 0, { hasSidecars: true }); // self

    const configState = {
      plugins: {
        gdocs: { enabled: true, installedFrom: { marketplace: 'antigravity-plugins-official' } },
        'pm-skills': { enabled: true },
        'marketing-skills': { enabled: true },
        'light-ext': { enabled: true }
      }
    };
    const scanOpts = { pluginsDir, globalSkillsDir, agentsSkillsDir, configJson: configState };

    const inv = scanInventory(dataDir, scanOpts);
    const presets = listPresets(dataDir, inv);
    const daily = presets.find((p) => p.id === 'builtin:daily-light');
    assert.ok(daily);
    assert.deepEqual(daily.states, {
      'light-ext': true,
      'marketing-skills': false,
      'pm-skills': false
    });
    assert.equal('gdocs' in daily.states, false);
    assert.equal('chuanban-diag' in daily.states, false);
    assert.equal('other-sidecar-tool' in daily.states, false);
    assert.equal(SELF_PLUGIN_ID in daily.states, false);
    assert.equal(daily.estimatedContextSkills, 4); // light-ext(3) + gdocs(1)

    const saved = saveCustomPreset(
      dataDir,
      { name: '我的规划模式', description: '仅开 PM 与轻量包' },
      { scanOpts }
    );
    assert.equal(saved.ok, true);
    assert.ok(saved.preset.id.startsWith('custom:'));

    // Verify upsertRegistryItem does NOT wipe custom presets
    upsertRegistryItem(dataDir, 'plugin:light-ext', { status: 'up-to-date' });
    const regAfter = loadRegistry(dataDir);
    assert.equal(regAfter.presets.length, 1);
    assert.equal(regAfter.presets[0].name, '我的规划模式');

    // Verify applyPreset only calls runAgy for changed external plugins
    const cliCalls = [];
    const mockRunAgy = async (args) => {
      cliCalls.push(args);
      const [, action, id] = args;
      configState.plugins[id] = { ...(configState.plugins[id] || {}), enabled: action === 'enable' };
      return { stdout: 'ok', stderr: '' };
    };

    const applied = await applyPreset(dataDir, 'builtin:daily-light', { runAgy: mockRunAgy, scanOpts });
    assert.equal(applied.ok, true);
    assert.equal(applied.changed.length, 2); // pm-skills & marketing-skills disabled; light-ext unchanged
    assert.deepEqual(cliCalls.sort((a, b) => a[2].localeCompare(b[2])), [
      ['plugin', 'disable', 'marketing-skills'],
      ['plugin', 'disable', 'pm-skills']
    ]);

    assert.throws(() => deleteCustomPreset(dataDir, 'builtin:daily-light'), /内置/);
    const del = deleteCustomPreset(dataDir, saved.preset.id, { scanOpts });
    assert.equal(del.ok, true);
    assert.equal(loadRegistry(dataDir).presets.length, 0);
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('22. standalone HTTP server exposes budget UI, presets endpoints, and self-disable guard', async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-srv-v14-'));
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
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early (${code}): ${buf}`));
      });
    });

    const html = await (await fetch(`${baseUrl}/global`)).text();
    assert.ok(html.includes('id="budget-panel"'));
    assert.ok(html.includes('id="presets-list"'));
    assert.ok(html.includes('id="preset-modal"'));

    const invRes = await fetch(`${baseUrl}/api/inventory`);
    assert.equal(invRes.status, 200);
    const inv = await invRes.json();
    assert.ok(inv.summary?.budget);
    assert.ok(Array.isArray(inv.presets));

    const selfToggle = await fetch(`${baseUrl}/api/plugin/toggle`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'extension-hub', enabled: false })
    });
    assert.ok(selfToggle.status >= 400);
    const selfToggleJson = await selfToggle.json();
    assert.ok(selfToggleJson.error);

    const saveRes = await fetch(`${baseUrl}/api/presets/save`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'HTTP测试预设', description: 'temp' })
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.equal(saved.ok, true);
    assert.ok(saved.preset?.id?.startsWith('custom:'));

    const delRes = await fetch(`${baseUrl}/api/presets/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: saved.preset.id })
    });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.ok, true);
  } finally {
    child.kill();
    await recycleIfWindows(tmpDataDir);
  }
});

test('23. parseFrontmatter extracts nested metadata.version and preserves top-level precedence', () => {
  const nestedQuoted = parseFrontmatter(
    '---\nname: ego-browser\ndescription: >-\n  Multi line\n  desc\nmetadata:\n  version: "2.2.1"\n  date: "2026-10-16"\n---\n# Body'
  );
  assert.equal(nestedQuoted.name, 'ego-browser');
  assert.equal(nestedQuoted.description, 'Multi line desc');
  assert.equal(nestedQuoted.version, '2.2.1');
  assert.equal(nestedQuoted.metadata.version, '2.2.1');
  assert.equal(nestedQuoted.metadata.date, '2026-10-16');

  const nestedUnquoted = parseFrontmatter('---\nname: demo\nmetadata:\n  version: 3.0.0\n---\n');
  assert.equal(nestedUnquoted.version, '3.0.0');

  const topWins = parseFrontmatter(
    '---\nname: demo\nversion: 1.5.0\nmetadata:\n  version: "9.9.9"\n---\n'
  );
  assert.equal(topWins.version, '1.5.0');
});

test('24. scanInventory detects client-managed skills (ego lite) and excludes them from trackableCount', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-client-'));
  const tmpDataDir = path.join(tmpRoot, 'data');
  const tmpPluginsDir = path.join(tmpRoot, 'plugins');
  const tmpGlobalSkills = path.join(tmpRoot, 'global-skills');
  const tmpAgentsSkills = path.join(tmpRoot, 'agents-skills');
  const egoStorageDir = path.join(tmpRoot, '.local', 'share', 'ego', 'ego-skills');

  try {
    fs.mkdirSync(tmpPluginsDir, { recursive: true });
    fs.mkdirSync(path.join(tmpGlobalSkills, 'marked-skill'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpGlobalSkills, 'marked-skill', 'SKILL.md'),
      '---\nname: marked-skill\ndescription: Marker managed\nmetadata:\n  version: "2.2.1"\n---\n',
      'utf8'
    );
    fs.writeFileSync(path.join(tmpGlobalSkills, 'marked-skill', '.ego-managed-skill'), 'marked-skill\n', 'utf8');

    fs.mkdirSync(egoStorageDir, { recursive: true });
    fs.writeFileSync(
      path.join(egoStorageDir, 'SKILL.md'),
      '---\nname: ego-browser\ndescription: Path managed\nmetadata:\n  version: "2.2.1"\n---\n',
      'utf8'
    );
    fs.mkdirSync(tmpAgentsSkills, { recursive: true });
    fs.symlinkSync(egoStorageDir, path.join(tmpAgentsSkills, 'ego-browser'), 'junction');

    const inv = scanInventory(tmpDataDir, {
      pluginsDir: tmpPluginsDir,
      globalSkillsDir: tmpGlobalSkills,
      agentsSkillsDir: tmpAgentsSkills,
      configJson: { plugins: {} }
    });

    const marked = inv.items.find((i) => i.id === 'marked-skill');
    assert.ok(marked, 'Expected marked-skill');
    assert.equal(marked.installedVersion, '2.2.1');
    assert.equal(marked.updateMode, 'client-managed');
    assert.equal(marked.status, 'client-managed');
    assert.equal(marked.managedBy, 'ego lite');

    const ego = inv.items.find((i) => i.id === 'ego-browser');
    assert.ok(ego, 'Expected ego-browser');
    assert.equal(ego.installedVersion, '2.2.1');
    assert.equal(ego.updateMode, 'client-managed');
    assert.equal(ego.status, 'client-managed');
    assert.equal(ego.managedBy, 'ego lite');

    assert.equal(inv.summary.trackableCount, 0, 'Client-managed skills must not be counted in trackableCount');
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('25. scanInventory hides chuanban-* plugins and reconciles stale update-available when disk version catches up', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-chuanban-'));
  const tmpDataDir = path.join(tmpRoot, 'data');
  const tmpPluginsDir = path.join(tmpRoot, 'plugins');
  const tmpGlobalSkills = path.join(tmpRoot, 'global-skills');
  const tmpAgentsSkills = path.join(tmpRoot, 'agents-skills');

  const writePluginDir = (dir, manifest, extra = {}) => {
    const pDir = path.join(tmpPluginsDir, dir);
    fs.mkdirSync(pDir, { recursive: true });
    if (extra.hasSidecars) fs.mkdirSync(path.join(pDir, 'sidecars'), { recursive: true });
    if (extra.hasThemes) fs.mkdirSync(path.join(pDir, 'themes'), { recursive: true });
    fs.writeFileSync(path.join(pDir, 'plugin.json'), JSON.stringify({ name: dir, ...manifest }), 'utf8');
  };

  try {
    fs.mkdirSync(tmpGlobalSkills, { recursive: true });
    fs.mkdirSync(tmpAgentsSkills, { recursive: true });

    // chuanban-* plugins should be completely hidden even if registry still holds stale update-available records
    writePluginDir('chuanban-antigravity-themes', { version: '6.3.16', repository: 'https://github.com/Anarcadia/chuanban-antigravity-theme-patch' }, { hasThemes: true });
    writePluginDir('chuanban-diag', { version: '3.0.1', repository: 'https://github.com/shixiaogaoya/chuanban-antigravity-diag' }, { hasSidecars: true });
    writePluginDir('chuanban-token-analytics', { version: '6.3.16', repository: 'https://github.com/Anarcadia/chuanban-antigravity-theme-patch' }, { hasSidecars: true });

    // Non-chuanban sidecar plugin remains visible as community-installer
    writePluginDir('other-sidecar-tool', { version: '1.2.0', repository: 'https://github.com/example/other-tool' }, { hasSidecars: true });
    // Disk upgraded above cached latestVersion
    writePluginDir('disk-ahead', { version: '2.0.1', repository: 'https://github.com/example/disk-ahead' });
    // Disk upgraded to match cached latestVersion
    writePluginDir('disk-equal', { version: '1.5.0', repository: 'https://github.com/example/disk-equal' });
    // Disk did NOT change from reg.installedVersion while SHA differs -> stays update-available
    writePluginDir('sha-outdated', { version: '1.0.0', repository: 'https://github.com/example/sha-outdated' });

    upsertRegistryItem(tmpDataDir, 'plugin:chuanban-diag', {
      kind: 'plugin',
      id: 'chuanban-diag',
      repoUrl: 'https://github.com/shixiaogaoya/chuanban-antigravity-diag',
      installedVersion: '2.1.0',
      latestVersion: '3.0.1',
      status: 'update-available'
    });
    upsertRegistryItem(tmpDataDir, 'plugin:disk-ahead', {
      kind: 'plugin',
      id: 'disk-ahead',
      repoUrl: 'https://github.com/example/disk-ahead',
      installedVersion: '1.9.0',
      installedSha: 'aaaa111',
      latestVersion: '2.0.0',
      latestSha: 'bbbb222',
      status: 'update-available'
    });
    upsertRegistryItem(tmpDataDir, 'plugin:disk-equal', {
      kind: 'plugin',
      id: 'disk-equal',
      repoUrl: 'https://github.com/example/disk-equal',
      installedVersion: '1.4.0',
      installedSha: 'cccc333',
      latestVersion: '1.5.0',
      latestSha: 'dddd444',
      status: 'update-available'
    });
    upsertRegistryItem(tmpDataDir, 'plugin:sha-outdated', {
      kind: 'plugin',
      id: 'sha-outdated',
      repoUrl: 'https://github.com/example/sha-outdated',
      installedVersion: '1.0.0',
      installedSha: 'eeee555',
      latestVersion: '1.0.0',
      latestSha: 'ffff666',
      status: 'update-available'
    });

    const inv = scanInventory(tmpDataDir, {
      pluginsDir: tmpPluginsDir,
      globalSkillsDir: tmpGlobalSkills,
      agentsSkillsDir: tmpAgentsSkills,
      configJson: { plugins: {} }
    });

    assert.equal(inv.items.some((i) => i.id.startsWith('chuanban-')), false);
    const other = inv.items.find((i) => i.id === 'other-sidecar-tool');
    assert.ok(other);
    assert.equal(other.category, 'community-installer');

    assert.equal(inv.items.find((i) => i.id === 'disk-ahead')?.status, 'up-to-date');
    assert.equal(inv.items.find((i) => i.id === 'disk-equal')?.status, 'up-to-date');
    assert.equal(inv.items.find((i) => i.id === 'sha-outdated')?.status, 'update-available');

    assert.equal(inv.summary.communityAndOfficialCount, 1);
    assert.equal(inv.summary.totalCount, 4);
    assert.equal(inv.summary.trackableCount, 4);
    assert.equal(inv.summary.updatesAvailable, 1);
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});

test('30. scanPluginsOnDisk excludes chuanban ecosystem non-chuanban- dirs like amark and guiyulou', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(tmpdir(), 'ext-mgr-chuanban-'));
  try {
    const tmpPluginsDir = path.join(tmpRoot, 'plugins');
    for (const dirName of ['chuanban-diag', 'amark', 'guiyulou-antigravity-sidebar', 'demo-external']) {
      const pDir = path.join(tmpPluginsDir, dirName);
      fs.mkdirSync(pDir, { recursive: true });
      fs.writeFileSync(
        path.join(pDir, 'plugin.json'),
        JSON.stringify({ name: dirName, version: '1.0.0' }),
        'utf8'
      );
    }

    assert.equal(isChuanbanEcosystemPluginDir('amark'), true);
    assert.equal(isChuanbanEcosystemPluginDir('guiyulou-antigravity-sidebar'), true);
    assert.equal(isChuanbanEcosystemPluginDir('chuanban-diag'), true);
    assert.equal(isChuanbanEcosystemPluginDir('demo-external'), false);

    const scanned = scanPluginsOnDisk({ plugins: {} }, tmpPluginsDir);
    assert.deepEqual(
      scanned.map((p) => p.dir),
      ['demo-external']
    );
  } finally {
    await recycleIfWindows(tmpRoot);
  }
});
