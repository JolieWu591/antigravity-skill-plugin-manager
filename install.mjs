#!/usr/bin/env node
import { existsSync, cpSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncDirectoryInPlace } from './sidecars/hub_server/lib/installer.mjs';
import { execFileAsync, resolveAgyExe } from './sidecars/hub_server/lib/paths.mjs';
import { moveToRecycleBin } from './sidecars/hub_server/lib/recycle.mjs';

export const PACKAGE_VERSION = '1.0.2';
export const PLUGIN_DIR_NAME = 'extension-hub';
export const RUNTIME_ENTRIES = ['plugin.json', 'README.md', 'LICENSE', 'assets', 'sidecars'];

const REPO_ROOT = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGINS_DIR = join(homedir(), '.gemini', 'config', 'plugins');
const DEFAULT_TARGET_DIR = join(DEFAULT_PLUGINS_DIR, PLUGIN_DIR_NAME);

function isThemePatchInstalled() {
  const cfgPath = join(homedir(), '.gemini', 'antigravity', 'theme-patch', 'user', 'config.json');
  if (!existsSync(cfgPath)) return false;
  try {
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
    return cfg?.enabled !== false;
  } catch {
    return true;
  }
}

function readInstalledManifest(targetDir) {
  const manifestPath = join(targetDir, 'plugin.json');
  if (!existsSync(manifestPath)) return null;
  try {
    return JSON.parse(readFileSync(manifestPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

async function validateWithAgy(pluginDir) {
  const agyExe = resolveAgyExe();
  if (!agyExe) {
    return { ran: false, passed: null, output: 'agy CLI not found; skipped validation' };
  }
  try {
    const { stdout, stderr } = await execFileAsync(agyExe, ['plugin', 'validate', pluginDir], {
      timeout: 30000,
    });
    return { ran: true, passed: true, output: String(stdout || stderr || '').trim() };
  } catch (err) {
    return {
      ran: true,
      passed: false,
      output: String(err?.stderr || err?.stdout || err?.message || err).trim(),
    };
  }
}

export async function getPluginStatus({ targetDir = DEFAULT_TARGET_DIR, skipValidate = false } = {}) {
  const resolvedTarget = resolve(targetDir);
  const manifest = readInstalledManifest(resolvedTarget);
  const sidecarJsonPath = join(resolvedTarget, 'sidecars', 'hub_server', 'sidecar.json');
  const installed = Boolean(manifest && existsSync(sidecarJsonPath));
  const validation = installed && !skipValidate ? await validateWithAgy(resolvedTarget) : null;

  return {
    ok: true,
    action: 'status',
    packageVersion: PACKAGE_VERSION,
    platformSupported: process.platform === 'win32',
    installed,
    targetDir: resolvedTarget,
    pluginName: manifest?.name || null,
    displayName: manifest?.displayName || manifest?.display_name || null,
    installedVersion: manifest?.version || null,
    sidecarPresent: existsSync(sidecarJsonPath),
    validated: validation ? validation.passed : null,
    validationOutput: validation ? validation.output : null,
    themePatchDetected: isThemePatchInstalled(),
    customizationLink: `customization://${PLUGIN_DIR_NAME}`,
  };
}

export async function installPlugin({ targetDir = DEFAULT_TARGET_DIR, skipValidate = false } = {}) {
  const resolvedTarget = resolve(targetDir);
  const parentDir = dirname(resolvedTarget);
  mkdirSync(parentDir, { recursive: true });

  for (const entry of RUNTIME_ENTRIES) {
    const src = join(REPO_ROOT, entry);
    if (!existsSync(src)) {
      throw new Error(`Missing required runtime entry in repository: ${entry}`);
    }
  }

  const stagingDir = join(tmpdir(), `ext-hub-staging-${process.pid}-${Date.now()}`);
  mkdirSync(stagingDir, { recursive: true });

  try {
    for (const entry of RUNTIME_ENTRIES) {
      cpSync(join(REPO_ROOT, entry), join(stagingDir, entry), {
        recursive: true,
        force: true,
      });
    }

    const validation = skipValidate
      ? { ran: false, passed: null, output: 'Validation skipped' }
      : await validateWithAgy(stagingDir);
    if (validation.ran && validation.passed === false) {
      throw new Error(`agy plugin validate failed: ${validation.output}`);
    }

    let backedUpToRecycleBin = false;
    let inPlaceFallback = false;
    let recycledDirectly = false;
    if (existsSync(resolvedTarget)) {
      try {
        const rec = await moveToRecycleBin(resolvedTarget);
        backedUpToRecycleBin = Boolean(rec?.moved);
        recycledDirectly = backedUpToRecycleBin;
      } catch {
        // Antigravity may hold an active directory handle on the live plugin folder on Windows.
        // Back up a full snapshot to the Recycle Bin, then overwrite files in place.
        const backupDir = join(tmpdir(), `ext-hub-backup-${process.pid}-${Date.now()}`);
        cpSync(resolvedTarget, backupDir, { recursive: true, force: true });
        const recBak = await moveToRecycleBin(backupDir);
        backedUpToRecycleBin = Boolean(recBak?.moved);
        inPlaceFallback = true;
      }
    }

    if (recycledDirectly || !existsSync(resolvedTarget)) {
      try {
        renameSync(stagingDir, resolvedTarget);
      } catch {
        cpSync(stagingDir, resolvedTarget, { recursive: true, force: true });
        await moveToRecycleBin(stagingDir).catch(() => {});
        inPlaceFallback = true;
      }
    } else {
      await syncDirectoryInPlace(stagingDir, resolvedTarget);
      await moveToRecycleBin(stagingDir).catch(() => {});
    }

    const manifest = readInstalledManifest(resolvedTarget);
    return {
      ok: true,
      action: 'install',
      version: manifest?.version || PACKAGE_VERSION,
      platformSupported: process.platform === 'win32',
      targetDir: resolvedTarget,
      validated: validation.passed,
      validationRan: validation.ran,
      backedUpToRecycleBin,
      inPlaceFallback,
      themePatchDetected: isThemePatchInstalled(),
      customizationLink: `customization://${PLUGIN_DIR_NAME}`,
    };
  } catch (err) {
    if (existsSync(stagingDir)) {
      await moveToRecycleBin(stagingDir).catch(() => {});
    }
    throw err;
  }
}

export async function uninstallPlugin({ targetDir = DEFAULT_TARGET_DIR } = {}) {
  const resolvedTarget = resolve(targetDir);
  if (!existsSync(resolvedTarget)) {
    return {
      ok: true,
      action: 'uninstall',
      targetDir: resolvedTarget,
      movedToRecycleBin: false,
      reason: 'not-installed',
    };
  }
  const rec = await moveToRecycleBin(resolvedTarget);
  return {
    ok: true,
    action: 'uninstall',
    targetDir: resolvedTarget,
    movedToRecycleBin: Boolean(rec?.moved),
    note: 'Plugin directory moved to Windows Recycle Bin; sidecar_data and config.json untouched.',
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let cmd = 'status';
  let targetDir = DEFAULT_TARGET_DIR;
  let json = false;
  let skipValidate = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === 'install' || a === 'uninstall' || a === 'status') cmd = a;
    else if (a === '--json') json = true;
    else if (a === '--skip-validate') skipValidate = true;
    else if (a === '--target-dir' && args[i + 1]) targetDir = resolve(args[++i]);
  }
  return { cmd, targetDir, json, skipValidate };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const { cmd, targetDir, json, skipValidate } = parseArgs(process.argv);
  try {
    const result =
      cmd === 'install'
        ? await installPlugin({ targetDir, skipValidate })
        : cmd === 'uninstall'
          ? await uninstallPlugin({ targetDir })
          : await getPluginStatus({ targetDir, skipValidate });
    console.log(JSON.stringify(result, null, json ? 2 : 2));
  } catch (err) {
    console.error(JSON.stringify({ ok: false, action: cmd, error: String(err?.message || err) }, null, 2));
    process.exit(1);
  }
}
