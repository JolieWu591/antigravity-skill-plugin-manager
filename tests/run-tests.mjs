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

const { parseFrontmatter, scanInventory } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'scanner.mjs')));
const { parseGitHubUrl } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'github.mjs')));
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
  discoverClaudeMarketplace
} = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'installer.mjs')));
const { moveToRecycleBin } = await import(pathToUrl(path.join(SERVER_DIR, 'lib', 'recycle.mjs')));
const { getPluginStatus, installPlugin, RUNTIME_ENTRIES, uninstallPlugin } = await import(
  pathToUrl(path.join(REPO_ROOT, 'install.mjs'))
);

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
    assert.equal(res.version, '1.2.0');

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
