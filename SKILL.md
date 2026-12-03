---
name: antigravity-skill-plugin-manager
description: Install, update, validate, or safely uninstall the antigravity-skill-plugin-manager native Antigravity plugin (installed directory name: extension-hub) on Windows.
---

# Agent Deployment Contract: `antigravity-skill-plugin-manager`

## Scope & Prerequisites
- Target OS: **Windows** (v1.0 native support; macOS/Linux trash & binary lookup pending).
- Target install directory: `~/.gemini/config/plugins/extension-hub` (MUST remain `extension-hub` to match `plugin.json` `name` and `sidecar_data/extension-hub`).
- Runtime: Node.js `>= 22.0.0`, Git on `PATH`, Antigravity CLI (`agy.exe`) recommended for `plugin validate`.

## Safety Boundaries
- NEVER hand-edit `~/.gemini/config/config.json`.
- NEVER use permanent deletion (`rm`, `del`, `Remove-Item`); `install.mjs` uses Windows Recycle Bin automatically.
- NEVER copy `tests/`, `.git/`, `install.mjs`, or `package.json` into `~/.gemini/config/plugins/extension-hub` (`install.mjs` deploys only `RUNTIME_ENTRIES`).

## Install or Update
1. Clone `https://github.com/JolieWu591/antigravity-skill-plugin-manager.git` (or pull latest).
2. Run:
   ```powershell
   node install.mjs install --json
   ```
3. Verify the JSON output shows `"ok": true` and `"validated": true` (when `agy.exe` is present).
4. Provide the user with `[扩展与技能管理器](customization://extension-hub)` (using the directory name `extension-hub`).

## Clean Uninstall
```powershell
node install.mjs uninstall --json
```
Moves `~/.gemini/config/plugins/extension-hub` safely to the Windows Recycle Bin while preserving user `sidecar_data`.
