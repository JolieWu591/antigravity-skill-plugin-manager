import fs from 'node:fs';
import path from 'node:path';
import {
  AGENTS_SKILLS_DIR,
  CONFIG_JSON_PATH,
  GLOBAL_SKILLS_DIR,
  PLUGINS_DIR,
  SKILL_LOCK_PATH
} from './paths.mjs';
import { isModelScopeUrl } from './modelscope.mjs';
import { seedKnownItems } from './registry.mjs';

function compareSemverLoose(a, b) {
  if (!a || !b) return null;
  const parse = (v) =>
    String(v)
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10));
  const pa = parse(a);
  const pb = parse(b);
  if (pa.length === 0 || pb.length === 0 || pa.some(Number.isNaN) || pb.some(Number.isNaN)) {
    return null;
  }
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

export function parseFrontmatter(markdownText) {
  const match = markdownText.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return {};
  const yaml = match[1];
  const result = {};
  const lines = yaml.split(/\r?\n/);
  let currentKey = null;
  let blockMode = null;
  let blockLines = [];
  let nestedParent = null;

  const stripQuotes = (s) => {
    if (
      (s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'"))
    ) {
      return s.slice(1, -1);
    }
    return s;
  };

  const flushBlock = () => {
    if (currentKey && blockMode) {
      result[currentKey] = blockLines.join(' ').trim();
      currentKey = null;
      blockMode = null;
      blockLines = [];
    }
  };

  for (const line of lines) {
    if (blockMode) {
      if (/^\s+/.test(line)) {
        blockLines.push(line.trim());
        continue;
      }
      flushBlock();
    }

    if (nestedParent && /^\s+/.test(line)) {
      const subKv = line.match(/^\s+([A-Za-z0-9_-]+):\s*(.*)$/);
      if (subKv) {
        if (!result[nestedParent] || typeof result[nestedParent] !== 'object') {
          result[nestedParent] = {};
        }
        result[nestedParent][subKv[1]] = stripQuotes(subKv[2].trim());
      }
      continue;
    }

    nestedParent = null;

    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const val = kv[2].trim();
    if (val === '>-' || val === '>' || val === '|-' || val === '|') {
      currentKey = key;
      blockMode = val;
      blockLines = [];
    } else if (val === '') {
      result[key] = '';
      nestedParent = key;
    } else {
      result[key] = stripQuotes(val);
    }
  }
  flushBlock();
  if (!result.version && result.metadata && typeof result.metadata === 'object' && result.metadata.version) {
    result.version = result.metadata.version;
  }
  return result;
}

function safeReadJson(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractGitHubRepoUrl(candidate) {
  if (!candidate) return null;
  const raw = typeof candidate === 'string' ? candidate : candidate.url;
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i);
  if (!m) return null;
  return `https://github.com/${m[1]}/${m[2]}`;
}

function extractModelScopeSkillUrl(candidate) {
  if (!candidate) return null;
  const raw = typeof candidate === 'string' ? candidate : candidate.url;
  if (typeof raw !== 'string') return null;
  const m = raw
    .trim()
    .match(/^https:\/\/(?:www\.)?modelscope\.cn\/skills\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i);
  if (!m) return null;
  return `https://www.modelscope.cn/skills/${m[1]}/${m[2].replace(/\.git$/i, '')}`;
}

function readSkillsUnderDir(skillsDir) {
  if (!fs.existsSync(skillsDir)) return [];
  const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
  const skills = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillDir = path.join(skillsDir, entry.name);
    const skillMd = path.join(skillDir, 'SKILL.md');
    if (!fs.existsSync(skillMd)) continue;
    let fm = {};
    try {
      fm = parseFrontmatter(fs.readFileSync(skillMd, 'utf8'));
    } catch {
      fm = {};
    }
    skills.push({
      name: fm.name || entry.name,
      dirName: entry.name,
      version: fm.version || null,
      description: fm.description || '',
      disableModelInvocation: fm['disable-model-invocation'] === 'true'
    });
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name));
}

export const CHUANBAN_ECOSYSTEM_PLUGIN_DIRS = new Set(['amark', 'guiyulou-antigravity-sidebar']);

export function isChuanbanEcosystemPluginDir(dirName) {
  const normalized = String(dirName || '').trim().toLowerCase();
  return Boolean(normalized && (normalized.startsWith('chuanban-') || CHUANBAN_ECOSYSTEM_PLUGIN_DIRS.has(normalized)));
}

export function scanPluginsOnDisk(configJson, pluginsDir = PLUGINS_DIR) {
  if (!fs.existsSync(pluginsDir)) return [];
  const configPlugins = configJson?.plugins && typeof configJson.plugins === 'object' ? configJson.plugins : {};
  const entries = fs.readdirSync(pluginsDir, { withFileTypes: true });
  const results = [];

  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const dir = entry.name;
    if (isChuanbanEcosystemPluginDir(dir)) continue;
    const fullPath = path.join(pluginsDir, dir);
    const manifest =
      safeReadJson(path.join(fullPath, 'plugin.json')) ||
      safeReadJson(path.join(fullPath, '.antigravity-plugin', 'plugin.json')) ||
      {};
    const skills = readSkillsUnderDir(path.join(fullPath, 'skills'));
    const hasSidecars = fs.existsSync(path.join(fullPath, 'sidecars'));
    const hasThemes = fs.existsSync(path.join(fullPath, 'themes'));
    const cfgEntry = configPlugins[dir] || {};
    const installedFrom = cfgEntry.installedFrom || null;
    const disabled =
      typeof cfgEntry.enabled === 'boolean' ? !cfgEntry.enabled : manifest.disabled === true;

    const repoUrl =
      extractGitHubRepoUrl(manifest.repository) ||
      extractGitHubRepoUrl(manifest.author) ||
      extractGitHubRepoUrl(manifest.homepage) ||
      extractModelScopeSkillUrl(manifest.repository) ||
      extractModelScopeSkillUrl(manifest.homepage);

    let category = 'external-plugin';
    let defaultUpdateMode = repoUrl ? 'auto-update' : 'untracked';
    let defaultAdapter = 'native-plugin';

    if (dir === 'extension-hub') {
      category = 'self';
      defaultUpdateMode = 'self';
    } else if (installedFrom?.marketplace && String(installedFrom.marketplace).startsWith('antigravity-plugins-')) {
      category = 'official';
      defaultUpdateMode = 'managed-official';
      defaultAdapter = 'marketplace';
    } else if (hasSidecars || hasThemes) {
      category = 'community-installer';
      defaultUpdateMode = repoUrl ? 'release-only' : 'untracked';
      defaultAdapter = 'external-release';
    }

    results.push({
      key: `plugin:${dir}`,
      kind: 'plugin',
      id: dir,
      dir,
      name: manifest.name || dir,
      displayName: manifest.displayName || manifest.display_name || manifest.name || dir,
      description: manifest.description || '',
      version: manifest.version || installedFrom?.version || null,
      path: fullPath,
      category,
      disabled,
      hasSidecars,
      hasThemes,
      installedFrom,
      repoUrl,
      defaultUpdateMode,
      defaultAdapter,
      skills,
      skillCount: skills.length
    });
  }

  return results;
}

function detectClientManagedSkill(fullPath, realPath) {
  const hasEgoMarker =
    fs.existsSync(path.join(fullPath, '.ego-managed-skill')) ||
    fs.existsSync(path.join(realPath, '.ego-managed-skill'));
  const underEgoPath = /[\\/](?:citro labs[\\/]ego lite|\.local[\\/]share[\\/]ego)(?:[\\/]|$)/i.test(realPath);
  if (hasEgoMarker || underEgoPath) {
    return {
      managedBy: 'ego lite',
      hint: '由 ego lite 客户端托管，可通过 ego-browser upgrade 更新'
    };
  }
  return null;
}

function scanStandaloneSkillsOnDisk(
  skillLock,
  globalSkillsDir = GLOBAL_SKILLS_DIR,
  agentsSkillsDir = AGENTS_SKILLS_DIR
) {
  const lockSkills = skillLock?.skills && typeof skillLock.skills === 'object' ? skillLock.skills : {};
  const map = new Map();

  const visitRoot = (rootDir, label) => {
    if (!fs.existsSync(rootDir)) return;
    const entries = fs.readdirSync(rootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(rootDir, entry.name);
      const skillMd = path.join(fullPath, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;

      let realPath = fullPath;
      try {
        realPath = fs.realpathSync(fullPath);
      } catch {
        realPath = fullPath;
      }

      const normKey = realPath.toLowerCase();
      let fm = {};
      try {
        fm = parseFrontmatter(fs.readFileSync(skillMd, 'utf8'));
      } catch {
        fm = {};
      }

      const lockEntry = lockSkills[entry.name] || null;
      const lockRepoUrl =
        lockEntry?.sourceType === 'github' ? extractGitHubRepoUrl(lockEntry.sourceUrl || `https://github.com/${lockEntry.source}`) : null;
      const clientManaged = detectClientManagedSkill(fullPath, realPath);

      if (!map.has(normKey)) {
        map.set(normKey, {
          key: `skill:${entry.name}`,
          kind: 'skill',
          id: entry.name,
          name: fm.name || entry.name,
          displayName: fm.name || entry.name,
          description: fm.description || '',
          version: fm.version || null,
          path: realPath,
          locations: [label],
          paths: [fullPath],
          category: 'standalone-skill',
          repoUrl: lockRepoUrl,
          subpath: lockEntry?.skillPath ? path.posix.dirname(String(lockEntry.skillPath).replace(/\\/g, '/')) : '',
          clientManaged,
          defaultUpdateMode: lockRepoUrl ? 'auto-update' : clientManaged ? 'client-managed' : 'untracked',
          defaultAdapter: 'single-skill',
          skills: [
            {
              name: fm.name || entry.name,
              dirName: entry.name,
              description: fm.description || '',
              disableModelInvocation: fm['disable-model-invocation'] === 'true'
            }
          ],
          skillCount: 1
        });
      } else {
        const existing = map.get(normKey);
        if (!existing.locations.includes(label)) {
          existing.locations.push(label);
        }
        existing.paths.push(fullPath);
        if (!existing.clientManaged && clientManaged) {
          existing.clientManaged = clientManaged;
          if (!existing.repoUrl) {
            existing.defaultUpdateMode = 'client-managed';
          }
        }
      }
    }
  };

  visitRoot(globalSkillsDir, '~/.gemini/config/skills');
  visitRoot(agentsSkillsDir, '~/.agents/skills');

  return Array.from(map.values()).sort((a, b) => a.id.localeCompare(b.id));
}

export function scanInventory(dataDir, opts = {}) {
  const configJson =
    opts.configJson !== undefined
      ? opts.configJson
      : safeReadJson(opts.configPath || CONFIG_JSON_PATH);
  const skillLock = safeReadJson(SKILL_LOCK_PATH);

  const diskPlugins = scanPluginsOnDisk(configJson, opts.pluginsDir || PLUGINS_DIR);
  const diskSkills = scanStandaloneSkillsOnDisk(
    skillLock,
    opts.globalSkillsDir || GLOBAL_SKILLS_DIR,
    opts.agentsSkillsDir || AGENTS_SKILLS_DIR
  );
  const registry = seedKnownItems(dataDir, diskPlugins);

  const merged = [];

  for (const item of [...diskPlugins, ...diskSkills]) {
    const reg = registry.items[item.key] || {};
    const repoUrl = reg.repoUrl !== undefined ? reg.repoUrl : item.repoUrl;
    const redskillSkills =
      reg.redskillSkills && typeof reg.redskillSkills === 'object' ? reg.redskillSkills : null;
    const skillSources =
      reg.skillSources && typeof reg.skillSources === 'object' ? reg.skillSources : null;
    const hasMultiSources = Boolean(skillSources && Object.keys(skillSources).length > 0);
    const sourceType =
      reg.sourceType ||
      (hasMultiSources
        ? 'multi-source'
        : repoUrl
          ? isModelScopeUrl(repoUrl)
            ? 'modelscope'
            : 'github'
          : redskillSkills
            ? 'redskill'
            : null);
    const hasUpstream = Boolean(
      repoUrl ||
        (sourceType === 'redskill' && redskillSkills && Object.keys(redskillSkills).length > 0) ||
        hasMultiSources
    );
    const isClientManaged = Boolean(!hasUpstream && item.clientManaged);
    const updateMode =
      reg.updateMode ||
      (item.category === 'official'
        ? 'managed-official'
        : item.category === 'self'
          ? 'self'
          : hasUpstream
            ? sourceType === 'redskill' || sourceType === 'multi-source' || sourceType === 'modelscope'
              ? 'auto-update'
              : item.defaultUpdateMode
            : isClientManaged
              ? 'client-managed'
              : 'untracked');
    const adapter = reg.adapter || item.defaultAdapter;
    const installedVersion = item.version || reg.installedVersion || null;
    const marketplacePlugins = Array.isArray(reg.marketplacePlugins) ? reg.marketplacePlugins : null;
    const subPluginBySkill = new Map();
    const entryKindBySkill = new Map();
    if (marketplacePlugins) {
      for (const sp of marketplacePlugins) {
        if (!sp || !sp.name) continue;
        for (const sName of sp.skills || []) {
          subPluginBySkill.set(sName, sp.name);
          entryKindBySkill.set(sName, 'skill');
        }
        for (const cName of sp.commands || []) {
          subPluginBySkill.set(cName, sp.name);
          entryKindBySkill.set(cName, 'command');
        }
      }
    }

    const annotatedSkills = (item.skills || []).map((s) => {
      const rs = redskillSkills?.[s.dirName] || redskillSkills?.[s.name] || null;
      const ms = skillSources?.[s.dirName] || skillSources?.[s.name] || null;
      const subPlugin = subPluginBySkill.get(s.dirName) || subPluginBySkill.get(s.name) || null;
      const entryKind = entryKindBySkill.get(s.dirName) || entryKindBySkill.get(s.name) || null;
      const mpExtra = subPlugin || entryKind ? { subPlugin, entryKind } : {};
      const msExtra = ms
        ? {
            skillSource: {
              sourceType: ms.sourceType || null,
              repoUrl: ms.repoUrl || null,
              branch: ms.branch || null,
              subpath: ms.subpath || '',
              installedVersion: ms.installedVersion || s.version || null,
              installedSha: ms.installedSha || null,
              latestVersion: ms.latestVersion || null,
              latestSha: ms.latestSha || null,
              latestUrl: ms.latestUrl || ms.repoUrl || null,
              status: ms.status || 'unknown',
              lastCheckedAt: ms.lastCheckedAt || null,
              lastError: ms.lastError || null
            }
          }
        : {};
      if (!rs && !ms && !subPlugin && !entryKind) return s;
      return {
        ...s,
        ...mpExtra,
        ...msExtra,
        ...(rs
          ? {
              installedVersion: rs.installedVersion || null,
              latestVersion: rs.latestVersion || null,
              updateStatus: rs.status || null
            }
          : ms
            ? {
                installedVersion: ms.installedVersion || s.version || null,
                latestVersion: ms.latestVersion || null,
                updateStatus: ms.status || null
              }
            : {})
      };
    });

    let status = reg.status || (hasUpstream ? 'unknown' : isClientManaged ? 'client-managed' : 'untracked');
    if (status === 'update-available' && installedVersion && reg.latestVersion) {
      const cmpLatest = compareSemverLoose(installedVersion, reg.latestVersion);
      const diskUpgraded = Boolean(
        item.version && reg.installedVersion && compareSemverLoose(item.version, reg.installedVersion) > 0
      );
      if (cmpLatest !== null && (cmpLatest > 0 || (cmpLatest === 0 && (diskUpgraded || !reg.installedSha)))) {
        status = 'up-to-date';
      }
    }

    merged.push({
      key: item.key,
      kind: item.kind,
      id: item.id,
      name: item.name,
      displayName: item.displayName,
      description: item.description,
      category: item.category,
      path: item.path,
      locations: item.locations || null,
      disabled: Boolean(item.disabled),
      hasSidecars: Boolean(item.hasSidecars),
      hasThemes: Boolean(item.hasThemes),
      installedFrom: item.installedFrom || null,
      sourceType,
      repoUrl: repoUrl || null,
      branch: reg.branch || 'main',
      subpath: reg.subpath !== undefined ? reg.subpath : item.subpath || '',
      redskillSkills,
      skillSources,
      marketplacePlugins,
      adapter,
      updateMode,
      managedBy: isClientManaged ? item.clientManaged.managedBy : null,
      managedHint: isClientManaged ? item.clientManaged.hint : null,
      installedVersion,
      installedSha: reg.installedSha || null,
      installedAt: reg.installedAt || null,
      lastCheckedAt: reg.lastCheckedAt || null,
      latestVersion: reg.latestVersion || null,
      latestSha: reg.latestSha || null,
      latestDate: reg.latestDate || null,
      latestSummary: reg.latestSummary || null,
      latestUrl: reg.latestUrl || repoUrl || null,
      status,
      lastError: reg.lastError || null,
      skills: annotatedSkills,
      skillCount: item.skillCount
    });
  }

  const categoryOrder = {
    'external-plugin': 0,
    'standalone-skill': 1,
    'community-installer': 2,
    'official': 3,
    'self': 4
  };
  merged.sort((a, b) => {
    const co = (categoryOrder[a.category] ?? 9) - (categoryOrder[b.category] ?? 9);
    if (co !== 0) return co;
    return a.displayName.localeCompare(b.displayName);
  });

  const externalItems = merged.filter((x) => x.category === 'external-plugin' || x.category === 'standalone-skill');
  const trackableItems = merged.filter(
    (x) =>
      (Boolean(x.repoUrl) ||
        (x.sourceType === 'redskill' && x.redskillSkills && Object.keys(x.redskillSkills).length > 0) ||
        Boolean(x.skillSources && Object.keys(x.skillSources).length > 0)) &&
      x.category !== 'official' &&
      x.category !== 'self'
  );
  const updatesAvailable = trackableItems.filter((x) => x.status === 'update-available').length;
  const checkErrors = trackableItems.filter((x) => x.status === 'error').length;

  const plugins = merged.filter((x) => x.kind === 'plugin');
  const standaloneSkills = merged.filter((x) => x.kind === 'skill');
  const enabledPlugins = plugins.filter((x) => !x.disabled);
  const externalPlugins = plugins.filter((x) => x.category === 'external-plugin');
  const enabledExternalPlugins = externalPlugins.filter((x) => !x.disabled);

  let pluginContextSkills = 0;
  let pluginCommandSkills = 0;
  for (const p of enabledPlugins) {
    for (const s of p.skills || []) {
      if (s.disableModelInvocation) pluginCommandSkills += 1;
      else pluginContextSkills += 1;
    }
  }

  let standaloneContextSkills = 0;
  let standaloneCommandSkills = 0;
  for (const sItem of standaloneSkills) {
    for (const s of sItem.skills || []) {
      if (s.disableModelInvocation) standaloneCommandSkills += 1;
      else standaloneContextSkills += 1;
    }
  }

  const activeContextSkills = pluginContextSkills + standaloneContextSkills;
  const activeCommandSkills = pluginCommandSkills + standaloneCommandSkills;
  const warnThreshold = 60;
  const overThreshold = 100;
  const budgetLevel =
    activeContextSkills > overThreshold
      ? 'over'
      : activeContextSkills > warnThreshold
        ? 'warn'
        : 'ok';

  return {
    summary: {
      totalCount: merged.length,
      externalPluginCount: externalPlugins.length,
      standaloneSkillCount: standaloneSkills.length,
      communityAndOfficialCount: merged.filter((x) => x.category === 'community-installer' || x.category === 'official' || x.category === 'self').length,
      externalTotalCount: externalItems.length,
      trackableCount: trackableItems.length,
      updatesAvailable,
      checkErrors,
      budget: {
        enabledPluginCount: enabledPlugins.length,
        totalPluginCount: plugins.length,
        enabledExternalPluginCount: enabledExternalPlugins.length,
        externalPluginCount: externalPlugins.length,
        pluginContextSkills,
        standaloneContextSkills,
        activeContextSkills,
        activeCommandSkills,
        warnThreshold,
        overThreshold,
        budgetLevel
      }
    },
    lastCheckAllAt: registry.lastCheckAllAt || null,
    items: merged
  };
}
