import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, mkdir } from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

// Keep the application directory and grant files out of the executable search path.
export async function registerCliPath(data: string, home: string) {
  const bin = path.join(data, 'Integrations', 'bin');
  if (!path.isAbsolute(bin) || bin.includes(path.delimiter) || /[\r\n]/.test(bin))
    throw Error('Invalid CLI directory');
  if (process.platform === 'win32') {
    const executable = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    // Read the raw user value, preserving %VARIABLE% references and the registry type.
    const script = [
      "$ErrorActionPreference='Stop'",
      "$envKey=[Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')",
      'try {',
      "$p=$envKey.GetValue('Path','','DoNotExpandEnvironmentNames')",
      '$bin=$env:NCF_CLI_BIN',
      "foreach($part in $p.Split(';')){ if([Environment]::ExpandEnvironmentVariables($part.Trim().Trim([char]34)).TrimEnd('\\') -eq $bin){exit 0} }",
      "$kind=if($envKey.GetValueNames() -contains 'Path'){$envKey.GetValueKind('Path')}else{'ExpandString'}",
      "if($p -and !$p.EndsWith(';')){$p+=';'}",
      "$envKey.SetValue('Path',$p+$bin,$kind)",
      '} finally {$envKey.Close()}',
      'Add-Type -Namespace NCF -Name EnvironmentUpdate -MemberDefinition \'[System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr h, uint m, System.IntPtr w, string l, uint f, uint t, out System.IntPtr r);\'',
      '$result=[IntPtr]::Zero',
      "[void][NCF.EnvironmentUpdate]::SendMessageTimeout([IntPtr]65535,26,[IntPtr]::Zero,'Environment',2,2000,[ref]$result)",
    ].join('\n');
    await promisify(execFile)(executable, ['-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, NCF_CLI_BIN: bin },
      windowsHide: true,
      timeout: 15000,
    });
  } else {
    const shell = path.basename(userInfo().shell || process.env.SHELL || 'sh');
    await registerShellPath(home, bin, shell, process.env);
  }
}

export async function registerShellPath(
  home: string,
  bin: string,
  shell: string,
  env: NodeJS.ProcessEnv,
) {
  if (!path.isAbsolute(bin) || /[\r\n:]/.test(bin)) throw Error('Invalid CLI directory');
  const fish = shell === 'fish';
  const profiles: string[] = [];
  if (shell === 'zsh') {
    const root = env.ZDOTDIR || home;
    profiles.push(path.join(root, '.zprofile'), path.join(root, '.zshrc'));
  } else if (fish) {
    const dir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'fish', 'conf.d');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    profiles.push(path.join(dir, 'ncfai.fish'));
  } else {
    let login = '.profile';
    if (shell === 'bash') {
      profiles.push(path.join(home, '.bashrc'));
      for (const name of ['.bash_profile', '.bash_login']) {
        if (await lstat(path.join(home, name)).catch(() => undefined)) {
          login = name;
          break;
        }
      }
    }
    profiles.push(path.join(home, login));
  }
  const quote = "'" + bin.replaceAll("'", "'\\''") + "'";
  const line = fish
    ? 'contains -- ' + quote + ' $PATH; or set -gx PATH $PATH ' + quote
    : 'case ":${PATH-}:" in *:' +
      quote +
      ':*) ;; *) export PATH="${PATH:+$PATH:}"' +
      quote +
      ' ;; esac';
  for (const file of profiles) {
    if (!path.isAbsolute(file)) throw Error('Invalid shell path');
    const fd = await open(
      file,
      constants.O_RDWR |
        constants.O_APPEND |
        constants.O_CREAT |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK,
      0o600,
    );
    try {
      const info = await fd.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.uid !== process.getuid?.() ||
        info.size > 1024 * 1024
      )
        throw Error('Unsafe shell profile');
      const body = await fd.readFile('utf8');
      if (body.split('\n').includes(line)) continue;
      await fd.appendFile('\n# NCF Agent Interconnect CLI\n' + line + '\n');
    } finally {
      await fd.close();
    }
  }
}
