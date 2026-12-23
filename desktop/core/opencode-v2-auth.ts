import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import type { OpenCodeV2SetupTarget } from '../shared/mcp-setup.js';
import { parseOpenCodeV2Provision, type OpenCodeV2Provision } from './opencode-v2-protocol.js';

const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
// Process-local invalidation only; credentials and delivery state never enter this signal.
const publications = new EventEmitter();
// Setup and the running node use different auth instances for the same directory.
const publishers = new Set<string>();
const filename = z.string().min(1).max(8192).refine(path.isAbsolute);
export const openCodeV2TargetSchema = z
  .object({
    major: z.literal(2),
    installationId: z.string().min(1).max(512).nullable(),
    installationPath: filename.nullable(),
    profilePath: filename,
    configurationPath: filename,
  })
  .strict();
const rowSchema = z
  .object({
    targetId: z.uuid(),
    generation: z.uuid(),
    previousAssetGeneration: z.uuid().optional(),
    selected: openCodeV2TargetSchema,
    credentialVerifier: z.string().regex(/^[a-f0-9]{64}$/),
    configurationHash: z.string().regex(/^[a-f0-9]{64}$/),
    descriptorHash: z.string().regex(/^[a-f0-9]{64}$/),
    assetHash: z.string().regex(/^[a-f0-9]{64}$/),
    stagedAssetHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
const registrySchema = z
  .object({ version: z.literal(1), targets: z.array(rowSchema).max(128) })
  .strict();
type Registry = z.infer<typeof registrySchema>;
export type OpenCodeV2AuthRow = z.infer<typeof rowSchema>;
export interface OpenCodeV2PrivateFiles {
  available?: () => Promise<boolean>;
  protect(filename: string, directory: boolean): Promise<void>;
  verify(filename: string, directory: boolean): Promise<void>;
}

// Fixed OS operation. The only input is an own, validated path passed as data.
// FileSystemSecurity and SetAccessControl use the Windows ACL APIs without a provider lookup.
// Use this PowerShell installation's modules even when launched from PowerShell 7.
const windowsAcl = String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$env:PSModulePath=[IO.Path]::Combine($PSHOME,'Modules')
$p=$env:NCF_PRIVATE_PATH
$item=Get-Item -LiteralPath $p -Force
if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
$directory=$env:NCF_PRIVATE_DIRECTORY -eq '1'
if ($item.PSIsContainer -ne $directory) { throw 'type' }
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$principals=@($sid.Value,'S-1-5-18','S-1-5-32-544') | Select-Object -Unique
$owner=[Security.AccessControl.AccessControlSections]::Owner
if ($env:NCF_PRIVATE_PROTECT -eq '1') {
  if ($directory) { $acl=[Security.AccessControl.DirectorySecurity]::new() }
  else { $acl=[Security.AccessControl.FileSecurity]::new() }
  if ($item.GetAccessControl($owner).GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) {
    throw 'owner'
  }
  $acl.SetAccessRuleProtection($true,$false)
  foreach ($principal in $principals) {
    $who=[Security.Principal.SecurityIdentifier]::new($principal)
    if ($directory) {
      $rule=[Security.AccessControl.FileSystemAccessRule]::new($who,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    } else {
      $rule=[Security.AccessControl.FileSystemAccessRule]::new($who,'FullControl','Allow')
    }
    $acl.AddAccessRule($rule)
  }
  $item.SetAccessControl($acl)
  $item.Refresh()
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'reparse' }
  if ((($item.Attributes -band [IO.FileAttributes]::Directory) -ne 0) -ne $directory) { throw 'type' }
}
$actual=$item.GetAccessControl(($owner -bor [Security.AccessControl.AccessControlSections]::Access))
if ($actual.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'owner' }
if (!$actual.AreAccessRulesProtected) { throw 'inheritance' }
$rules=@($actual.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
if ($rules.Count -ne $principals.Count) { throw 'rules' }
foreach ($principal in $principals) {
  $matching=@($rules | Where-Object { $_.IdentityReference.Value -eq $principal })
  if ($matching.Count -ne 1) { throw 'principal' }
  $rule=$matching[0]
  if ($rule.IsInherited -or $rule.AccessControlType -ne 'Allow' -or $rule.FileSystemRights -ne 'FullControl') { throw 'rights' }
  if ($rule.PropagationFlags -ne 'None') { throw 'propagation' }
  if ($directory -and $rule.InheritanceFlags -ne 'ContainerInherit, ObjectInherit') { throw 'children' }
  if (!$directory -and $rule.InheritanceFlags -ne 'None') { throw 'children' }
}
[Console]::Out.Write('NCF_PRIVATE_OK')
`;
export function openCodeV2PrivateFiles(root: string): OpenCodeV2PrivateFiles {
  const assertOwn = (file: string) => {
    const relative = path.relative(root, file);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('V2_PRIVATE_SCOPE');
  };
  const inspect = async (file: string, directory: boolean, protect: boolean) => {
    assertOwn(file);
    const info = await lstat(file);
    if (
      info.isSymbolicLink() ||
      info.isDirectory() !== directory ||
      (!directory && (!info.isFile() || info.nlink !== 1))
    )
      throw new Error('V2_PRIVATE_FILE');
    if (process.platform !== 'win32') {
      if (info.uid !== process.getuid?.() || (info.mode & 0o777) !== (directory ? 0o700 : 0o600))
        throw new Error('V2_PRIVATE_PERMISSIONS');
      return;
    }
    const executable = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    try {
      const result = await promisify(execFile)(
        executable,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-EncodedCommand',
          Buffer.from(windowsAcl, 'utf16le').toString('base64'),
        ],
        {
          windowsHide: true,
          timeout: 5000,
          maxBuffer: 4096,
          env: {
            ...process.env,
            NCF_PRIVATE_PATH: file,
            NCF_PRIVATE_DIRECTORY: directory ? '1' : '0',
            NCF_PRIVATE_PROTECT: protect ? '1' : '0',
          },
        },
      );
      if (result.stdout !== 'NCF_PRIVATE_OK' || result.stderr) throw new Error();
    } catch {
      throw new Error('V2_PRIVATE_ACL_UNAVAILABLE');
    }
  };
  return {
    available: async () => {
      if (process.platform === 'darwin' || process.platform === 'linux')
        return typeof process.getuid === 'function';
      if (process.platform !== 'win32') return false;
      try {
        return (
          await lstat(
            path.join(
              process.env.SystemRoot ?? 'C:\\Windows',
              'System32',
              'WindowsPowerShell',
              'v1.0',
              'powershell.exe',
            ),
          )
        ).isFile();
      } catch {
        return false;
      }
    },
    protect: (file, directory) => inspect(file, directory, true),
    verify: (file, directory) => inspect(file, directory, false),
  };
}
export interface OpenCodeV2AuthDraft {
  readonly target: OpenCodeV2SetupTarget;
  readonly provision: OpenCodeV2Provision;
  readonly generationDirectory: string;
  readonly registryStamp: string;
  readonly existing?: OpenCodeV2AuthRow;
  readonly previousAssetGeneration?: string;
}
export class OpenCodeV2Auth {
  readonly root: string;
  private readonly directory: string;
  private canonicalDirectory?: string;
  private readonly registryFile: string;
  private readonly security: OpenCodeV2PrivateFiles;
  constructor(
    directory: string,
    private readonly options: {
      security?: OpenCodeV2PrivateFiles;
      configurationHash: (filename: string) => Promise<string>;
      changed?: (targetId: string) => void;
      checkpoint?: (phase: 'protected' | 'assets' | 'before-activate' | 'activated') => void;
    },
  ) {
    this.directory = path.resolve(directory);
    this.root = path.join(this.directory, 'Integrations', 'opencode-v2');
    this.registryFile = path.join(this.root, 'targets.json');
    this.security = options.security ?? openCodeV2PrivateFiles(this.root);
  }
  observe(listener: (targetId: string) => void): () => void {
    publications.on(this.root, listener);
    return () => {
      publications.off(this.root, listener);
    };
  }
  async provisioningAvailable(): Promise<boolean> {
    try {
      return this.security.available ? await this.security.available() : false;
    } catch {
      return false;
    }
  }
  /** Resolve the selected node directory, but never follow links below that anchor. */
  private async checkedPath(file: string, allowMissing = false): Promise<void> {
    const relative = path.relative(this.directory, file);
    if (
      !relative ||
      relative === '..' ||
      relative.startsWith('..' + path.sep) ||
      path.isAbsolute(relative)
    )
      throw new Error('V2_PRIVATE_SCOPE');
    const canonical = await realpath(this.directory);
    if (this.canonicalDirectory && this.canonicalDirectory !== canonical)
      throw new Error('V2_PRIVATE_SCOPE');
    this.canonicalDirectory = canonical;
    const parts = relative.split(path.sep);
    for (let i = 0; i < parts.length; i++) {
      const suffix = parts.slice(0, i + 1),
        current = path.join(this.directory, ...suffix);
      let info;
      try {
        info = await lstat(current);
      } catch (error) {
        if (allowMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      if (
        info.isSymbolicLink() ||
        (i < parts.length - 1 && !info.isDirectory()) ||
        (await realpath(current)) !== path.join(canonical, ...suffix)
      )
        throw new Error('V2_PRIVATE_SCOPE');
    }
  }
  private async checkedDirectory(directory: string): Promise<void> {
    const parent = path.dirname(directory);
    if (directory !== this.root) {
      if (!directory.startsWith(this.root + path.sep)) throw new Error('V2_PRIVATE_SCOPE');
      await this.checkedDirectory(parent);
    } else {
      await this.checkedPath(parent, true);
      try {
        await mkdir(parent, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      await this.checkedPath(parent);
    }
    await this.checkedPath(directory, true);
    let created = false;
    try {
      await mkdir(directory, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await this.checkedPath(directory);
    if (created) await this.security.protect(directory, true);
    await this.security.verify(directory, true);
    await this.checkedPath(directory);
  }
  private async readPrivate(file: string): Promise<string> {
    await this.checkedPath(file);
    await this.security.verify(path.dirname(file), true);
    await this.security.verify(file, false);
    await this.checkedPath(file);
    const handle = await open(
      file,
      constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW),
    );
    try {
      const info = await handle.stat();
      if (info.size > 1024 * 1024 || !info.isFile() || info.nlink !== 1)
        throw new Error('V2_PRIVATE_FILE');
      const bytes = await handle.readFile();
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } finally {
      await handle.close();
    }
  }
  private async registry(): Promise<{ value: Registry; stamp: string }> {
    let raw: string;
    try {
      raw = await this.readPrivate(this.registryFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT')
        return { value: { version: 1, targets: [] }, stamp: 'missing' };
      throw new Error('V2_TARGET_REGISTRY_UNAVAILABLE');
    }
    try {
      const value = registrySchema.parse(JSON.parse(raw));
      if (
        new Set(value.targets.map((row) => row.targetId)).size !== value.targets.length ||
        new Set(value.targets.map((row) => row.selected.configurationPath)).size !==
          value.targets.length
      )
        throw new Error();
      return { value, stamp: hash(raw) };
    } catch {
      throw new Error('V2_TARGET_REGISTRY_UNAVAILABLE');
    }
  }
  private async writePrivate(file: string, data: string): Promise<void> {
    await this.checkedPath(file, true);
    const handle = await open(file, 'wx', 0o600);
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await this.checkedPath(file);
    await this.security.protect(file, false);
    await this.security.verify(file, false);
  }
  generation(row: Pick<OpenCodeV2AuthRow, 'targetId' | 'generation'>): string {
    return path.join(this.root, z.uuid().parse(row.targetId), z.uuid().parse(row.generation));
  }
  /** Nonsecret selection only; this is not authentication or runtime readiness. */
  async rememberedTargets(): Promise<OpenCodeV2SetupTarget[]> {
    const { value } = await this.registry();
    return value.targets.map(({ selected }) => structuredClone(selected));
  }
  async remembered(configurationPath: string): Promise<OpenCodeV2SetupTarget | undefined> {
    const { value } = await this.registry();
    const row = value.targets.find(
      (entry) => entry.selected.configurationPath === configurationPath,
    );
    return row ? structuredClone(row.selected) : undefined;
  }
  async current(target: OpenCodeV2SetupTarget): Promise<OpenCodeV2AuthRow | undefined> {
    const parsed = openCodeV2TargetSchema.parse(target);
    const { value } = await this.registry();
    const row = value.targets.find(
      (row) => row.selected.configurationPath === parsed.configurationPath,
    );
    if (!row) return;
    if (JSON.stringify(row.selected) !== JSON.stringify(parsed))
      throw new Error('V2_TARGET_SELECTION_CHANGED');
    await this.verifyRow(row);
    return row;
  }
  private async verifyRow(
    row: OpenCodeV2AuthRow,
    requireConfiguration = true,
  ): Promise<OpenCodeV2Provision> {
    const folder = this.generation(row);
    const raw = await this.readPrivate(path.join(folder, 'ncf-target.json'));
    let provision: OpenCodeV2Provision;
    try {
      provision = parseOpenCodeV2Provision(JSON.parse(raw));
    } catch {
      throw new Error('V2_TARGET_DESCRIPTOR_MISMATCH');
    }
    if (
      provision.targetId !== row.targetId ||
      provision.generation !== row.generation ||
      hash(raw) !== row.descriptorHash ||
      hash(provision.credential) !== row.credentialVerifier
    )
      throw new Error('V2_TARGET_DESCRIPTOR_MISMATCH');
    const digest = hash(await this.readPrivate(path.join(folder, 'index.js')));
    if (
      (digest !== row.assetHash && digest !== row.stagedAssetHash) ||
      (requireConfiguration &&
        (await this.options.configurationHash(row.selected.configurationPath)) !==
          row.configurationHash)
    )
      throw new Error('V2_TARGET_CONFIGURATION_MISMATCH');
    return provision;
  }
  async authenticate(
    targetId: string,
    generation: string,
    credential: string,
  ): Promise<OpenCodeV2AuthRow> {
    if (!/^[a-f0-9]{64}$/.test(credential)) throw new Error('V2_TARGET_UNAUTHORIZED');
    const { value } = await this.registry();
    const row = value.targets.find(
      (row) => row.targetId === targetId && row.generation === generation,
    );
    if (
      !row ||
      !timingSafeEqual(
        Buffer.from(row.credentialVerifier, 'hex'),
        Buffer.from(hash(credential), 'hex'),
      )
    )
      throw new Error('V2_TARGET_UNAUTHORIZED');
    await this.verifyRow(row);
    return row;
  }
  /** Private in-memory preview. No descriptor/registry/config write occurs here. */
  async prepare(
    target: OpenCodeV2SetupTarget,
    nodeId: string,
    nodeUrl: string,
    forceNewGeneration = false,
  ): Promise<OpenCodeV2AuthDraft> {
    const selected = openCodeV2TargetSchema.parse(target),
      registry = await this.registry();
    const row = registry.value.targets.find(
      (row) => row.selected.configurationPath === selected.configurationPath,
    );
    let previousAssetGeneration: string | undefined;
    if (row) {
      const provision = await this.verifyRow(row, false);
      const coherent = await this.options.configurationHash(row.selected.configurationPath).then(
        (value) => value === row.configurationHash,
        () => false,
      );
      if (
        JSON.stringify(row.selected) === JSON.stringify(selected) &&
        coherent &&
        provision.nodeId === nodeId &&
        provision.nodeUrl === nodeUrl
      ) {
        // Only an asset replacement on an unchanged, verified target may carry
        // the previous fingerprint salt. The old credential is never accepted.
        if (forceNewGeneration) previousAssetGeneration = row.generation;
        else
          return {
            target: selected,
            provision,
            generationDirectory: this.generation(row),
            registryStamp: registry.stamp,
            existing: row,
          };
      }
    }
    const provision = parseOpenCodeV2Provision({
      protocol: 2,
      nodeId,
      nodeUrl,
      targetId: row?.targetId ?? randomUUID(),
      generation: randomUUID(),
      credential: randomBytes(32).toString('hex'),
    });
    return {
      target: selected,
      provision,
      generationDirectory: this.generation(provision),
      previousAssetGeneration,
      registryStamp: registry.stamp,
    };
  }
  // Publish an asset in place without touching the client's configuration, generation,
  // credentials or the previous session fingerprint salt. Authorize both known byte
  // sequences across the atomic rename so a crash cannot strand the installation.
  async refreshAssets(nodeId: string, asset: string) {
    if (publishers.has(this.root)) throw new Error('V2_TARGET_UPDATE_BUSY');
    publishers.add(this.root);
    const result = { updated: 0, skipped: 0 };
    try {
      const expected = hash(asset);
      const initial = await this.registry();
      for (const target of initial.value.targets) {
        if (target.assetHash === expected && !target.stagedAssetHash) continue;
        try {
          const registry = await this.registry();
          const row = registry.value.targets.find((item) => item.targetId === target.targetId);
          if (!row || row.generation !== target.generation)
            throw new Error('V2_TARGET_REGISTRY_CHANGED');
          const provision = await this.verifyRow(row);
          if (provision.nodeId !== nodeId) throw new Error('V2_TARGET_DESCRIPTOR_MISMATCH');
          const folder = this.generation(row);
          const file = path.join(folder, 'index.js');
          if (
            (await this.readPrivate(path.join(folder, 'package.json'))) !==
            JSON.stringify({ type: 'module', main: 'index.js' })
          )
            throw new Error('V2_TARGET_DESCRIPTOR_MISMATCH');
          const current = hash(await this.readPrivate(file));
          if (current !== row.assetHash && current !== row.stagedAssetHash)
            throw new Error('V2_TARGET_PUBLICATION_CHANGED');
          if (current !== expected) {
            row.assetHash = current;
            row.stagedAssetHash = expected;
            await this.replaceRegistry(registry);
            await this.replacePrivate(file, asset, async () => {
              if (
                hash(await this.readPrivate(file)) !== current ||
                (await this.options.configurationHash(row.selected.configurationPath)) !==
                  row.configurationHash ||
                (await this.registry()).stamp !== registry.stamp
              )
                throw new Error('V2_TARGET_PUBLICATION_CHANGED');
            });
            result.updated++;
          }
          row.assetHash = expected;
          delete row.stagedAssetHash;
          await this.replaceRegistry(registry);
        } catch {
          // A modified or inaccessible profile must not prevent other targets from updating.
          result.skipped++;
        }
      }
      return result;
    } finally {
      publishers.delete(this.root);
    }
  }

  private async replaceRegistry(registry: { value: Registry; stamp: string }) {
    const data = JSON.stringify(registrySchema.parse(registry.value));
    await this.replacePrivate(this.registryFile, data, async () => {
      if ((await this.registry()).stamp !== registry.stamp)
        throw new Error('V2_TARGET_REGISTRY_CHANGED');
    });
    registry.stamp = hash(data);
  }
  private async replacePrivate(file: string, data: string, guard: () => Promise<void>) {
    const temp = path.join(path.dirname(file), '.refresh-' + randomUUID() + '.tmp');
    try {
      await this.writePrivate(temp, data);
      await guard();
      await this.checkedPath(temp);
      await this.checkedPath(file);
      await rename(temp, file);
    } finally {
      await unlink(temp).catch(() => {});
    }
  }
  /** Called only inside the owner's guarded Apply transaction. */
  async stage(draft: OpenCodeV2AuthDraft, asset: string): Promise<void> {
    if (draft.existing) return;
    await this.checkedDirectory(draft.generationDirectory);
    this.options.checkpoint?.('protected');
    await this.writePrivate(path.join(draft.generationDirectory, 'index.js'), asset);
    await this.writePrivate(
      path.join(draft.generationDirectory, 'package.json'),
      JSON.stringify({ type: 'module', main: 'index.js' }),
    );
    await this.writePrivate(
      path.join(draft.generationDirectory, 'ncf-target.json'),
      JSON.stringify(draft.provision),
    );
    this.options.checkpoint?.('assets');
  }
  /** Atomic verifier activation is the LAST durable transaction step. */
  async activate(
    draft: OpenCodeV2AuthDraft,
    asset: string,
    configurationHash: string,
  ): Promise<void> {
    if (publishers.has(this.root)) throw new Error('V2_TARGET_UPDATE_BUSY');
    publishers.add(this.root);
    let temporary: string | undefined;
    try {
      const registry = await this.registry();
      if (registry.stamp !== draft.registryStamp) throw new Error('V2_TARGET_REGISTRY_CHANGED');
      if (draft.existing) {
        await this.verifyRow(draft.existing);
        return;
      }
      const descriptor = await this.readPrivate(
        path.join(draft.generationDirectory, 'ncf-target.json'),
      );
      if (
        descriptor !== JSON.stringify(draft.provision) ||
        (await this.readPrivate(path.join(draft.generationDirectory, 'index.js'))) !== asset ||
        (await this.options.configurationHash(draft.target.configurationPath)) !== configurationHash
      )
        throw new Error('V2_TARGET_PUBLICATION_CHANGED');
      const row: OpenCodeV2AuthRow = {
        targetId: draft.provision.targetId,
        generation: draft.provision.generation,
        selected: draft.target,
        previousAssetGeneration: draft.previousAssetGeneration,
        credentialVerifier: hash(draft.provision.credential),
        configurationHash,
        descriptorHash: hash(descriptor),
        assetHash: hash(asset),
      };
      const next = registrySchema.parse({
        version: 1,
        targets: [
          ...registry.value.targets.filter((row) => row.targetId !== draft.provision.targetId),
          row,
        ],
      });
      temporary = path.join(this.root, '.targets-' + randomUUID() + '.tmp');
      await this.writePrivate(temporary, JSON.stringify(next));
      this.options.checkpoint?.('before-activate');
      if (
        (await this.registry()).stamp !== draft.registryStamp ||
        (await this.options.configurationHash(draft.target.configurationPath)) !== configurationHash
      )
        throw new Error('V2_TARGET_PUBLICATION_CHANGED');
      await this.checkedPath(temporary);
      await this.checkedPath(this.registryFile, true);
      await rename(temporary, this.registryFile);
      temporary = undefined;
      // Publication committed. Notify every observer; none may turn success into rollback.
      for (const listener of publications.listeners(this.root)) {
        try {
          listener(row.targetId);
        } catch {
          /* Isolate an unrelated observer. */
        }
      }
      try {
        this.options.changed?.(row.targetId);
      } catch {
        /* Already committed. */
      }
      try {
        this.options.checkpoint?.('activated');
      } catch {
        /* Already committed. */
      }
    } finally {
      publishers.delete(this.root);
      if (temporary) await unlink(temporary).catch(() => {});
    }
  }
}
