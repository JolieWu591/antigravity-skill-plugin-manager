import fs from 'node:fs';
import path from 'node:path';

export const REGISTRY_VERSION = 1;

export function getRegistryPath(dataDir) {
  return path.join(dataDir, 'registry.json');
}

export function loadRegistry(dataDir) {
  const regPath = getRegistryPath(dataDir);
  try {
    if (fs.existsSync(regPath)) {
      const raw = fs.readFileSync(regPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        return {
          version: parsed.version || REGISTRY_VERSION,
          lastCheckAllAt: parsed.lastCheckAllAt || null,
          presets: Array.isArray(parsed.presets) ? parsed.presets : [],
          items: parsed.items && typeof parsed.items === 'object' ? parsed.items : {}
        };
      }
    }
  } catch {
    // Fall back to fresh registry on corrupt file
  }
  return {
    version: REGISTRY_VERSION,
    lastCheckAllAt: null,
    presets: [],
    items: {}
  };
}

export function saveRegistry(dataDir, registry) {
  fs.mkdirSync(dataDir, { recursive: true });
  const regPath = getRegistryPath(dataDir);
  const tmpPath = `${regPath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(
    {
      version: REGISTRY_VERSION,
      lastCheckAllAt: registry.lastCheckAllAt || null,
      presets: Array.isArray(registry.presets) ? registry.presets : [],
      items: registry.items || {}
    },
    null,
    2
  );
  fs.writeFileSync(tmpPath, `${payload}\n`, 'utf8');
  fs.renameSync(tmpPath, regPath);
  return registry;
}

export function upsertRegistryItem(dataDir, key, patch) {
  const reg = loadRegistry(dataDir);
  const existing = reg.items[key] || { key };
  reg.items[key] = {
    ...existing,
    ...patch,
    key
  };
  saveRegistry(dataDir, reg);
  return reg.items[key];
}

export function seedKnownItems(dataDir, discoveredPlugins = []) {
  const reg = loadRegistry(dataDir);
  let changed = false;

  for (const plugin of discoveredPlugins) {
    const key = `plugin:${plugin.dir}`;
    if (plugin.dir === 'mattpocock-skills' && !reg.items[key]) {
      const diskVer = plugin.version || '1.3.2';
      reg.items[key] = {
        key,
        kind: 'plugin',
        id: 'mattpocock-skills',
        repoUrl: 'https://github.com/mattpocock/skills',
        branch: 'main',
        subpath: '',
        adapter: 'claude-plugin',
        updateMode: 'auto-update',
        installedVersion: diskVer,
        installedSha: diskVer === '1.3.2' ? '793bb19' : null,
        installedAt: null,
        lastCheckedAt: null,
        latestVersion: null,
        latestSha: null,
        latestDate: null,
        latestSummary: null,
        latestUrl: 'https://github.com/mattpocock/skills',
        status: 'unknown',
        lastError: null
      };
      changed = true;
    }
  }

  if (changed) {
    saveRegistry(dataDir, reg);
  }
  return reg;
}
