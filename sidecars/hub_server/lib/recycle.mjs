import fs from 'node:fs';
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

  const psScript = isDir
    ? `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:TARGET_RECYCLE_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')`
    : `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:TARGET_RECYCLE_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')`;

  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
    {
      timeout: 30000,
      env: { TARGET_RECYCLE_PATH: targetPath }
    }
  );

  if (fs.existsSync(targetPath)) {
    throw new Error(`Failed to move path to Recycle Bin: ${targetPath}`);
  }
  return { moved: true, path: targetPath };
}
