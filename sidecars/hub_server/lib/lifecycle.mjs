import { execFileAsync, resolveAgyExe } from './paths.mjs';
import { loadRegistry, saveRegistry } from './registry.mjs';
import { scanInventory } from './scanner.mjs';

export const SELF_PLUGIN_ID = 'extension-hub';
const HEAVY_PACK_THRESHOLD = 20;

let lifecycleQueue = Promise.resolve();

function enqueueLifecycleOp(fn) {
  const run = lifecycleQueue.then(fn, fn);
  lifecycleQueue = run.catch(() => {});
  return run;
}

async function defaultRunAgy(args) {
  const agyExe = resolveAgyExe();
  if (!agyExe) {
    throw new Error('未找到 agy.exe，无法执行插件启停命令');
  }
  return execFileAsync(agyExe, args, { timeout: 30000 });
}

function assertSafePluginId(pluginId) {
  const id = String(pluginId || '').trim();
  if (!id || id.includes('/') || id.includes('\\') || id.includes('..') || !/^[A-Za-z0-9._-]+$/.test(id)) {
    throw new Error(`非法的插件目录名: ${pluginId}`);
  }
  return id;
}

function countContextSkills(item) {
  let count = 0;
  for (const s of item.skills || []) {
    if (!s.disableModelInvocation) count += 1;
  }
  return count;
}

function computePresetDerived(states, externalPlugins, baseNonExternalContextSkills) {
  let enabledCount = 0;
  let disabledCount = 0;
  let externalContextSkills = 0;
  let isActive = externalPlugins.length > 0;

  for (const p of externalPlugins) {
    const targetEnabled = states[p.id] !== undefined ? Boolean(states[p.id]) : !p.disabled;
    if (targetEnabled) {
      enabledCount += 1;
      externalContextSkills += countContextSkills(p);
    } else {
      disabledCount += 1;
    }
    if (Boolean(!p.disabled) !== targetEnabled) {
      isActive = false;
    }
  }

  return {
    enabledCount,
    disabledCount,
    estimatedContextSkills: baseNonExternalContextSkills + externalContextSkills,
    isActive
  };
}

function buildBuiltinPresets(externalPlugins) {
  const lightMap = {};
  const allOnMap = {};
  const allOffMap = {};
  let hasPmSkills = false;
  let hasMarketingSkills = false;

  for (const p of externalPlugins) {
    const ctxCount = countContextSkills(p);
    lightMap[p.id] = ctxCount < HEAVY_PACK_THRESHOLD;
    allOnMap[p.id] = true;
    allOffMap[p.id] = false;
    if (p.id === 'pm-skills') hasPmSkills = true;
    if (p.id === 'marketing-skills') hasMarketingSkills = true;
  }

  const list = [
    {
      id: 'builtin:daily-light',
      name: '日常轻量',
      description: '关闭 ≥20 个 Skill 的重型垂直包，保留轻量工具与日常开发技能',
      builtin: true,
      states: lightMap
    }
  ];

  if (hasPmSkills) {
    const pmMap = { ...lightMap, 'pm-skills': true };
    if (hasMarketingSkills) pmMap['marketing-skills'] = false;
    list.push({
      id: 'builtin:pm',
      name: '产品规划',
      description: '开启 PM Skills 与轻量插件，关闭其他重型垂直包',
      builtin: true,
      states: pmMap
    });
  }

  if (hasMarketingSkills) {
    const mktMap = { ...lightMap, 'marketing-skills': true };
    if (hasPmSkills) mktMap['pm-skills'] = false;
    list.push({
      id: 'builtin:marketing',
      name: '营销增长',
      description: '开启 Marketing Skills 与轻量插件，关闭其他重型垂直包',
      builtin: true,
      states: mktMap
    });
  }

  list.push(
    {
      id: 'builtin:all-on',
      name: '外部全开',
      description: '启用全部外部插件（可能触发上下文裁切）',
      builtin: true,
      states: allOnMap
    },
    {
      id: 'builtin:all-off',
      name: '外部休眠',
      description: '停用全部外部插件，仅保留官方/社区插件与独立 Skill',
      builtin: true,
      states: allOffMap
    }
  );

  return list;
}

export function listPresets(dataDir, inventory = null, opts = {}) {
  const inv = inventory || scanInventory(dataDir, opts.scanOpts);
  const externalPlugins = (inv.items || []).filter(
    (item) => item.kind === 'plugin' && item.category === 'external-plugin'
  );
  const nonExternalActiveContextSkills =
    (inv.summary?.budget?.activeContextSkills ?? 0) -
    externalPlugins.filter((p) => !p.disabled).reduce((sum, p) => sum + countContextSkills(p), 0);

  const builtins = buildBuiltinPresets(externalPlugins);
  const reg = loadRegistry(dataDir);
  const customList = Array.isArray(reg.presets) ? reg.presets : [];

  const normalizedCustom = customList
    .filter((p) => p && typeof p.id === 'string' && p.id.startsWith('custom:') && p.name)
    .map((p) => {
      const states = {};
      for (const ext of externalPlugins) {
        states[ext.id] =
          p.states && typeof p.states === 'object' && typeof p.states[ext.id] === 'boolean'
            ? p.states[ext.id]
            : !ext.disabled;
      }
      return {
        id: p.id,
        name: String(p.name),
        description: String(p.description || ''),
        builtin: false,
        createdAt: p.createdAt || null,
        states
      };
    });

  return [...builtins, ...normalizedCustom].map((preset) => ({
    ...preset,
    ...computePresetDerived(preset.states, externalPlugins, Math.max(0, nonExternalActiveContextSkills))
  }));
}

export async function togglePluginState(dataDir, pluginId, enabled, opts = {}) {
  const id = assertSafePluginId(pluginId);
  if (typeof enabled !== 'boolean') {
    throw new Error('enabled 参数必须为布尔值');
  }
  if (id === SELF_PLUGIN_ID && !enabled) {
    throw new Error('扩展中心自身受保护，不允许在此停用');
  }

  const runAgy = opts.runAgy || defaultRunAgy;
  const invBefore = scanInventory(dataDir, opts.scanOpts);
  const target = (invBefore.items || []).find((i) => i.kind === 'plugin' && i.id === id);
  if (!target) {
    throw new Error(`未找到插件: ${id}`);
  }

  await enqueueLifecycleOp(() => runAgy(['plugin', enabled ? 'enable' : 'disable', id]));

  const inventory = scanInventory(dataDir, opts.scanOpts);
  return {
    ok: true,
    id,
    enabled,
    inventory,
    presets: listPresets(dataDir, inventory, opts)
  };
}

export function saveCustomPreset(dataDir, input = {}, opts = {}) {
  const name = String(input?.name || '').trim();
  if (!name || name.length > 32) {
    throw new Error('预设名称不能为空且不超过 32 个字符');
  }
  const description = String(input?.description || '').trim().slice(0, 120);

  const inv = scanInventory(dataDir, opts.scanOpts);
  const externalPlugins = (inv.items || []).filter(
    (item) => item.kind === 'plugin' && item.category === 'external-plugin'
  );

  const states = {};
  const inputStates = input?.states && typeof input.states === 'object' ? input.states : null;
  for (const ext of externalPlugins) {
    states[ext.id] =
      inputStates && typeof inputStates[ext.id] === 'boolean' ? inputStates[ext.id] : !ext.disabled;
  }

  const reg = loadRegistry(dataDir);
  const existingPresets = Array.isArray(reg.presets) ? [...reg.presets] : [];
  const rawSlug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 20);
  const requestedId = typeof input?.id === 'string' && input.id.startsWith('custom:') ? input.id.trim() : '';
  const presetId = requestedId || `custom:${rawSlug || 'preset'}-${Date.now()}`;

  const record = {
    id: presetId,
    name,
    description,
    states,
    createdAt: new Date().toISOString()
  };

  const idx = existingPresets.findIndex((p) => p?.id === presetId);
  if (idx >= 0) {
    existingPresets[idx] = { ...existingPresets[idx], ...record };
  } else {
    existingPresets.push(record);
  }
  reg.presets = existingPresets;
  saveRegistry(dataDir, reg);

  const presets = listPresets(dataDir, inv, opts);
  const preset = presets.find((p) => p.id === presetId) || record;
  return { ok: true, preset, presets };
}

export function deleteCustomPreset(dataDir, presetId, opts = {}) {
  const id = String(presetId || '').trim();
  if (!id) {
    throw new Error('缺少 presetId 参数');
  }
  if (id.startsWith('builtin:')) {
    throw new Error('内置场景预设不允许删除');
  }

  const reg = loadRegistry(dataDir);
  const existingPresets = Array.isArray(reg.presets) ? reg.presets : [];
  const nextPresets = existingPresets.filter((p) => p?.id !== id);
  if (nextPresets.length === existingPresets.length) {
    throw new Error(`未找到自定义预设: ${id}`);
  }
  reg.presets = nextPresets;
  saveRegistry(dataDir, reg);

  const inv = scanInventory(dataDir, opts.scanOpts);
  return {
    ok: true,
    deletedId: id,
    presets: listPresets(dataDir, inv, opts)
  };
}

export async function applyPreset(dataDir, presetId, opts = {}) {
  const id = String(presetId || '').trim();
  if (!id) {
    throw new Error('缺少 presetId 参数');
  }

  const runAgy = opts.runAgy || defaultRunAgy;
  const invBefore = scanInventory(dataDir, opts.scanOpts);
  const allPresets = listPresets(dataDir, invBefore, opts);
  const targetPreset = allPresets.find((p) => p.id === id);
  if (!targetPreset) {
    throw new Error(`未找到场景预设: ${id}`);
  }

  const externalPlugins = (invBefore.items || []).filter(
    (item) => item.kind === 'plugin' && item.category === 'external-plugin'
  );
  const diffs = [];
  for (const ext of externalPlugins) {
    const targetEnabled = targetPreset.states[ext.id];
    if (typeof targetEnabled !== 'boolean') continue;
    const currentlyEnabled = !ext.disabled;
    if (currentlyEnabled !== targetEnabled) {
      diffs.push({ id: ext.id, displayName: ext.displayName, enabled: targetEnabled });
    }
  }

  const changed = [];
  for (const diff of diffs) {
    await enqueueLifecycleOp(() =>
      runAgy(['plugin', diff.enabled ? 'enable' : 'disable', diff.id])
    );
    changed.push(diff);
  }

  const inventory = scanInventory(dataDir, opts.scanOpts);
  const presets = listPresets(dataDir, inventory, opts);
  return {
    ok: true,
    presetId: targetPreset.id,
    presetName: targetPreset.name,
    changed,
    unchangedCount: externalPlugins.length - changed.length,
    inventory,
    presets
  };
}
