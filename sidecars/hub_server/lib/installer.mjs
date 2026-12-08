import fs from 'node:fs';
import path from 'node:path';
import { getRemoteHeadSha, parseGitHubUrl } from './github.mjs';
import {
  AGENTS_SKILLS_DIR,
  GLOBAL_SKILLS_DIR,
  PLUGINS_DIR,
  execFileAsync,
  resolveAgyExe,
  resolveGitExe
} from './paths.mjs';
import { moveToRecycleBin } from './recycle.mjs';
import { loadRegistry, saveRegistry, upsertRegistryItem } from './registry.mjs';
import { parseFrontmatter, scanInventory } from './scanner.mjs';

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'in-progress',
  'misc',
  'deprecated',
  '.out-of-scope',
  '.claude-plugin',
  '.github',
  '.changeset',
  'docs',
  'scripts'
]);

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function writeJsonNoBom(filePath, obj) {
  const text = `${JSON.stringify(obj, null, 2)}\n`;
  fs.writeFileSync(filePath, text, 'utf8');
}

function sanitizeSlug(name) {
  const slug = String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) {
    throw new Error(`Invalid plugin/skill identifier: ${name}`);
  }
  return slug;
}

function findSkillDirsRecursive(rootDir, baseDir = rootDir, depth = 0, out = []) {
  if (depth > 4 || !fs.existsSync(rootDir)) return out;
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const full = path.join(rootDir, entry.name);
    const skillMd = path.join(full, 'SKILL.md');
    if (fs.existsSync(skillMd)) {
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      const fm = parseFrontmatter(fs.readFileSync(skillMd, 'utf8'));
      out.push({
        name: fm.name || entry.name,
        dirName: entry.name,
        relPath: rel,
        description: fm.description || '',
        fullPath: full
      });
    } else {
      findSkillDirsRecursive(full, baseDir, depth + 1, out);
    }
  }
  return out;
}

function checkSkillCollision(skillName) {
  const inGlobal = fs.existsSync(path.join(GLOBAL_SKILLS_DIR, skillName));
  const inAgents = fs.existsSync(path.join(AGENTS_SKILLS_DIR, skillName));
  if (inGlobal || inAgents) {
    return {
      exists: true,
      locations: [
        inGlobal ? '~/.gemini/config/skills' : null,
        inAgents ? '~/.agents/skills' : null
      ].filter(Boolean)
    };
  }
  return { exists: false, locations: [] };
}

export async function inspectGitHubRepo(rawUrl, dataDir, onLog = () => {}) {
  const parsed = parseGitHubUrl(rawUrl);
  const gitExe = resolveGitExe();
  const stamp = Date.now();
  const stagingBase = path.join(dataDir, 'staging', `inspect-${stamp}`);
  const srcDir = path.join(stagingBase, 'src');
  fs.mkdirSync(stagingBase, { recursive: true });

  onLog(`正在克隆仓库 ${parsed.repoUrl} ...`);
  const cloneArgs = ['clone', '--depth', '1'];
  if (parsed.branch) {
    cloneArgs.push('--branch', parsed.branch);
  }
  cloneArgs.push(parsed.repoUrl, srcDir);
  await execFileAsync(gitExe, cloneArgs, { timeout: 60000 });

  const { stdout: shaOut } = await execFileAsync(gitExe, ['-C', srcDir, 'rev-parse', '--short', 'HEAD']);
  const { stdout: branchOut } = await execFileAsync(gitExe, ['-C', srcDir, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const shortSha = shaOut.trim();
  const branch = parsed.branch || branchOut.trim() || 'main';

  const rootPlugin =
    readJsonSafe(path.join(srcDir, '.antigravity-plugin', 'plugin.json')) ||
    readJsonSafe(path.join(srcDir, 'plugin.json'));
  const claudePlugin = readJsonSafe(path.join(srcDir, '.claude-plugin', 'plugin.json'));

  let detectedType = 'skill-pack';
  let suggestedName = sanitizeSlug(parsed.repo);
  let version = null;
  let description = '';
  let skills = [];

  if (parsed.subpath) {
    const subFull = path.join(srcDir, ...parsed.subpath.split('/'));
    if (fs.existsSync(path.join(subFull, 'SKILL.md'))) {
      const fm = parseFrontmatter(fs.readFileSync(path.join(subFull, 'SKILL.md'), 'utf8'));
      const leaf = path.basename(subFull);
      detectedType = 'single-skill';
      suggestedName = sanitizeSlug(fm.name || leaf);
      description = fm.description || '';
      skills = [
        {
          name: fm.name || leaf,
          dirName: leaf,
          relPath: parsed.subpath,
          description: fm.description || '',
          collision: checkSkillCollision(fm.name || leaf)
        }
      ];
    }
  }

  if (skills.length === 0 && rootPlugin) {
    detectedType = 'native-plugin';
    suggestedName = sanitizeSlug(rootPlugin.name || parsed.repo);
    version = rootPlugin.version ? String(rootPlugin.version) : null;
    description = rootPlugin.description || '';
    const found = findSkillDirsRecursive(path.join(srcDir, 'skills'), srcDir);
    skills = found.map((s) => ({ ...s, collision: checkSkillCollision(s.name) }));
  } else if (skills.length === 0 && claudePlugin) {
    detectedType = 'claude-plugin';
    suggestedName = sanitizeSlug(claudePlugin.name || parsed.repo);
    version = claudePlugin.version ? String(claudePlugin.version) : null;
    description = claudePlugin.description || '';
    if (Array.isArray(claudePlugin.skills) && claudePlugin.skills.length > 0) {
      for (const rel of claudePlugin.skills) {
        const cleanRel = String(rel).replace(/^\.\//, '').replace(/\/+$/, '');
        const full = path.join(srcDir, ...cleanRel.split('/'));
        const skillMd = path.join(full, 'SKILL.md');
        if (!fs.existsSync(skillMd)) continue;
        const fm = parseFrontmatter(fs.readFileSync(skillMd, 'utf8'));
        const leaf = path.basename(full);
        skills.push({
          name: fm.name || leaf,
          dirName: leaf,
          relPath: cleanRel,
          description: fm.description || '',
          collision: checkSkillCollision(fm.name || leaf)
        });
      }
    } else {
      const found = findSkillDirsRecursive(path.join(srcDir, 'skills'), srcDir);
      skills = found.map((s) => ({ ...s, collision: checkSkillCollision(s.name) }));
    }
  } else if (skills.length === 0 && fs.existsSync(path.join(srcDir, 'SKILL.md'))) {
    detectedType = 'single-skill';
    const fm = parseFrontmatter(fs.readFileSync(path.join(srcDir, 'SKILL.md'), 'utf8'));
    suggestedName = sanitizeSlug(fm.name || parsed.repo);
    description = fm.description || '';
    skills = [
      {
        name: fm.name || parsed.repo,
        dirName: sanitizeSlug(fm.name || parsed.repo),
        relPath: '.',
        description: fm.description || '',
        collision: checkSkillCollision(fm.name || parsed.repo)
      }
    ];
  } else if (skills.length === 0) {
    const searchRoot = fs.existsSync(path.join(srcDir, 'skills')) ? path.join(srcDir, 'skills') : srcDir;
    const found = findSkillDirsRecursive(searchRoot, srcDir);
    if (found.length === 0) {
      throw new Error('该仓库中未发现 plugin.json 或 SKILL.md');
    }
    detectedType = found.length === 1 ? 'single-skill' : 'skill-pack';
    const pkgJson = readJsonSafe(path.join(srcDir, 'package.json'));
    version = pkgJson?.version ? String(pkgJson.version) : null;
    description = pkgJson?.description || '';
    skills = found.map((s) => ({ ...s, collision: checkSkillCollision(s.name) }));
    if (detectedType === 'single-skill') {
      suggestedName = sanitizeSlug(skills[0].name);
    }
  }

  const pluginCollision = fs.existsSync(path.join(PLUGINS_DIR, suggestedName));
  onLog(`扫描完成：识别为 ${detectedType}，共发现 ${skills.length} 个 Skill（@${shortSha}）`);

  return {
    repoUrl: parsed.repoUrl,
    owner: parsed.owner,
    repo: parsed.repo,
    branch,
    subpath: parsed.subpath,
    shortSha,
    detectedType,
    suggestedName,
    version,
    description,
    pluginCollision,
    skills,
    stagingSrcDir: srcDir
  };
}

export function assembleNativePluginFromClaude(srcDir, outPkgDir, overrides = {}) {
  const claudePlugin = readJsonSafe(path.join(srcDir, '.claude-plugin', 'plugin.json')) || {};
  const pluginName = sanitizeSlug(overrides.pluginName || claudePlugin.name || path.basename(outPkgDir));
  const pkgRoot = outPkgDir;
  const skillsOutDir = path.join(pkgRoot, 'skills');
  fs.mkdirSync(skillsOutDir, { recursive: true });

  const nativeManifest = {
    $schema: 'https://antigravity.google/schemas/v1/plugin.json',
    name: pluginName,
    displayName:
      overrides.displayName ||
      (pluginName === 'mattpocock-skills' ? 'Matt Pocock Skills' : claudePlugin.name || pluginName),
    version: String(claudePlugin.version || overrides.version || '1.0.0'),
    description:
      claudePlugin.description ||
      overrides.description ||
      `Installed from ${overrides.repoUrl || 'GitHub'}`,
    ...(claudePlugin.author ? { author: claudePlugin.author } : {}),
    ...(claudePlugin.homepage ? { homepage: claudePlugin.homepage } : {}),
    repository: overrides.repoUrl || claudePlugin.repository || undefined
  };

  if (pluginName === 'mattpocock-skills') {
    nativeManifest.suggestedPrompts = [
      'Run /setup-matt-pocock-skills to configure this repository',
      'Use /ask-matt to pick the right engineering workflow for my task',
      'Start a /grill-with-docs session to refine my feature idea'
    ];
  }

  writeJsonNoBom(path.join(pkgRoot, 'plugin.json'), nativeManifest);

  const readmePath = path.join(srcDir, 'README.md');
  if (fs.existsSync(readmePath)) {
    fs.copyFileSync(readmePath, path.join(pkgRoot, 'README.md'));
  }

  const skillPaths = Array.isArray(overrides.selectedRelPaths) && overrides.selectedRelPaths.length > 0
    ? overrides.selectedRelPaths
    : Array.isArray(claudePlugin.skills) && claudePlugin.skills.length > 0
      ? claudePlugin.skills
      : findSkillDirsRecursive(path.join(srcDir, 'skills'), srcDir).map((s) => s.relPath);

  let copiedCount = 0;
  for (const rel of skillPaths) {
    const cleanRel = String(rel).replace(/^\.\//, '').replace(/\/+$/, '');
    const srcSkillDir = path.join(srcDir, ...cleanRel.split('/'));
    if (!fs.existsSync(path.join(srcSkillDir, 'SKILL.md'))) continue;
    const leaf = path.basename(srcSkillDir);
    fs.cpSync(srcSkillDir, path.join(skillsOutDir, leaf), { recursive: true });
    copiedCount += 1;
  }

  if (copiedCount === 0) {
    throw new Error('No valid skills were assembled into native plugin package');
  }

  return { pluginName, version: nativeManifest.version, copiedCount };
}

function assembleNativePluginFromSkillPack(srcDir, outPkgDir, { pluginName, repoUrl, selectedRelPaths, version, description }) {
  const safeName = sanitizeSlug(pluginName);
  const skillsOutDir = path.join(outPkgDir, 'skills');
  fs.mkdirSync(skillsOutDir, { recursive: true });

  const manifest = {
    $schema: 'https://antigravity.google/schemas/v1/plugin.json',
    name: safeName,
    displayName: safeName,
    version: String(version || '1.0.0'),
    description: description || `Skill pack installed from ${repoUrl}`,
    repository: repoUrl
  };
  writeJsonNoBom(path.join(outPkgDir, 'plugin.json'), manifest);

  const readmePath = path.join(srcDir, 'README.md');
  if (fs.existsSync(readmePath)) {
    fs.copyFileSync(readmePath, path.join(outPkgDir, 'README.md'));
  }

  const rels =
    Array.isArray(selectedRelPaths) && selectedRelPaths.length > 0
      ? selectedRelPaths
      : findSkillDirsRecursive(srcDir, srcDir).map((s) => s.relPath);

  let copiedCount = 0;
  for (const rel of rels) {
    const srcSkillDir = rel === '.' ? srcDir : path.join(srcDir, ...rel.split('/'));
    if (!fs.existsSync(path.join(srcSkillDir, 'SKILL.md'))) continue;
    const fm = parseFrontmatter(fs.readFileSync(path.join(srcSkillDir, 'SKILL.md'), 'utf8'));
    const leaf = sanitizeSlug(rel === '.' ? fm.name || safeName : path.basename(srcSkillDir));
    fs.cpSync(srcSkillDir, path.join(skillsOutDir, leaf), { recursive: true });
    copiedCount += 1;
  }

  if (copiedCount === 0) {
    throw new Error('No valid SKILL.md folders selected');
  }

  return { pluginName: safeName, version: manifest.version, copiedCount };
}

export function backupExistingDir(srcDir, dataDir, label) {
  if (!srcDir || !fs.existsSync(srcDir)) return null;
  const backupsRoot = path.join(dataDir, 'backups');
  fs.mkdirSync(backupsRoot, { recursive: true });
  const backupDir = path.join(backupsRoot, `${sanitizeSlug(label)}-${Date.now()}`);
  fs.cpSync(srcDir, backupDir, { recursive: true });
  return backupDir;
}

function collectObsoleteEntriesBottomUp(srcDir, dstDir, rel = '', out = []) {
  if (!fs.existsSync(dstDir)) return out;
  const entries = fs.readdirSync(dstDir, { withFileTypes: true });
  for (const entry of entries) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    const srcChild = path.join(srcDir, childRel);
    const dstChild = path.join(dstDir, entry.name);
    const isDir = entry.isDirectory() && !entry.isSymbolicLink();

    if (!fs.existsSync(srcChild)) {
      if (isDir) {
        collectObsoleteEntriesBottomUp(srcDir, dstChild, childRel, out);
      }
      out.push({ path: dstChild, isDir });
    } else if (isDir) {
      collectObsoleteEntriesBottomUp(srcDir, dstChild, childRel, out);
    }
  }
  return out;
}

export async function syncDirectoryInPlace(srcDir, dstDir, onLog = () => {}) {
  fs.mkdirSync(dstDir, { recursive: true });
  fs.cpSync(srcDir, dstDir, { recursive: true, force: true });

  const obsolete = collectObsoleteEntriesBottomUp(srcDir, dstDir);
  let removedCount = 0;
  for (const entry of obsolete) {
    if (!fs.existsSync(entry.path)) continue;
    try {
      await moveToRecycleBin(entry.path);
      removedCount += 1;
    } catch (err) {
      onLog(`提示：清理旧项 ${path.basename(entry.path)} 时被占用跳过（不影响使用）: ${err.message}`);
    }
  }
  return { synced: true, removedCount };
}

async function replaceLiveDirectorySafely({ srcPkgDir, liveDir, dataDir, label, isPlugin, onLog }) {
  if (fs.existsSync(liveDir)) {
    const backupDir = backupExistingDir(liveDir, dataDir, label);
    onLog(`已创建可恢复备份: ${backupDir}`);
    let recycledWhole = false;
    try {
      await moveToRecycleBin(liveDir);
      recycledWhole = true;
    } catch {
      onLog('检测到目录正被 Antigravity 监听占用，已保留完整备份并切换为原位安全同步...');
    }

    if (recycledWhole) {
      if (isPlugin) {
        await runAgyInstallWithRetry(srcPkgDir, onLog);
      } else {
        fs.cpSync(srcPkgDir, liveDir, { recursive: true });
      }
    } else {
      await syncDirectoryInPlace(srcPkgDir, liveDir, onLog);
      if (isPlugin) {
        await runAgyValidate(liveDir, false);
      }
    }
    return;
  }

  if (isPlugin) {
    await runAgyInstallWithRetry(srcPkgDir, onLog);
  } else {
    fs.cpSync(srcPkgDir, liveDir, { recursive: true });
  }
}

export async function runAgyValidate(pkgDir, strict = false) {
  const agyExe = resolveAgyExe();
  if (!agyExe) {
    throw new Error('agy.exe not found under %LOCALAPPDATA%\\agy\\bin\\agy.exe');
  }
  const args = ['plugin', 'validate'];
  if (strict) args.push('--strict');
  args.push(pkgDir);
  return execFileAsync(agyExe, args, { timeout: 30000 });
}

export async function runAgyInstallWithRetry(pkgDir, onLog = () => {}) {
  const agyExe = resolveAgyExe();
  if (!agyExe) {
    throw new Error('agy.exe not found under %LOCALAPPDATA%\\agy\\bin\\agy.exe');
  }
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await execFileAsync(agyExe, ['plugin', 'install', pkgDir], { timeout: 60000 });
      return res;
    } catch (err) {
      lastErr = err;
      const msg = `${err.message || ''}\n${err.stderr || ''}\n${err.stdout || ''}`;
      if (/Access is denied/i.test(msg) && attempt < 3) {
        onLog(`Windows 文件占用重命名重试 (${attempt}/3)...`);
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

export async function updateItem(dataDir, itemKey, onLog = () => {}) {
  const inventory = scanInventory(dataDir);
  const item = inventory.items.find((i) => i.key === itemKey);
  if (!item) {
    throw new Error(`未找到扩展: ${itemKey}`);
  }
  if (item.category === 'self' || item.category === 'official' || item.updateMode === 'release-only') {
    throw new Error(`该扩展 (${item.displayName}) 属于 ${item.category}，不支持原地覆盖更新`);
  }
  if (!item.repoUrl) {
    throw new Error(`该扩展 (${item.displayName}) 尚未绑定 GitHub 上游地址`);
  }

  const parsed = parseGitHubUrl(item.repoUrl);
  const gitExe = resolveGitExe();
  const stamp = Date.now();
  const safeId = sanitizeSlug(item.id);
  const stagingBase = path.join(dataDir, 'staging', `update-${safeId}-${stamp}`);
  const srcDir = path.join(stagingBase, 'src');
  fs.mkdirSync(stagingBase, { recursive: true });

  onLog(`[1/5] 正在拉取最新代码 ${parsed.repoUrl} (${item.branch || 'main'})...`);
  const cloneArgs = ['clone', '--depth', '1'];
  if (item.branch) {
    cloneArgs.push('--branch', item.branch);
  }
  cloneArgs.push(parsed.repoUrl, srcDir);
  await execFileAsync(gitExe, cloneArgs, { timeout: 60000 });

  const { stdout: shaOut } = await execFileAsync(gitExe, ['-C', srcDir, 'rev-parse', '--short', 'HEAD']);
  const shortSha = shaOut.trim();
  const { sha: fullSha } = await getRemoteHeadSha(parsed.repoUrl, item.branch);
  onLog(`已拉取最新提交: ${shortSha}`);

  if (item.kind === 'plugin') {
    let pkgDir = srcDir;
    let newVersion = item.installedVersion || '1.0.0';

    if (item.adapter === 'claude-plugin' || fs.existsSync(path.join(srcDir, '.claude-plugin', 'plugin.json'))) {
      onLog('[2/5] 检测到 Claude 插件结构，正在扁平化组装原生 Antigravity 插件...');
      pkgDir = path.join(stagingBase, 'pkg', item.id);
      const assembled = assembleNativePluginFromClaude(srcDir, pkgDir, {
        pluginName: item.id,
        repoUrl: parsed.repoUrl
      });
      newVersion = assembled.version;
      onLog(`已组装 ${assembled.copiedCount} 个 Skill（版本 ${newVersion}）`);
    } else if (item.adapter === 'skill-pack' && !fs.existsSync(path.join(srcDir, 'plugin.json'))) {
      onLog('[2/5] 正在从 Skill 集合组装原生 Antigravity 插件...');
      pkgDir = path.join(stagingBase, 'pkg', item.id);
      const assembled = assembleNativePluginFromSkillPack(srcDir, pkgDir, {
        pluginName: item.id,
        repoUrl: parsed.repoUrl,
        version: item.latestVersion || item.installedVersion || '1.0.0',
        description: item.description
      });
      newVersion = assembled.version;
      onLog(`已组装 ${assembled.copiedCount} 个 Skill`);
    } else {
      onLog('[2/5] 使用原生插件目录进行预检...');
      const m = readJsonSafe(path.join(srcDir, 'plugin.json')) || readJsonSafe(path.join(srcDir, '.antigravity-plugin', 'plugin.json'));
      if (m?.version) newVersion = String(m.version);
    }

    onLog('[3/5] 执行 agy plugin validate 校验新版本...');
    await runAgyValidate(pkgDir, false);
    onLog('校验通过（0 errors）');

    const liveDir = path.join(PLUGINS_DIR, item.id);
    onLog('[4/5] 备份旧版并安全更新目录...');
    await replaceLiveDirectorySafely({
      srcPkgDir: pkgDir,
      liveDir,
      dataDir,
      label: `plugin-${item.id}`,
      isPlugin: true,
      onLog
    });
    onLog('[5/5] 校验与记录更新状态...');

    upsertRegistryItem(dataDir, itemKey, {
      kind: 'plugin',
      id: item.id,
      repoUrl: parsed.repoUrl,
      branch: item.branch || 'main',
      adapter: item.adapter,
      updateMode: 'auto-update',
      installedVersion: newVersion,
      installedSha: shortSha,
      installedAt: new Date().toISOString(),
      lastCheckedAt: new Date().toISOString(),
      latestVersion: newVersion,
      latestSha: shortSha,
      latestFullSha: fullSha,
      status: 'up-to-date',
      lastError: null
    });

    onLog(`更新完成：${item.id} -> v${newVersion} (${shortSha})`);
    return { updated: true, key: itemKey, version: newVersion, sha: shortSha };
  }

  // Standalone skill update
  onLog('[2/5] 校验上游 SKILL.md...');
  const srcSkillDir = item.subpath
    ? path.join(srcDir, ...item.subpath.split('/'))
    : fs.existsSync(path.join(srcDir, 'SKILL.md'))
      ? srcDir
      : path.join(srcDir, 'skills', item.id);

  if (!fs.existsSync(path.join(srcSkillDir, 'SKILL.md'))) {
    throw new Error(`在仓库 ${item.subpath || '.'} 下未找到 SKILL.md`);
  }

  const targetDir = item.path || path.join(GLOBAL_SKILLS_DIR, item.id);
  onLog('[3/5] 备份旧版并安全更新 Skill 目录...');
  await replaceLiveDirectorySafely({
    srcPkgDir: srcSkillDir,
    liveDir: targetDir,
    dataDir,
    label: `skill-${item.id}`,
    isPlugin: false,
    onLog
  });
  onLog('[4/5] 目录同步完成');

  onLog('[5/5] 更新本地追踪记录...');
  upsertRegistryItem(dataDir, itemKey, {
    kind: 'skill',
    id: item.id,
    repoUrl: parsed.repoUrl,
    branch: item.branch || 'main',
    subpath: item.subpath || '',
    adapter: 'single-skill',
    updateMode: 'auto-update',
    installedSha: shortSha,
    installedAt: new Date().toISOString(),
    lastCheckedAt: new Date().toISOString(),
    latestSha: shortSha,
    latestFullSha: fullSha,
    status: 'up-to-date',
    lastError: null
  });

  onLog(`更新完成：${item.id} (${shortSha})`);
  return { updated: true, key: itemKey, sha: shortSha };
}

export async function installFromGitHub(dataDir, payload, onLog = () => {}) {
  const parsed = parseGitHubUrl(payload.repoUrl);
  const mode = payload.mode === 'skills' ? 'skills' : 'plugin';
  const branch = payload.branch || parsed.branch || null;
  const gitExe = resolveGitExe();
  const stamp = Date.now();
  const stagingBase = path.join(dataDir, 'staging', `install-${stamp}`);
  const srcDir = path.join(stagingBase, 'src');
  fs.mkdirSync(stagingBase, { recursive: true });

  onLog(`[1/4] 正在克隆 ${parsed.repoUrl}...`);
  const cloneArgs = ['clone', '--depth', '1'];
  if (branch) cloneArgs.push('--branch', branch);
  cloneArgs.push(parsed.repoUrl, srcDir);
  await execFileAsync(gitExe, cloneArgs, { timeout: 60000 });

  const { stdout: shaOut } = await execFileAsync(gitExe, ['-C', srcDir, 'rev-parse', '--short', 'HEAD']);
  const { stdout: branchOut } = await execFileAsync(gitExe, ['-C', srcDir, 'rev-parse', '--abbrev-ref', 'HEAD']);
  const shortSha = shaOut.trim();
  const resolvedBranch = branch || branchOut.trim() || 'main';

  if (mode === 'plugin') {
    const pluginName = sanitizeSlug(payload.pluginName || parsed.repo);
    const pkgDir = path.join(stagingBase, 'pkg', pluginName);
    let adapter = 'native-plugin';
    let version = '1.0.0';

    if (fs.existsSync(path.join(srcDir, '.claude-plugin', 'plugin.json'))) {
      adapter = 'claude-plugin';
      onLog('[2/4] 转换 Claude 插件结构为 Antigravity 原生插件...');
      const res = assembleNativePluginFromClaude(srcDir, pkgDir, {
        pluginName,
        repoUrl: parsed.repoUrl,
        selectedRelPaths: payload.selectedSkills
      });
      version = res.version;
    } else if (fs.existsSync(path.join(srcDir, 'plugin.json')) || fs.existsSync(path.join(srcDir, '.antigravity-plugin', 'plugin.json'))) {
      adapter = 'native-plugin';
      onLog('[2/4] 复制原生 Antigravity 插件结构...');
      fs.cpSync(srcDir, pkgDir, { recursive: true });
      const m = readJsonSafe(path.join(pkgDir, 'plugin.json')) || readJsonSafe(path.join(pkgDir, '.antigravity-plugin', 'plugin.json'));
      if (m?.version) version = String(m.version);
    } else {
      adapter = 'skill-pack';
      onLog('[2/4] 打包 Skill 集合为 Antigravity 原生插件...');
      const res = assembleNativePluginFromSkillPack(srcDir, pkgDir, {
        pluginName,
        repoUrl: parsed.repoUrl,
        selectedRelPaths: payload.selectedSkills
      });
      version = res.version;
    }

    onLog('[3/4] 校验插件包（agy plugin validate）...');
    await runAgyValidate(pkgDir, false);

    const existingLive = path.join(PLUGINS_DIR, pluginName);
    onLog('[4/4] 备份旧版并完成安装...');
    await replaceLiveDirectorySafely({
      srcPkgDir: pkgDir,
      liveDir: existingLive,
      dataDir,
      label: `plugin-${pluginName}`,
      isPlugin: true,
      onLog
    });

    const regKey = `plugin:${pluginName}`;
    upsertRegistryItem(dataDir, regKey, {
      kind: 'plugin',
      id: pluginName,
      repoUrl: parsed.repoUrl,
      branch: resolvedBranch,
      subpath: '',
      adapter,
      updateMode: 'auto-update',
      installedVersion: version,
      installedSha: shortSha,
      installedAt: new Date().toISOString(),
      lastCheckedAt: new Date().toISOString(),
      latestVersion: version,
      latestSha: shortSha,
      status: 'up-to-date',
      lastError: null
    });

    onLog(`安装成功：${pluginName} (v${version}, ${shortSha})`);
    return { installed: true, key: regKey, mode: 'plugin', version, sha: shortSha };
  }

  // mode === 'skills'
  onLog('[2/4] 准备安装选中的独立 Skill...');
  const selectedRels =
    Array.isArray(payload.selectedSkills) && payload.selectedSkills.length > 0
      ? payload.selectedSkills
      : payload.subpath
        ? [payload.subpath]
        : findSkillDirsRecursive(srcDir, srcDir).map((s) => s.relPath);

  if (selectedRels.length === 0 && fs.existsSync(path.join(srcDir, 'SKILL.md'))) {
    selectedRels.push('.');
  }

  fs.mkdirSync(GLOBAL_SKILLS_DIR, { recursive: true });
  const installedKeys = [];

  for (const rel of selectedRels) {
    const srcSkillDir = rel === '.' ? srcDir : path.join(srcDir, ...rel.split('/'));
    const skillMd = path.join(srcSkillDir, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    const fm = parseFrontmatter(fs.readFileSync(skillMd, 'utf8'));
    const skillName = sanitizeSlug(rel === '.' ? fm.name || parsed.repo : path.basename(srcSkillDir));
    const destDir = path.join(GLOBAL_SKILLS_DIR, skillName);

    await replaceLiveDirectorySafely({
      srcPkgDir: srcSkillDir,
      liveDir: destDir,
      dataDir,
      label: `skill-${skillName}`,
      isPlugin: false,
      onLog
    });
    const regKey = `skill:${skillName}`;
    upsertRegistryItem(dataDir, regKey, {
      kind: 'skill',
      id: skillName,
      repoUrl: parsed.repoUrl,
      branch: resolvedBranch,
      subpath: rel === '.' ? '' : rel,
      adapter: 'single-skill',
      updateMode: 'auto-update',
      installedSha: shortSha,
      installedAt: new Date().toISOString(),
      lastCheckedAt: new Date().toISOString(),
      latestSha: shortSha,
      status: 'up-to-date',
      lastError: null
    });
    installedKeys.push(regKey);
    onLog(`已安装 Skill: ${skillName}`);
  }

  if (installedKeys.length === 0) {
    throw new Error('未找到有效的 SKILL.md 可供安装');
  }

  onLog(`完成安装 ${installedKeys.length} 个独立 Skill`);
  return { installed: true, keys: installedKeys, mode: 'skills', sha: shortSha };
}
