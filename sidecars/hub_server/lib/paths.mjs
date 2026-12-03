import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const HOME = os.homedir();
export const GEMINI_CONFIG_DIR = path.join(HOME, '.gemini', 'config');
export const PLUGINS_DIR = path.join(GEMINI_CONFIG_DIR, 'plugins');
export const GLOBAL_SKILLS_DIR = path.join(GEMINI_CONFIG_DIR, 'skills');
export const AGENTS_DIR = path.join(HOME, '.agents');
export const AGENTS_SKILLS_DIR = path.join(AGENTS_DIR, 'skills');
export const SKILL_LOCK_PATH = path.join(AGENTS_DIR, '.skill-lock.json');
export const CONFIG_JSON_PATH = path.join(GEMINI_CONFIG_DIR, 'config.json');

export function resolveDataDir(overrideDir) {
  if (overrideDir) {
    return path.resolve(overrideDir);
  }
  const fromEnv = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (fromEnv && fromEnv.trim()) {
    return path.resolve(fromEnv.trim());
  }
  return path.join(
    HOME,
    '.gemini',
    'antigravity',
    'sidecar_data',
    'extension-hub',
    'hub_server',
    'data'
  );
}

function findExecutableOnPath(names, fallbacks = []) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  for (const fb of fallbacks) {
    if (fb && fs.existsSync(fb)) {
      return fb;
    }
  }
  return null;
}

export function resolveAgyExe() {
  const localAppData = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
  const direct = path.join(localAppData, 'agy', 'bin', 'agy.exe');
  if (fs.existsSync(direct)) {
    return direct;
  }
  return findExecutableOnPath(['agy.exe'], [direct]);
}

export function resolveGitExe() {
  return (
    findExecutableOnPath(
      ['git.exe', 'git'],
      [
        path.join(HOME, 'scoop', 'shims', 'git.exe'),
        'C:\\Program Files\\Git\\cmd\\git.exe',
        'C:\\Program Files\\Git\\bin\\git.exe'
      ]
    ) || 'git'
  );
}

export function resolveGhExe() {
  return findExecutableOnPath(
    ['gh.exe', 'gh'],
    [
      path.join(HOME, 'scoop', 'shims', 'gh.exe'),
      'C:\\Program Files\\GitHub CLI\\gh.exe'
    ]
  );
}

export function execFileAsync(file, args = [], opts = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      {
        windowsHide: true,
        timeout: opts.timeout ?? 60000,
        maxBuffer: opts.maxBuffer ?? 10 * 1024 * 1024,
        cwd: opts.cwd,
        env: opts.env ? { ...process.env, ...opts.env } : process.env
      },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      }
    );
    if (opts.input !== undefined && child.stdin) {
      child.stdin.end(opts.input);
    }
  });
}
