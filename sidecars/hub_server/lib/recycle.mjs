import fs from 'node:fs';
import os from 'node:os';
import { execFileAsync } from './paths.mjs';

/**
 * Moves an existing file or directory to the Windows Recycle Bin.
 * Never performs permanent deletion (no rm / Remove-Item / fs.rmSync).
 */
export async function moveToRecycleBin(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) {
    return { moved: false, reason: 'not-found' };
  }
  const stat = fs.lstatSync(targetPath);
  const isDir = stat.isDirectory() && !stat.isSymbolicLink();

  const utf8Prefix =
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;';
  const psScript = isDir
    ? `${utf8Prefix} Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:TARGET_RECYCLE_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')`
    : `${utf8Prefix} Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:TARGET_RECYCLE_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')`;

  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    {
      timeout: 30000,
      cwd: os.tmpdir(),
      env: { TARGET_RECYCLE_PATH: targetPath }
    }
  );

  if (fs.existsSync(targetPath)) {
    throw new Error(`Failed to move path to Recycle Bin: ${targetPath}`);
  }
  return { moved: true, path: targetPath };
}
