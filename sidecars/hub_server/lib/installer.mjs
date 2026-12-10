import fs from 'node:fs';
import { tmpdir } from 'node:os';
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
import {
  REDSKILL_HOMEPAGE,
  auditZipEntries,
  computeCompositeSha,
  downloadRedSkillZip,
  ensureSkillFrontmatter,
  fetchRedSkillManifest,
  parseRedSkillIdList,
  readZipEntries,
  validateRedSkillId
} from './redskill.mjs';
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

const STUB_MARKETPLACE_PLUGIN_RE = /\bMoved to\b|\bonly say where each one went\b|\bdeprecated\b/i;

function isMovedOrStubMarketplacePlugin(entry, subManifest) {
  const text = `${entry?.description || ''}\n${subManifest?.description || ''}`;
  return STUB_MARKETPLACE_PLUGIN_RE.test(text);
}

function formatDisplayName(slug, fallback) {
  if (slug === 'pm-skills') return 'PM Skills';
  if (slug === 'mattpocock-skills') return 'Matt Pocock Skills';
  return fallback || slug;
}

export function convertClaudeCommandToSkillMd(rawMarkdown, cmdSlug) {
  const fm = parseFrontmatter(rawMarkdown || '');
  const body = String(rawMarkdown || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  let description = fm.description ? String(fm.description).trim() : '';
  if (!description) {
    const headingMatch = body.match(/^#+\s+(.+)$/m);
    description = headingMatch ? headingMatch[1].trim() : `Slash workflow /${cmdSlug}`;
  }
  return [
    '---',
    `name: ${cmdSlug}`,
    `description: ${JSON.stringify(description)}`,
    'disable-model-invocation: true',
    '---',
    '',
    body.trimStart()
  ].join('\n');
}

export function discoverClaudeMarketplace(srcDir, { includeStubs = false } = {}) {
  const mpPath = path.join(srcDir, '.claude-plugin', 'marketplace.json');
  const mp = readJsonSafe(mpPath);
  if (!mp || !Array.isArray(mp.plugins)) {
    return null;
  }

  const resolvedSrc = path.resolve(srcDir);
  const subPlugins = [];
  const skippedPlugins = [];
  const rawSkills = [];
  const rawCommands = [];

  for (const entry of mp.plugins) {
    if (!entry || typeof entry !== 'object') continue;
    const rawSource = String(entry.source || entry.name || '').trim();
    if (!rawSource) continue;
    const cleanSource = rawSource.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!cleanSource || cleanSource.includes('..')) {
      continue;
    }
    const subDir = path.resolve(srcDir, ...cleanSource.split('/'));
    if (subDir !== resolvedSrc && !subDir.startsWith(`${resolvedSrc}${path.sep}`)) {
      continue;
    }
    if (!fs.existsSync(subDir)) continue;

    const subManifest = readJsonSafe(path.join(subDir, '.claude-plugin', 'plugin.json')) || {};
    const subName = String(entry.name || subManifest.name || path.basename(subDir)).trim();
    const subDesc = String(entry.description || subManifest.description || '').trim();
    const subVer = subManifest.version ? String(subManifest.version) : mp.version ? String(mp.version) : null;
    const subCategory = String(entry.category || '').trim() || null;

    if (!includeStubs && isMovedOrStubMarketplacePlugin(entry, subManifest)) {
      skippedPlugins.push({ name: subName, description: subDesc });
      continue;
    }

    const foundSkills = findSkillDirsRecursive(path.join(subDir, 'skills'), srcDir).map((s) => ({
      ...s,
      kind: 'skill',
      subPlugin: subName
    }));

    const commandsDir = path.join(subDir, 'commands');
    const foundCommands = [];
    if (fs.existsSync(commandsDir)) {
      const files = fs
        .readdirSync(commandsDir, { withFileTypes: true })
        .filter((f) => f.isFile() && /\.md$/i.test(f.name))
        .map((f) => f.name)
        .sort((a, b) => a.localeCompare(b));
      for (const file of files) {
        const fullPath = path.join(commandsDir, file);
        const slug = sanitizeSlug(file.replace(/\.md$/i, ''));
        const rawText = fs.readFileSync(fullPath, 'utf8');
        const fm = parseFrontmatter(rawText);
        const relPath = path.relative(srcDir, fullPath).replace(/\\/g, '/');
        foundCommands.push({
          name: slug,
          dirName: slug,
          relPath,
          description: fm.description || `Slash workflow /${slug}`,
          fullPath,
          kind: 'command',
          subPlugin: subName
        });
      }
    }

    rawSkills.push(...foundSkills);
    rawCommands.push(...foundCommands);
    subPlugins.push({
      name: subName,
      description: subDesc,
      version: subVer,
      category: subCategory,
      skills: foundSkills,
      commands: foundCommands
    });
  }

  // Register all active skill slugs first so overlapping commands (e.g. draft-nda) yield to the skill
  const usedSlugs = new Set();
  const dedupedSkills = [];
  for (const s of rawSkills) {
    if (usedSlugs.has(s.dirName)) continue;
    usedSlugs.add(s.dirName);
    dedupedSkills.push(s);
  }

  const dedupedCommands = [];
  for (const c of rawCommands) {
    if (usedSlugs.has(c.dirName)) continue;
    usedSlugs.add(c.dirName);
    dedupedCommands.push(c);
  }

  const keptCommandsSet = new Set(dedupedCommands);
  const keptSkillsSet = new Set(dedupedSkills);
  const activeSubPlugins = subPlugins.map((sp) => ({
    ...sp,
    skills: sp.skills.filter((s) => keptSkillsSet.has(s)),
    commands: sp.commands.filter((c) => keptCommandsSet.has(c))
  }));

  const flatItems = [];
  for (const sp of activeSubPlugins) {
    flatItems.push(...sp.skills, ...sp.commands);
  }

  return {
    manifest: mp,
    name: sanitizeSlug(mp.name || path.basename(srcDir)),
    version: mp.version ? String(mp.version) : null,
    description: mp.description || '',
    owner: mp.owner || null,
    subPlugins: activeSubPlugins,
    skippedPlugins,
    flatItems
  };
}

export function assembleNativePluginFromClaudeMarketplace(srcDir, outPkgDir, overrides = {}) {
  const mp = discoverClaudeMarketplace(srcDir);
  if (!mp || mp.flatItems.length === 0) {
    throw new Error('No valid skills or commands found in Claude Marketplace');
  }

  const pluginName = sanitizeSlug(overrides.pluginName || mp.name || path.basename(outPkgDir));
  const skillsOutDir = path.join(outPkgDir, 'skills');
  fs.mkdirSync(skillsOutDir, { recursive: true });

  const ownerUrl = mp.owner?.url && /^https:\/\//i.test(String(mp.owner.url)) ? String(mp.owner.url) : undefined;
  const authorObj = mp.owner?.name
    ? {
        name: String(mp.owner.name),
        ...(ownerUrl ? { url: ownerUrl } : {})
      }
    : undefined;
  const homepageUrl = overrides.homepage || ownerUrl || undefined;

  const nativeManifest = {
    $schema: 'https://antigravity.google/schemas/v1/plugin.json',
    name: pluginName,
    displayName: overrides.displayName || formatDisplayName(pluginName, mp.manifest.displayName || mp.name),
    version: String(mp.version || overrides.version || '1.0.0'),
    description:
      overrides.description ||
      mp.description ||
      `Installed from ${overrides.repoUrl || 'GitHub'}`,
    ...(authorObj ? { author: authorObj } : {}),
    ...(homepageUrl ? { homepage: homepageUrl } : {}),
    ...(overrides.repoUrl ? { repository: overrides.repoUrl } : {})
  };

  if (pluginName === 'pm-skills') {
    nativeManifest.suggestedPrompts = [
      'Run /discover to walk through a full product discovery cycle for my idea',
      'Run /write-prd to draft a structured Product Requirements Document',
      'Run /strategy to build a 9-section Product Strategy Canvas'
    ];
  }

  writeJsonNoBom(path.join(outPkgDir, 'plugin.json'), nativeManifest);

  const readmePath = path.join(srcDir, 'README.md');
  if (fs.existsSync(readmePath)) {
    fs.copyFileSync(readmePath, path.join(outPkgDir, 'README.md'));
  }

  const selectedSet =
    Array.isArray(overrides.selectedRelPaths) && overrides.selectedRelPaths.length > 0
      ? new Set(overrides.selectedRelPaths.map((r) => String(r).replace(/^\.\//, '').replace(/\/+$/, '')))
      : null;

  let copiedCount = 0;
  let skillCount = 0;
  let commandCount = 0;
  const marketplacePlugins = [];

  for (const sp of mp.subPlugins) {
    const spSkills = [];
    const spCommands = [];

    for (const s of sp.skills) {
      if (selectedSet && !selectedSet.has(s.relPath)) continue;
      const destDir = path.join(skillsOutDir, s.dirName);
      fs.cpSync(s.fullPath, destDir, { recursive: true });
      spSkills.push(s.dirName);
      copiedCount += 1;
      skillCount += 1;
    }

    for (const c of sp.commands) {
      if (selectedSet && !selectedSet.has(c.relPath)) continue;
      const destDir = path.join(skillsOutDir, c.dirName);
      fs.mkdirSync(destDir, { recursive: true });
      const rawCmd = fs.readFileSync(c.fullPath, 'utf8');
      fs.writeFileSync(path.join(destDir, 'SKILL.md'), convertClaudeCommandToSkillMd(rawCmd, c.dirName), 'utf8');
      spCommands.push(c.dirName);
      copiedCount += 1;
      commandCount += 1;
    }

    if (spSkills.length > 0 || spCommands.length > 0) {
      marketplacePlugins.push({
        name: sp.name,
        description: sp.description,
        version: sp.version || nativeManifest.version,
        category: sp.category,
        skillCount: spSkills.length,
        commandCount: spCommands.length,
        skills: spSkills,
        commands: spCommands
      });
    }
  }

  if (copiedCount === 0) {
    throw new Error('No valid skills or commands were assembled from Claude Marketplace');
  }

  return {
    pluginName,
    version: nativeManifest.version,
    copiedCount,
    skillCount,
    commandCount,
    subPluginCount: marketplacePlugins.length,
    marketplacePlugins,
    skippedPlugins: mp.skippedPlugins
  };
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
  const claudeMarketplace = !claudePlugin ? discoverClaudeMarketplace(srcDir) : null;

  let detectedType = 'skill-pack';
  let suggestedName = sanitizeSlug(parsed.repo);
  let version = null;
  let description = '';
  let skills = [];
  let marketplacePlugins = null;
  let skippedPlugins = null;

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
  } else if (skills.length === 0 && claudeMarketplace) {
    detectedType = 'claude-marketplace';
    suggestedName = claudeMarketplace.name;
    version = claudeMarketplace.version;
    description = claudeMarketplace.description;
    marketplacePlugins = claudeMarketplace.subPlugins.map((sp) => ({
      name: sp.name,
      description: sp.description,
      version: sp.version,
      category: sp.category,
      skillCount: sp.skills.length,
      commandCount: sp.commands.length
    }));
    skippedPlugins = claudeMarketplace.skippedPlugins;
    skills = claudeMarketplace.flatItems.map((s) => ({ ...s, collision: checkSkillCollision(s.name) }));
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
    marketplacePlugins,
    skippedPlugins,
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

async function installPluginWithFallback(srcPkgDir, liveDir, onLog = () => {}) {
  try {
    await runAgyInstallWithRetry(srcPkgDir, onLog);
  } catch (err) {
    const msg = `${err?.message || ''}\n${err?.stderr || ''}\n${err?.stdout || ''}`;
    if (!/Access is denied/i.test(msg)) {
      throw err;
    }
    onLog('检测到 Windows 目录重命名占用，切换为安全同步落盘并执行校验...');
    await syncDirectoryInPlace(srcPkgDir, liveDir, onLog);
    await runAgyValidate(liveDir, false);
  }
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
        await installPluginWithFallback(srcPkgDir, liveDir, onLog);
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
    await installPluginWithFallback(srcPkgDir, liveDir, onLog);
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
  if (item.sourceType === 'redskill') {
    return updateRedSkillItem(dataDir, item, onLog);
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

  try {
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
      let marketplacePlugins = null;
      let latestSummary = null;

      if (item.adapter === 'claude-plugin' || fs.existsSync(path.join(srcDir, '.claude-plugin', 'plugin.json'))) {
        onLog('[2/5] 检测到 Claude 插件结构，正在扁平化组装原生 Antigravity 插件...');
        pkgDir = path.join(stagingBase, 'pkg', item.id);
        const assembled = assembleNativePluginFromClaude(srcDir, pkgDir, {
          pluginName: item.id,
          repoUrl: parsed.repoUrl
        });
        newVersion = assembled.version;
        onLog(`已组装 ${assembled.copiedCount} 个 Skill（版本 ${newVersion}）`);
      } else if (
        item.adapter === 'claude-marketplace' ||
        fs.existsSync(path.join(srcDir, '.claude-plugin', 'marketplace.json'))
      ) {
        onLog('[2/5] 检测到 Claude Marketplace 结构，正在聚合并转换 Skill 与斜杠命令...');
        pkgDir = path.join(stagingBase, 'pkg', item.id);
        const assembled = assembleNativePluginFromClaudeMarketplace(srcDir, pkgDir, {
          pluginName: item.id,
          repoUrl: parsed.repoUrl
        });
        newVersion = assembled.version;
        marketplacePlugins = assembled.marketplacePlugins;
        latestSummary = `${assembled.subPluginCount} 个子插件 · ${assembled.skillCount} Skill + ${assembled.commandCount} 命令`;
        if (assembled.skippedPlugins.length > 0) {
          onLog(`已自动跳过迁移占位包: ${assembled.skippedPlugins.map((p) => p.name).join(', ')}`);
        }
        onLog(`已组装 ${latestSummary}（版本 ${newVersion}）`);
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
        ...(marketplacePlugins ? { marketplacePlugins } : {}),
        ...(latestSummary ? { latestSummary } : {}),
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
  } finally {
    if (fs.existsSync(stagingBase)) {
      await moveToRecycleBin(stagingBase).catch(() => {});
    }
  }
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

  try {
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
      let marketplacePlugins = null;
      let latestSummary = null;

      if (fs.existsSync(path.join(srcDir, '.claude-plugin', 'plugin.json'))) {
        adapter = 'claude-plugin';
        onLog('[2/4] 转换 Claude 插件结构为 Antigravity 原生插件...');
        const res = assembleNativePluginFromClaude(srcDir, pkgDir, {
          pluginName,
          repoUrl: parsed.repoUrl,
          selectedRelPaths: payload.selectedSkills
        });
        version = res.version;
      } else if (fs.existsSync(path.join(srcDir, '.claude-plugin', 'marketplace.json'))) {
        adapter = 'claude-marketplace';
        onLog('[2/4] 转换 Claude Marketplace 为 Antigravity 聚合插件...');
        const res = assembleNativePluginFromClaudeMarketplace(srcDir, pkgDir, {
          pluginName,
          repoUrl: parsed.repoUrl,
          selectedRelPaths: payload.selectedSkills
        });
        version = res.version;
        marketplacePlugins = res.marketplacePlugins;
        latestSummary = `${res.subPluginCount} 个子插件 · ${res.skillCount} Skill + ${res.commandCount} 命令`;
        if (res.skippedPlugins.length > 0) {
          onLog(`已自动跳过迁移占位包: ${res.skippedPlugins.map((p) => p.name).join(', ')}`);
        }
        onLog(`已组装 ${latestSummary}（版本 ${version}）`);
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
        ...(marketplacePlugins ? { marketplacePlugins } : {}),
        ...(latestSummary ? { latestSummary } : {}),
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
      return { installed: true, key: regKey, mode: 'plugin', version, sha: shortSha, marketplacePlugins };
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
  } finally {
    if (fs.existsSync(stagingBase)) {
      await moveToRecycleBin(stagingBase).catch(() => {});
    }
  }
}

function writeRedSkillEntriesToDir(entries, destDir, identifier, fallbackDesc = '') {
  fs.mkdirSync(destDir, { recursive: true });
  const resolvedBase = path.resolve(destDir);
  let hasSkillMd = false;

  for (const entry of entries) {
    const relParts = entry.name.split('/').filter(Boolean);
    if (relParts.length === 0) continue;
    const outPath = path.resolve(destDir, ...relParts);
    if (outPath !== resolvedBase && !outPath.startsWith(`${resolvedBase}${path.sep}`)) {
      throw new Error(`非法的目标路径: ${entry.name}`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });

    if (entry.name.toLowerCase() === 'skill.md') {
      hasSkillMd = true;
      const ensured = ensureSkillFrontmatter(entry.data.toString('utf8'), identifier, fallbackDesc);
      fs.writeFileSync(path.join(destDir, 'SKILL.md'), ensured.text, 'utf8');
    } else {
      fs.writeFileSync(outPath, entry.data);
    }
  }

  if (!hasSkillMd) {
    throw new Error(`RedSkill 包 ${identifier} 缺少 SKILL.md`);
  }
}

function formatRiskyAuditError(identifier, audit) {
  const riskyFiles = [...audit.execs, ...audit.others].map((f) => f.name).slice(0, 8);
  const hitsText = audit.dangerHits.map((h) => `${h.label}(${h.file}:${h.line})`).slice(0, 5);
  const parts = [`RedSkill 包 ${identifier} 包含非纯文档文件: ${riskyFiles.join(', ')}`];
  if (hitsText.length > 0) {
    parts.push(`风险扫描命中: ${hitsText.join('; ')}`);
  }
  parts.push('请确认安全后勾选“允许包含脚本/非文档文件”再重试。');
  return parts.join('；');
}

async function fetchAndAuditRedSkill(identifier, onLog = () => {}) {
  const manifest = await fetchRedSkillManifest(identifier);
  onLog(`正在下载并校验 ${identifier}${manifest.version ? ` v${manifest.version}` : ''} (sha256)...`);
  const zipBuf = await downloadRedSkillZip(manifest);
  const entries = readZipEntries(zipBuf);
  const audit = auditZipEntries(entries);
  const skillEntry = entries.find((e) => e.name.toLowerCase() === 'skill.md');
  if (!skillEntry) {
    throw new Error(`RedSkill 包 ${identifier} 中未找到 SKILL.md`);
  }
  const rawMd = skillEntry.data.toString('utf8');
  const fm = parseFrontmatter(rawMd);
  const ensured = ensureSkillFrontmatter(rawMd, identifier);
  const ensuredFm = parseFrontmatter(ensured.text);

  return {
    identifier,
    version: manifest.version || '1.0.0',
    sha256: manifest.sha256,
    entries,
    audit,
    hasFrontmatter: Boolean(fm.name && fm.description),
    frontmatterSynthesized: ensured.synthesized,
    name: ensuredFm.name || identifier,
    description: ensuredFm.description || ''
  };
}

export async function inspectRedSkillIds(rawIdentifiers) {
  const identifiers = parseRedSkillIdList(rawIdentifiers);
  const skills = [];
  let hasRisky = false;

  for (const id of identifiers) {
    const manifest = await fetchRedSkillManifest(id);
    const zipBuf = await downloadRedSkillZip(manifest);
    const entries = readZipEntries(zipBuf);
    const audit = auditZipEntries(entries);
    if (!audit.safe) hasRisky = true;

    const skillEntry = entries.find((e) => e.name.toLowerCase() === 'skill.md');
    if (!skillEntry) {
      throw new Error(`RedSkill 包 ${id} 中未找到 SKILL.md`);
    }
    const rawMd = skillEntry.data.toString('utf8');
    const fm = parseFrontmatter(rawMd);
    const ensured = ensureSkillFrontmatter(rawMd, id);
    const ensuredFm = parseFrontmatter(ensured.text);

    skills.push({
      identifier: id,
      name: ensuredFm.name || id,
      version: manifest.version || '1.0.0',
      sha256: manifest.sha256,
      description: ensuredFm.description || '',
      fileCount: audit.fileCount,
      totalBytes: audit.totalBytes,
      safe: audit.safe,
      execs: audit.execs,
      others: audit.others,
      dangerHits: audit.dangerHits,
      missingFrontmatter: !(fm.name && fm.description),
      collision: checkSkillCollision(id)
    });
  }

  const suggestedName = identifiers.length === 1 ? sanitizeSlug(identifiers[0]) : sanitizeSlug(`${identifiers[0]}-pack`);
  return {
    identifiers,
    skills,
    hasRisky,
    suggestedName,
    pluginCollision: fs.existsSync(path.join(PLUGINS_DIR, suggestedName))
  };
}

export async function installFromRedSkill(dataDir, payload = {}, onLog = () => {}) {
  const identifiers = parseRedSkillIdList(payload.identifiers);
  const mode = payload.mode === 'skills' ? 'skills' : 'plugin';
  const allowRisky = Boolean(payload.allowRisky);

  onLog(`[1/4] 正在从 RedSkill 商店拉取并校验 ${identifiers.length} 个 Skill...`);
  const fetched = [];
  for (const id of identifiers) {
    const bundle = await fetchAndAuditRedSkill(id, onLog);
    if (!bundle.audit.safe && !allowRisky) {
      throw new Error(formatRiskyAuditError(id, bundle.audit));
    }
    if (bundle.frontmatterSynthesized) {
      onLog(`提示：${id} 上游缺少 YAML frontmatter，将在组装时自动补齐（不改正文）`);
    }
    fetched.push(bundle);
  }

  if (mode === 'skills') {
    fs.mkdirSync(GLOBAL_SKILLS_DIR, { recursive: true });
    const installedKeys = [];
    for (const item of fetched) {
      const slug = sanitizeSlug(item.identifier);
      const destDir = path.join(GLOBAL_SKILLS_DIR, slug);
      const stageDir = path.join(tmpdir(), `ext-hub-rs-skill-${slug}-${Date.now()}`);
      try {
        writeRedSkillEntriesToDir(item.entries, stageDir, item.identifier, item.description);
        await replaceLiveDirectorySafely({
          srcPkgDir: stageDir,
          liveDir: destDir,
          dataDir,
          label: `skill-${slug}`,
          isPlugin: false,
          onLog
        });
      } finally {
        if (fs.existsSync(stageDir)) {
          await moveToRecycleBin(stageDir).catch(() => {});
        }
      }

      const regKey = `skill:${slug}`;
      const rsMap = {
        [item.identifier]: {
          installedVersion: item.version,
          installedSha256: item.sha256,
          latestVersion: item.version,
          latestSha256: item.sha256,
          status: 'up-to-date',
          lastError: null
        }
      };
      upsertRegistryItem(dataDir, regKey, {
        kind: 'skill',
        id: slug,
        sourceType: 'redskill',
        repoUrl: null,
        adapter: 'redskill-skill',
        updateMode: 'auto-update',
        redskillSkills: rsMap,
        installedVersion: item.version,
        installedSha: item.sha256.slice(0, 7),
        installedAt: new Date().toISOString(),
        lastCheckedAt: new Date().toISOString(),
        latestVersion: item.version,
        latestSha: item.sha256.slice(0, 7),
        latestSummary: 'RedSkill 商店已是最新',
        latestUrl: REDSKILL_HOMEPAGE,
        status: 'up-to-date',
        lastError: null
      });
      installedKeys.push(regKey);
      onLog(`已安装独立 Skill: ${slug} (v${item.version})`);
    }
    return { installed: true, keys: installedKeys, mode: 'skills' };
  }

  const pluginName = sanitizeSlug(payload.pluginName || identifiers[0]);
  const stagingBase = path.join(tmpdir(), `ext-hub-redskill-${pluginName}-${Date.now()}`);
  const pkgDir = path.join(stagingBase, pluginName);
  fs.mkdirSync(path.join(pkgDir, 'skills'), { recursive: true });

  try {
    onLog(`[2/4] 正在组装原生 Antigravity 插件 ${pluginName}...`);
    const manifest = {
      $schema: 'https://antigravity.google/schemas/v1/plugin.json',
      name: pluginName,
      displayName: String(payload.displayName || pluginName).trim() || pluginName,
      version: '1.0.0',
      description:
        String(payload.description || '').trim() ||
        `RedSkill 合集插件，包含 ${identifiers.join('、')}`,
      homepage: REDSKILL_HOMEPAGE
    };
    if (payload.author && String(payload.author).trim()) {
      manifest.author = { name: String(payload.author).trim() };
    }
    if (Array.isArray(payload.suggestedPrompts) && payload.suggestedPrompts.length > 0) {
      manifest.suggestedPrompts = payload.suggestedPrompts.map((p) => String(p).trim()).filter(Boolean).slice(0, 3);
    }
    writeJsonNoBom(path.join(pkgDir, 'plugin.json'), manifest);

    const rsMap = {};
    for (const item of fetched) {
      const skillDir = path.join(pkgDir, 'skills', item.identifier);
      writeRedSkillEntriesToDir(item.entries, skillDir, item.identifier, item.description);
      rsMap[item.identifier] = {
        installedVersion: item.version,
        installedSha256: item.sha256,
        latestVersion: item.version,
        latestSha256: item.sha256,
        status: 'up-to-date',
        lastError: null
      };
    }

    onLog('[3/4] 执行 agy plugin validate 校验插件包...');
    await runAgyValidate(pkgDir, false);
    onLog('校验通过（0 errors）');

    const liveDir = path.join(PLUGINS_DIR, pluginName);
    onLog('[4/4] 部署到 Antigravity 插件目录...');
    await replaceLiveDirectorySafely({
      srcPkgDir: pkgDir,
      liveDir,
      dataDir,
      label: `plugin-${pluginName}`,
      isPlugin: true,
      onLog
    });

    const compositeSha = computeCompositeSha(rsMap);
    const versionLabel = `${fetched.length} skills`;
    const regKey = `plugin:${pluginName}`;
    upsertRegistryItem(dataDir, regKey, {
      kind: 'plugin',
      id: pluginName,
      sourceType: 'redskill',
      repoUrl: null,
      adapter: 'redskill-pack',
      updateMode: 'auto-update',
      redskillSkills: rsMap,
      installedVersion: versionLabel,
      installedSha: compositeSha,
      installedAt: new Date().toISOString(),
      lastCheckedAt: new Date().toISOString(),
      latestVersion: versionLabel,
      latestSha: compositeSha,
      latestSummary: `RedSkill 合集（${fetched.length} 个 Skill 均是最新）`,
      latestUrl: REDSKILL_HOMEPAGE,
      status: 'up-to-date',
      lastError: null
    });

    onLog(`安装成功：${manifest.displayName} (${pluginName}, ${fetched.length} 个 Skill)`);
    return { installed: true, key: regKey, mode: 'plugin', skillCount: fetched.length, sha: compositeSha };
  } finally {
    if (fs.existsSync(stagingBase)) {
      await moveToRecycleBin(stagingBase).catch(() => {});
    }
  }
}

export async function updateRedSkillItem(dataDir, item, onLog = () => {}, opts = {}) {
  const allowRisky = Boolean(opts.allowRisky);
  const existingMap =
    item.redskillSkills && typeof item.redskillSkills === 'object' ? item.redskillSkills : {};
  let trackedIds = Object.keys(existingMap);
  if (trackedIds.length === 0 && Array.isArray(item.skills) && item.skills.length > 0) {
    trackedIds = item.skills.map((s) => s.dirName || s.name).filter(Boolean);
  }
  if (trackedIds.length === 0) {
    throw new Error(`未找到 ${item.displayName} 的 RedSkill 追踪清单`);
  }

  onLog(`[1/4] 正在从 RedSkill 商店拉取 ${trackedIds.length} 个 Skill 最新版本...`);
  const fetched = [];
  for (const id of trackedIds) {
    const bundle = await fetchAndAuditRedSkill(id, onLog);
    if (!bundle.audit.safe && !allowRisky) {
      throw new Error(formatRiskyAuditError(id, bundle.audit));
    }
    fetched.push(bundle);
  }

  if (item.kind === 'skill') {
    const single = fetched[0];
    const targetDir = item.path || path.join(GLOBAL_SKILLS_DIR, item.id);
    const stageDir = path.join(tmpdir(), `ext-hub-rs-upd-skill-${item.id}-${Date.now()}`);
    try {
      onLog('[2/4] 写入暂存目录并校验 SKILL.md...');
      writeRedSkillEntriesToDir(single.entries, stageDir, single.identifier, single.description);
      onLog('[3/4] 备份旧版并安全更新 Skill 目录...');
      await replaceLiveDirectorySafely({
        srcPkgDir: stageDir,
        liveDir: targetDir,
        dataDir,
        label: `skill-${item.id}`,
        isPlugin: false,
        onLog
      });
    } finally {
      if (fs.existsSync(stageDir)) {
        await moveToRecycleBin(stageDir).catch(() => {});
      }
    }

    onLog('[4/4] 记录更新状态...');
    const rsMap = {
      [single.identifier]: {
        installedVersion: single.version,
        installedSha256: single.sha256,
        latestVersion: single.version,
        latestSha256: single.sha256,
        status: 'up-to-date',
        lastError: null
      }
    };
    upsertRegistryItem(dataDir, item.key, {
      kind: 'skill',
      id: item.id,
      sourceType: 'redskill',
      repoUrl: null,
      adapter: 'redskill-skill',
      updateMode: 'auto-update',
      redskillSkills: rsMap,
      installedVersion: single.version,
      installedSha: single.sha256.slice(0, 7),
      installedAt: new Date().toISOString(),
      lastCheckedAt: new Date().toISOString(),
      latestVersion: single.version,
      latestSha: single.sha256.slice(0, 7),
      latestSummary: 'RedSkill 商店已是最新',
      latestUrl: REDSKILL_HOMEPAGE,
      status: 'up-to-date',
      lastError: null
    });
    onLog(`更新完成：${item.id} -> v${single.version}`);
    return { updated: true, key: item.key, version: single.version, sha: single.sha256.slice(0, 7) };
  }

  // redskill-pack plugin update
  const liveDir = path.join(PLUGINS_DIR, item.id);
  const stagingBase = path.join(tmpdir(), `ext-hub-rs-upd-${item.id}-${Date.now()}`);
  const pkgDir = path.join(stagingBase, item.id);
  fs.mkdirSync(path.join(pkgDir, 'skills'), { recursive: true });

  try {
    onLog('[2/4] 保留插件配置并组装新版 Skill...');
    const liveManifest = readJsonSafe(path.join(liveDir, 'plugin.json')) || {};
    const nextManifest = {
      $schema: liveManifest.$schema || 'https://antigravity.google/schemas/v1/plugin.json',
      name: item.id,
      displayName: liveManifest.displayName || item.displayName || item.id,
      version: liveManifest.version || '1.0.0',
      description:
        liveManifest.description || item.description || `RedSkill 合集插件（${fetched.length} 个 Skill）`,
      ...(liveManifest.author ? { author: liveManifest.author } : {}),
      homepage: liveManifest.homepage || REDSKILL_HOMEPAGE,
      ...(liveManifest.logo ? { logo: liveManifest.logo } : {}),
      ...(Array.isArray(liveManifest.suggestedPrompts)
        ? { suggestedPrompts: liveManifest.suggestedPrompts }
        : {})
    };
    writeJsonNoBom(path.join(pkgDir, 'plugin.json'), nextManifest);

    const liveAssets = path.join(liveDir, 'assets');
    if (fs.existsSync(liveAssets)) {
      fs.cpSync(liveAssets, path.join(pkgDir, 'assets'), { recursive: true });
    }

    const rsMap = {};
    for (const bundle of fetched) {
      writeRedSkillEntriesToDir(
        bundle.entries,
        path.join(pkgDir, 'skills', bundle.identifier),
        bundle.identifier,
        bundle.description
      );
      rsMap[bundle.identifier] = {
        installedVersion: bundle.version,
        installedSha256: bundle.sha256,
        latestVersion: bundle.version,
        latestSha256: bundle.sha256,
        status: 'up-to-date',
        lastError: null
      };
    }

    onLog('[3/4] 执行 agy plugin validate 校验...');
    await runAgyValidate(pkgDir, false);
    onLog('校验通过（0 errors）');

    onLog('[4/4] 备份旧版并安全更新插件目录...');
    await replaceLiveDirectorySafely({
      srcPkgDir: pkgDir,
      liveDir,
      dataDir,
      label: `plugin-${item.id}`,
      isPlugin: true,
      onLog
    });

    const compositeSha = computeCompositeSha(rsMap);
    const versionLabel = `${fetched.length} skills`;
    upsertRegistryItem(dataDir, item.key, {
      kind: 'plugin',
      id: item.id,
      sourceType: 'redskill',
      repoUrl: null,
      adapter: 'redskill-pack',
      updateMode: 'auto-update',
      redskillSkills: rsMap,
      installedVersion: versionLabel,
      installedSha: compositeSha,
      installedAt: new Date().toISOString(),
      lastCheckedAt: new Date().toISOString(),
      latestVersion: versionLabel,
      latestSha: compositeSha,
      latestSummary: `RedSkill 合集（${fetched.length} 个 Skill 均是最新）`,
      latestUrl: REDSKILL_HOMEPAGE,
      status: 'up-to-date',
      lastError: null
    });

    onLog(`更新完成：${item.displayName} (${fetched.length} 个 Skill, @${compositeSha})`);
    return { updated: true, key: item.key, version: versionLabel, sha: compositeSha };
  } finally {
    if (fs.existsSync(stagingBase)) {
      await moveToRecycleBin(stagingBase).catch(() => {});
    }
  }
}

export async function manageRedSkillPack(dataDir, payload = {}, onLog = () => {}) {
  const key = String(payload.key || '').trim();
  if (!key) {
    throw new Error('缺少参数 key');
  }
  const inventory = scanInventory(dataDir);
  const item = inventory.items.find((i) => i.key === key);
  if (!item || item.kind !== 'plugin' || item.sourceType !== 'redskill') {
    throw new Error(`未找到可管理的 RedSkill 插件: ${key}`);
  }

  const allowRisky = Boolean(payload.allowRisky);
  const existingMap =
    item.redskillSkills && typeof item.redskillSkills === 'object' ? { ...item.redskillSkills } : {};
  const removeSet = new Set(
    (Array.isArray(payload.removeIds) ? payload.removeIds : []).map((id) => validateRedSkillId(id))
  );
  const addIds = payload.addIds && String(payload.addIds).trim() ? parseRedSkillIdList(payload.addIds) : [];

  const keptIds = Object.keys(existingMap).filter((id) => !removeSet.has(id));
  const finalIds = [...keptIds];
  for (const id of addIds) {
    if (!finalIds.includes(id)) finalIds.push(id);
  }
  if (finalIds.length === 0) {
    throw new Error('插件中至少需要保留 1 个 Skill');
  }

  const newBundles = [];
  if (addIds.length > 0) {
    onLog(`[1/4] 正在拉取并校验新增的 ${addIds.length} 个 Skill...`);
    for (const id of addIds) {
      const bundle = await fetchAndAuditRedSkill(id, onLog);
      if (!bundle.audit.safe && !allowRisky) {
        throw new Error(formatRiskyAuditError(id, bundle.audit));
      }
      newBundles.push(bundle);
    }
  } else {
    onLog('[1/4] 准备调整插件内 Skill 列表...');
  }

  const liveDir = path.join(PLUGINS_DIR, item.id);
  const stagingBase = path.join(tmpdir(), `ext-hub-rs-manage-${item.id}-${Date.now()}`);
  const pkgDir = path.join(stagingBase, item.id);
  fs.mkdirSync(path.join(pkgDir, 'skills'), { recursive: true });

  try {
    onLog('[2/4] 组装更新后的插件目录...');
    const liveManifest = readJsonSafe(path.join(liveDir, 'plugin.json')) || {};
    const nextManifest = {
      $schema: liveManifest.$schema || 'https://antigravity.google/schemas/v1/plugin.json',
      name: item.id,
      displayName: liveManifest.displayName || item.displayName || item.id,
      version: liveManifest.version || '1.0.0',
      description: liveManifest.description || item.description || `RedSkill 合集插件`,
      ...(liveManifest.author ? { author: liveManifest.author } : {}),
      homepage: liveManifest.homepage || REDSKILL_HOMEPAGE,
      ...(liveManifest.logo ? { logo: liveManifest.logo } : {}),
      ...(Array.isArray(liveManifest.suggestedPrompts)
        ? { suggestedPrompts: liveManifest.suggestedPrompts }
        : {})
    };
    writeJsonNoBom(path.join(pkgDir, 'plugin.json'), nextManifest);

    const liveAssets = path.join(liveDir, 'assets');
    if (fs.existsSync(liveAssets)) {
      fs.cpSync(liveAssets, path.join(pkgDir, 'assets'), { recursive: true });
    }

    const rsMap = {};
    const newBundleMap = new Map(newBundles.map((b) => [b.identifier, b]));

    for (const id of finalIds) {
      const targetSkillDir = path.join(pkgDir, 'skills', id);
      const added = newBundleMap.get(id);
      if (added) {
        writeRedSkillEntriesToDir(added.entries, targetSkillDir, added.identifier, added.description);
        rsMap[id] = {
          installedVersion: added.version,
          installedSha256: added.sha256,
          latestVersion: added.version,
          latestSha256: added.sha256,
          status: 'up-to-date',
          lastError: null
        };
      } else {
        const liveSkillDir = path.join(liveDir, 'skills', id);
        if (fs.existsSync(liveSkillDir)) {
          fs.cpSync(liveSkillDir, targetSkillDir, { recursive: true });
        } else {
          const refetched = await fetchAndAuditRedSkill(id, onLog);
          writeRedSkillEntriesToDir(refetched.entries, targetSkillDir, refetched.identifier, refetched.description);
          rsMap[id] = {
            installedVersion: refetched.version,
            installedSha256: refetched.sha256,
            latestVersion: refetched.version,
            latestSha256: refetched.sha256,
            status: 'up-to-date',
            lastError: null
          };
          continue;
        }
        rsMap[id] = existingMap[id] || {
          installedVersion: null,
          installedSha256: null,
          latestVersion: null,
          latestSha256: null,
          status: 'unknown',
          lastError: null
        };
      }
    }

    onLog('[3/4] 执行 agy plugin validate 校验...');
    await runAgyValidate(pkgDir, false);
    onLog('校验通过（0 errors）');

    onLog('[4/4] 备份旧版并安全替换插件目录...');
    await replaceLiveDirectorySafely({
      srcPkgDir: pkgDir,
      liveDir,
      dataDir,
      label: `plugin-${item.id}`,
      isPlugin: true,
      onLog
    });

    const compositeSha = computeCompositeSha(rsMap);
    const versionLabel = `${finalIds.length} skills`;
    upsertRegistryItem(dataDir, key, {
      kind: 'plugin',
      id: item.id,
      sourceType: 'redskill',
      repoUrl: null,
      adapter: 'redskill-pack',
      updateMode: 'auto-update',
      redskillSkills: rsMap,
      installedVersion: versionLabel,
      installedSha: compositeSha,
      installedAt: new Date().toISOString(),
      latestVersion: versionLabel,
      latestSha: compositeSha,
      latestSummary: `RedSkill 合集（共 ${finalIds.length} 个 Skill）`,
      latestUrl: REDSKILL_HOMEPAGE,
      status: 'up-to-date',
      lastError: null
    });

    onLog(`插件更新完成：现有 ${finalIds.length} 个 Skill`);
    return { updated: true, key, skillCount: finalIds.length, sha: compositeSha };
  } finally {
    if (fs.existsSync(stagingBase)) {
      await moveToRecycleBin(stagingBase).catch(() => {});
    }
  }
}
