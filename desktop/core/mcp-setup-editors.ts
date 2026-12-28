import {
  codexChatHookMatcher,
  legacyCodexSendHookMatcher,
  isGeneratedCodexSendHookLabel,
} from '../shared/codex-send-hook-label.js';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { applyEdits, modify, parse, parseTree, type Node, type ParseError } from 'jsonc-parser';
import { parse as parseToml, patch as patchToml } from '@decimalturn/toml-patch';
import { claudeToolPrefix } from '../integrations/claude-code.js';
import {
  openCodeAllowedTools,
  openCodeOptionalGrants,
  type McpSetupClient,
  type McpSetupFilePreview,
} from '../shared/mcp-setup.js';
import { claudeSetupAllowRules } from './instructions.js';

const serverName = 'ncf_agent_interconnect';
const codexTransportHeader = 'X-NCF-Codex-Transport';
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value: Record<string, unknown>, key: string) =>
  Object.hasOwn(value, key) ? value[key] : undefined;
function containsSettings(current: unknown, required: unknown): boolean {
  if (!object(current) || !object(required)) return isDeepStrictEqual(current, required);
  return Object.entries(required).every(
    ([key, value]) => Object.hasOwn(current, key) && containsSettings(current[key], value),
  );
}
function managedCodexSendHook(value: unknown): boolean {
  if (
    !object(value) ||
    Object.keys(value).length !== 2 ||
    (value.matcher !== codexChatHookMatcher && value.matcher !== legacyCodexSendHookMatcher) ||
    !Array.isArray(value.hooks) ||
    value.hooks.length !== 1
  )
    return false;
  const hook = value.hooks[0];
  if (
    !object(hook) ||
    (Object.hasOwn(hook, 'statusMessage')
      ? Object.keys(hook).length !== 4 || !isGeneratedCodexSendHookLabel(hook.statusMessage)
      : Object.keys(hook).length !== 3) ||
    hook.type !== 'command' ||
    hook.timeout !== 30 ||
    typeof hook.command !== 'string'
  )
    return false;
  const windows =
    /^powershell\.exe -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(
      hook.command,
    );
  const command = windows ? Buffer.from(windows[1], 'base64').toString('utf16le') : hook.command;
  return (
    (windows
      ? command.startsWith("$env:ELECTRON_RUN_AS_NODE='1';")
      : command.startsWith('ELECTRON_RUN_AS_NODE=1 ')) &&
    /[/\\]codex-send-hook\.(?:js|ts)['"]/.test(command)
  );
}
/** Keep an existing user-visible title for the identical invocation, including on locale changes. */
function existingNamedHook(entries: unknown[], wanted: Record<string, unknown>) {
  if (!Array.isArray(wanted.hooks) || wanted.hooks.length !== 1) return;
  const handler = wanted.hooks[0];
  if (!object(handler) || !isGeneratedCodexSendHookLabel(handler.statusMessage)) return;
  return entries.find((entry) => {
    if (!object(entry) || !Array.isArray(entry.hooks) || entry.hooks.length !== 1) return false;
    const installed = entry.hooks[0];
    if (
      !object(installed) ||
      typeof installed.statusMessage !== 'string' ||
      !installed.statusMessage.trim()
    )
      return false;
    return isDeepStrictEqual(
      { ...entry, hooks: [{ ...installed, statusMessage: handler.statusMessage }] },
      { ...wanted, hooks: [{ ...handler }] },
    );
  });
}
function json(text: string): Record<string, unknown> {
  const errors: ParseError[] = [];
  const input = text.trim() ? text : '{}';
  const value: unknown = parse(input, errors, { allowTrailingComma: true });
  if (errors.length || !object(value))
    throw new Error('The configuration is not a valid JSON object');
  const checkKeys = (node: Node): void => {
    if (node.type === 'object') {
      const keys = new Set<string>();
      for (const property of node.children ?? []) {
        const key = property.children![0].value as string;
        if (keys.has(key)) throw new Error('The configuration contains duplicate object keys');
        keys.add(key);
      }
    }
    for (const child of node.children ?? []) checkKeys(child);
  };
  checkKeys(parseTree(input, [], { allowTrailingComma: true })!);
  return value;
}
export function isOpenCodeV1Configuration(source: string): boolean {
  try {
    const root = json(source.startsWith('\uFEFF') ? source.slice(1) : source);
    const mcp = own(root, 'mcp');
    if (
      ['plugins', 'permissions', 'providers'].some((key) => Object.hasOwn(root, key)) ||
      (object(mcp) && Object.hasOwn(mcp, 'servers'))
    )
      return false;
    const permission = own(root, 'permission');
    return (
      Array.isArray(own(root, 'plugin')) ||
      object(own(root, 'provider')) ||
      object(own(root, 'tools')) ||
      object(permission) ||
      isEffect(permission) ||
      (object(mcp) &&
        Object.values(mcp).some(
          (server) =>
            object(server) &&
            (server.type === 'local' || server.type === 'remote' || server.enabled === false),
        ))
    );
  } catch {
    return false;
  }
}

function table(root: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = own(root, key);
  if (value === undefined) return {};
  if (!object(value)) throw new Error(`The ${key} setting must be an object`);
  return value;
}

export interface McpSetupEdit {
  content: string;
  changes: McpSetupFilePreview['changes'];
  requiresReplacement: boolean;
}

function claudePermissionRules(
  permissions: Record<string, unknown>,
  decision: 'allow' | 'ask' | 'deny',
): string[] {
  const rules = own(permissions, decision);
  if (rules === undefined) return [];
  if (!Array.isArray(rules) || rules.some((rule) => typeof rule !== 'string'))
    throw new Error(`The permissions.${decision} setting must be an array of strings`);
  return rules;
}

function matchesClaudeRestriction(rule: string, tool: string): boolean {
  const pattern = rule.trim();
  if (pattern === claudeToolPrefix.slice(0, -2)) return true;
  // Claude Code settings support bare MCP rule names and tool-name star patterns.
  if (pattern.includes('(')) return false;
  if (!pattern.includes('*')) return pattern === tool;
  const [prefix, ...parts] = pattern.split('*');
  const suffix = parts.pop()!;
  if (!tool.startsWith(prefix) || !tool.endsWith(suffix)) return false;
  let offset = prefix.length;
  const end = tool.length - suffix.length;
  for (const part of parts) {
    const next = tool.indexOf(part, offset);
    if (next < 0 || next + part.length > end) return false;
    offset = next + part.length;
  }
  return offset <= end;
}

type OpenCodePermission = { action: string; resource: string; effect: 'allow' | 'ask' | 'deny' };
const isEffect = (value: unknown): value is OpenCodePermission['effect'] =>
  value === 'allow' || value === 'ask' || value === 'deny';

// Both supported majors use * and ?. Match the tool ID and the literal MCP resource "*".
// The fixed inputs contain no spaces, so a terminal " *" is always optional.
function matchesOpenCodePermission(input: string, pattern: string): boolean {
  if (pattern.endsWith(' *')) pattern = pattern.slice(0, -2);
  if (process.platform === 'win32') pattern = pattern.toLowerCase();
  let offset = 0,
    position = 0,
    star = -1,
    retry = 0;
  while (offset < input.length) {
    if (pattern[position] === '*') {
      star = position++;
      retry = offset;
    } else if (pattern[position] === '?' || pattern[position] === input[offset]) {
      offset++;
      position++;
    } else if (star >= 0) {
      position = star + 1;
      offset = ++retry;
    } else return false;
  }
  while (pattern[position] === '*') position++;
  return position === pattern.length;
}

function openCodePermissionChanges(
  rules: readonly OpenCodePermission[],
  field: 'permission' | 'permissions',
  installationUpgrade: boolean,
): McpSetupEdit['changes'] {
  return openCodeAllowedTools.map((tool) => {
    // Only the new Compact grant is part of this migration. Missing older grants
    // may have been removed by the owner, even if the server still matches.
    if (installationUpgrade && tool !== 'ncf_agent_interconnect_agent_compact')
      return { scope: field + '.' + tool, action: 'unchanged' };
    const matches = rules.filter(
      (rule) =>
        matchesOpenCodePermission(tool, rule.action) &&
        matchesOpenCodePermission('*', rule.resource),
    );
    const exact = matches.some(
      (rule) => rule.action === tool && rule.resource === '*' && rule.effect === 'allow',
    );
    const effect = matches.at(-1)?.effect;
    // Appending a rule for all resources must not shadow a narrower restriction.
    const restriction =
      effect === 'ask' || effect === 'deny'
        ? effect
        : !exact &&
          rules.find(
            (rule) =>
              rule.resource !== '*' &&
              matchesOpenCodePermission(tool, rule.action) &&
              rule.effect !== 'allow',
          )?.effect;
    if (restriction) {
      if (openCodeOptionalGrants.includes(tool))
        return { scope: field + '.' + tool, action: 'unchanged' };
      throw new Error(
        `Existing OpenCode ${restriction} rule applies to ${tool}. Review the selected configuration before connecting.`,
      );
    }
    return { scope: field + '.' + tool, action: exact ? 'unchanged' : 'add' };
  });
}

function editOpenCodeV1Permissions(
  content: string,
  root: Record<string, unknown>,
  installationUpgrade: boolean,
) {
  const raw = own(root, 'permission');
  const legacy = new Map<string, OpenCodePermission[]>();
  for (const [action, enabled] of Object.entries(table(root, 'tools'))) {
    if (typeof enabled !== 'boolean') throw new Error('Invalid OpenCode v1 tools setting');
    legacy.set(action, [{ action, resource: '*', effect: enabled ? 'allow' : 'deny' }]);
  }
  const configured = isEffect(raw) ? { '*': raw } : table(root, 'permission');
  const explicit = new Set<string>();
  for (const [action, value] of Object.entries(configured)) {
    const resources = isEffect(value) ? { '*': value } : value;
    if (!object(resources)) throw new Error('Invalid OpenCode v1 permission setting');
    const rules: OpenCodePermission[] = [];
    for (const [resource, effect] of Object.entries(resources)) {
      if (!isEffect(effect)) throw new Error('Invalid OpenCode v1 permission effect');
      rules.push({ action, resource, effect });
      if (resource === '*' && effect === 'allow') explicit.add(action);
    }
    legacy.set(action, rules);
  }
  // Legacy tools can restrict execution, but only an explicit permission is left unchanged.
  const changes = openCodePermissionChanges(
    [...legacy.values()].flat(),
    'permission',
    installationUpgrade,
  );
  if (installationUpgrade && changes.every((c) => c.action === 'unchanged'))
    return { content, changes };
  if (isEffect(raw)) content = applyEdits(content, modify(content, ['permission'], configured, {}));
  for (const [index, tool] of openCodeAllowedTools.entries()) {
    if (
      explicit.has(tool) ||
      ((installationUpgrade || openCodeOptionalGrants.includes(tool)) &&
        changes[index].action === 'unchanged')
    )
      continue;
    changes[index].action = 'add';
    const target = object(own(configured, tool)) ? ['permission', tool, '*'] : ['permission', tool];
    content = applyEdits(content, modify(content, target, 'allow', {}));
  }
  return { content, changes };
}

function openCodeV2PermissionChanges(
  root: Record<string, unknown>,
  installationUpgrade = false,
): McpSetupEdit['changes'] {
  const rules = own(root, 'permissions');
  if (rules === undefined) return openCodePermissionChanges([], 'permissions', installationUpgrade);
  if (
    !Array.isArray(rules) ||
    !rules.every(
      (rule) =>
        object(rule) &&
        typeof rule.action === 'string' &&
        typeof rule.resource === 'string' &&
        isEffect(rule.effect),
    )
  )
    throw new Error('The OpenCode v2 permissions setting must be an array of action rules');
  return openCodePermissionChanges(rules, 'permissions', installationUpgrade);
}

export function hasOpenCodeV2ToolPermissions(source: string): boolean {
  return openCodeV2PermissionChanges(json(source.replace(/^\uFEFF/, ''))).every(
    (change) => change.action === 'unchanged',
  );
}

/** Inspect the very same source bytes that the setup transaction will revalidate. */
export function canUpgradeConfiguration(
  client: McpSetupClient | 'opencode-v2',
  source: string,
  changes: McpSetupEdit['changes'],
): boolean {
  // Only extend a matching installation. Never recreate a removed server, plugin or marketplace.
  if (changes[0]?.action !== 'unchanged') return false;
  if (client === 'claude') return changes.every(({ action }) => action === 'unchanged');
  if (
    changes.some(
      ({ scope, action }) => (scope === 'plugin' || scope === 'plugins') && action !== 'unchanged',
    )
  )
    return false;
  const text = source.replace(/^\uFEFF/, '');
  const root = client === 'codex' ? parseToml(text) : json(text);
  const servers =
    client === 'opencode-v2'
      ? table(table(root, 'mcp'), 'servers')
      : table(
          root,
          client === 'codex' ? 'mcp_servers' : client === 'opencode' ? 'mcp' : 'mcpServers',
        );
  const entry = own(servers, serverName);
  return object(entry) && entry.enabled !== false && entry.disabled !== true;
}

/**
 * Claude Code user settings: the local NCF marketplace, its enabled plugins (the
 * NCF plugin and the gate it depends on) and the exact NCF allow rules. Other
 * settings, comments and formatting are preserved; MCP servers are never added
 * outside the plugin.
 */
function editClaudeSettings(
  original: string,
  configuration: string,
  installationUpgrade: boolean,
): McpSetupEdit {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const source = original.slice(bom.length);
  let root: Record<string, unknown>;
  let desired: Record<string, unknown>;
  try {
    root = json(source);
    desired = json(configuration);
  } catch {
    throw new Error('The configuration contains invalid JSON');
  }
  // Claude Code rejects a settings file with comments or trailing commas and then
  // ignores all of it, so such a file is refused instead of being edited.
  const strict: ParseError[] = [];
  parse(source.trim() ? source : '{}', strict, {
    disallowComments: true,
    allowTrailingComma: false,
  });
  if (strict.length)
    throw new Error(
      'Claude Code settings must be plain JSON without comments or trailing commas. Fix the file in Claude Code first.',
    );
  const wanted = (key: string) => {
    const value = table(desired, key);
    const entries = Object.entries(value);
    if (entries.length !== 1) throw new Error('The generated Claude Code settings are invalid');
    return entries[0];
  };
  const [marketplace, entry] = wanted('extraKnownMarketplaces');
  const wantedPlugins = Object.entries(table(desired, 'enabledPlugins'));
  const rules = own(table(desired, 'permissions'), 'allow');
  if (
    !object(entry) ||
    !wantedPlugins.length ||
    wantedPlugins.some(([, enabled]) => enabled !== true) ||
    !Array.isArray(rules) ||
    rules.length !== claudeSetupAllowRules.length ||
    !claudeSetupAllowRules.every((rule) => rules.includes(rule))
  )
    throw new Error('The generated Claude Code settings are invalid');
  const markets = table(root, 'extraKnownMarketplaces');
  const plugins = table(root, 'enabledPlugins');
  const permissions = table(root, 'permissions');
  const allow = claudePermissionRules(permissions, 'allow');
  for (const decision of ['deny', 'ask'] as const) {
    const restrictions = claudePermissionRules(permissions, decision);
    const blocked = claudeSetupAllowRules.find((tool) =>
      restrictions.some((rule) => matchesClaudeRestriction(rule, tool)),
    );
    if (blocked) throw new Error(`Claude Code permissions.${decision} → ${blocked}`);
  }
  const previous = own(markets, marketplace);
  const marketEqual = containsSettings(previous, entry);
  const pluginStates = wantedPlugins.map(([plugin]) => [plugin, own(plugins, plugin)] as const);
  const missing = installationUpgrade
    ? []
    : claudeSetupAllowRules.filter((rule) => !allow.includes(rule));
  const changes: McpSetupEdit['changes'] = [
    {
      scope: 'extraKnownMarketplaces.' + marketplace,
      action: marketEqual ? 'unchanged' : previous === undefined ? 'add' : 'replace',
    },
    ...pluginStates.map(([plugin, state]) => ({
      scope: 'enabledPlugins.' + plugin,
      action: (state === true ? 'unchanged' : state === undefined ? 'add' : 'replace') as
        'unchanged' | 'add' | 'replace',
    })),
    ...claudeSetupAllowRules.map((rule) => ({
      scope: `permissions.allow ${rule}`,
      action: (missing.includes(rule) ? 'add' : 'unchanged') as 'add' | 'unchanged',
    })),
  ];
  let content = source.trim() ? source : '{}';
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const options = {};
  if (!marketEqual)
    content = applyEdits(
      content,
      modify(content, ['extraKnownMarketplaces', marketplace], entry, options),
    );
  for (const [plugin, state] of pluginStates)
    if (state !== true)
      content = applyEdits(content, modify(content, ['enabledPlugins', plugin], true, options));
  for (const rule of missing)
    content = applyEdits(content, modify(content, ['permissions', 'allow', -1], rule, options));
  const parsed = json(content);
  if (!source.trim()) content = JSON.stringify(parsed, null, 2) + eol;
  if (!changes.some((change) => change.action !== 'unchanged')) content = source;
  return {
    content: bom + content,
    changes,
    requiresReplacement:
      (previous !== undefined && !marketEqual) ||
      pluginStates.some(([, state]) => state !== undefined && state !== true),
  };
}

// Inbound delivery needs the configured node URL and bearer. The separate
// send credential is checked on every actual outgoing request.
export function codexMcpConfigurationMatches(source: string, configuration: string): boolean {
  const readServer = (content: string) =>
    own(table(parseToml(content.replace(/^\uFEFF/, '')), 'mcp_servers'), serverName);
  try {
    const installed = readServer(source);
    const intended = readServer(configuration);
    if (object(intended) && object(intended.http_headers))
      delete intended.http_headers[codexTransportHeader];
    return (
      object(installed) &&
      installed.enabled !== false &&
      object(intended) &&
      containsSettings(installed, intended)
    );
  } catch {
    return false;
  }
}

export function editMcpConfiguration(
  client: McpSetupClient,
  original: string,
  configuration: string,
  installationUpgrade = false,
): McpSetupEdit {
  if (client === 'claude') return editClaudeSettings(original, configuration, installationUpgrade);
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const source = original.slice(bom.length);
  const toml = client === 'codex';
  let root: Record<string, unknown>;
  let desired: Record<string, unknown>;
  try {
    root = toml ? parseToml(source) : json(source);
    desired = toml ? parseToml(configuration) : json(configuration);
  } catch {
    // Parser errors may contain user secrets from the source line.
    throw new Error(`The configuration contains invalid ${toml ? 'TOML' : 'JSON/JSONC'}`);
  }
  const parent = toml
    ? 'mcp_servers'
    : client === 'cursor' || client === 'aionui'
      ? 'mcpServers'
      : 'mcp';
  const servers = table(root, parent);
  if (
    client === 'opencode' &&
    (Object.hasOwn(servers, 'servers') ||
      Object.hasOwn(root, 'plugins') ||
      Object.hasOwn(root, 'permissions'))
  )
    throw new Error('OpenCode v2 configuration is not supported by this OpenCode v1 integration');
  const previous = own(servers, serverName);
  const next = table(desired, parent)[serverName];
  if (!object(next)) throw new Error('The generated MCP configuration is invalid');
  const equal = containsSettings(previous, next);
  const changes: McpSetupEdit['changes'] = [
    {
      scope: parent + '.' + serverName,
      action: equal ? 'unchanged' : previous === undefined ? 'add' : 'replace',
    },
  ];
  let content = source.trim() ? source : '{}';
  if (toml) {
    const updates: Record<string, unknown> = Object.create(null);
    if (!equal) {
      // A new ChatGPT host credential must preserve the owner's existing tool
      // allow/deny rules, approvals, custom headers and timeouts.
      if (
        object(previous) &&
        previous.url &&
        object(next.http_headers) &&
        !Object.hasOwn(previous, 'command')
      ) {
        const headers = Object.assign(Object.create(null), next.http_headers);
        const managedHeaders = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
        if (previous.url === next.url && object(previous.http_headers)) {
          for (const [name, value] of Object.entries(previous.http_headers))
            if (!managedHeaders.has(name.toLowerCase())) headers[name] = value;
        }
        const retained = Object.assign(Object.create(null), previous);
        if (previous.url !== next.url) {
          delete retained.env_http_headers;
          delete retained.bearer_token_env_var;
        }
        updates[serverName] = Object.assign(retained, next, { http_headers: headers });
        // Dropping only the new header must reconstruct the complete old entry.
        const priorHeaders = Object.assign(Object.create(null), headers);
        delete priorHeaders[codexTransportHeader];
        const withoutTransport = Object.assign(Object.create(null), updates[serverName], {
          http_headers: priorHeaders,
        });
        const environmentHeaders = previous.env_http_headers;
        if (
          typeof next.http_headers[codexTransportHeader] === 'string' &&
          isDeepStrictEqual(withoutTransport, previous) &&
          !(
            object(environmentHeaders) &&
            Object.keys(environmentHeaders).some(
              (name) => name.toLowerCase() === codexTransportHeader.toLowerCase(),
            )
          )
        ) {
          changes[0].action = 'unchanged';
          changes.push({
            scope: parent + '.' + serverName + '.http_headers.' + codexTransportHeader,
            action: 'add',
          });
        }
      } else updates[serverName] = next;
    }
    const inbox = 'ncf_agent_interconnect_inbox';
    const inboxNext = own(table(desired, parent), inbox);
    // A separately named server must not expose reads omitted or restricted by the
    // owner's current setup. Existing independent entries retain their own policy.
    const oldInbox = own(servers, inbox);
    const customPolicy =
      object(previous) &&
      (previous.enabled === false ||
        Object.keys(previous).some(
          (key) =>
            ![
              'url',
              'http_headers',
              'enabled',
              'tool_timeout_sec',
              'startup_timeout_sec',
              'required',
            ].includes(key),
        ));
    if (inboxNext !== undefined && (oldInbox !== undefined || !customPolicy)) {
      if (!object(inboxNext)) throw new Error('The generated inbox configuration is invalid');
      const installed = oldInbox;
      const matches = containsSettings(installed, inboxNext);
      changes.push({
        scope: parent + '.' + inbox,
        action: matches ? 'unchanged' : installed === undefined ? 'add' : 'replace',
      });
      if (!matches) {
        const updatedInbox = Object.assign(Object.create(null), inboxNext);
        // Keep the owner's independent approval settings when a node URL or credential changes.
        if (object(installed)) {
          for (const key of [
            'enabled',
            'disabled_tools',
            'default_tools_approval_mode',
            'omit_tools_from',
            'tool_timeout_sec',
          ]) {
            if (Object.hasOwn(installed, key)) updatedInbox[key] = installed[key];
          }
          const policy = object(installed.tools) && installed.tools.agent_read;
          if (object(policy) && Object.hasOwn(policy, 'approval_mode'))
            updatedInbox.tools = Object.assign(Object.create(null), {
              agent_read: Object.assign(Object.create(null), updatedInbox.tools.agent_read, {
                approval_mode: policy.approval_mode,
              }),
            });
        }
        updates[inbox] = updatedInbox;
      }
    }
    const hookRoot = own(root, 'hooks'),
      wantedHooks = own(desired, 'hooks');
    let mergedHooks: Record<string, unknown> | undefined;
    if (object(wantedHooks) && Array.isArray(wantedHooks.PreToolUse)) {
      if (hookRoot !== undefined && !object(hookRoot))
        throw new Error('Invalid hooks configuration');
      for (const event of ['PreToolUse', 'PostToolUse']) {
        const entries = (object(hookRoot) ? hookRoot[event] : undefined) ?? [];
        if (!Array.isArray(entries)) throw new Error('Invalid ' + event + ' hooks');
        const wanted = event === 'PreToolUse' ? wantedHooks.PreToolUse[0] : undefined;
        // Carry forward a custom title only for the exact installed NCF command.
        const legacy =
          object(wanted) && wanted.matcher === codexChatHookMatcher
            ? existingNamedHook(entries, { ...wanted, matcher: legacyCodexSendHookMatcher })
            : undefined;
        const migrated =
          object(legacy) &&
          Array.isArray(legacy.hooks) &&
          !isGeneratedCodexSendHookLabel(legacy.hooks[0]?.statusMessage)
            ? Object.assign(Object.create(null), legacy, { matcher: codexChatHookMatcher })
            : undefined;
        const desiredEntry = object(wanted)
          ? (existingNamedHook(entries, wanted) ?? migrated ?? wanted)
          : wanted;
        const present =
          desiredEntry && entries.some((entry) => isDeepStrictEqual(entry, desiredEntry));
        const stale = entries.some(
          (entry) =>
            (entry === legacy || managedCodexSendHook(entry)) &&
            !isDeepStrictEqual(entry, desiredEntry),
        );
        if (stale || (desiredEntry && !present)) {
          mergedHooks ??= Object.assign(Object.create(null), hookRoot) as Record<string, unknown>;
          const kept: unknown[] = [];
          let inserted = false;
          for (const entry of entries) {
            if (
              entry === legacy ||
              managedCodexSendHook(entry) ||
              isDeepStrictEqual(entry, desiredEntry)
            ) {
              if (desiredEntry && !inserted) {
                kept.push(desiredEntry);
                inserted = true;
              }
            } else kept.push(entry);
          }
          if (desiredEntry && !inserted) kept.push(desiredEntry);
          mergedHooks[event] = kept;
        }
        if (stale || desiredEntry)
          changes.push({
            scope: 'hooks.' + event + ' (NCF send verification)',
            action: stale ? 'replace' : present ? 'unchanged' : 'add',
          });
      }
    }
    if (Object.keys(updates).length || mergedHooks) {
      const updated = Object.assign(Object.create(null), root, {
        [parent]: Object.assign(Object.create(null), servers, updates),
        ...(mergedHooks && { hooks: mergedHooks }),
      });
      try {
        content = patchToml(source, updated);
        if (!isDeepStrictEqual(parseToml(content), updated)) throw new Error();
      } catch {
        throw new Error('The TOML configuration cannot be updated while preserving its structure');
      }
    } else content = source;
  } else {
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    // Formatting an affected line would also rewrite unrelated siblings on that line.
    const options = {};
    // The adaptive bridge can gain additional environment placeholders. Add only
    // missing keys when the executable, arguments and existing values still match.
    const env = object(previous) && previous.env;
    if (
      installationUpgrade &&
      !equal &&
      (client === 'cursor' || client === 'aionui') &&
      object(env) &&
      object(next.env) &&
      typeof next.command === 'string' &&
      Array.isArray(next.args) &&
      containsSettings(previous, { ...next, env: { ELECTRON_RUN_AS_NODE: '1' } }) &&
      Object.entries(next.env).every(
        ([name, value]) => !Object.hasOwn(env, name) || env[name] === value,
      )
    ) {
      changes[0].action = 'unchanged';
      for (const [key, value] of Object.entries(next.env)) {
        if (Object.hasOwn(env, key)) continue;
        content = applyEdits(
          content,
          modify(content, [parent, serverName, 'env', key], value, options),
        );
        changes.push({ scope: parent + '.' + serverName + '.env.' + key, action: 'add' });
      }
    } else if (!equal)
      content = applyEdits(content, modify(content, [parent, serverName], next, options));
    if (client === 'opencode') {
      const plugins = own(root, 'plugin') ?? [];
      const required = desired.plugin;
      if (!Array.isArray(plugins) || plugins.some((value) => typeof value !== 'string'))
        throw new Error('The OpenCode plugin setting must be an array of strings');
      if (!Array.isArray(required) || required.length !== 1 || typeof required[0] !== 'string')
        throw new Error('The generated OpenCode plugin setting is invalid');
      const present = plugins.includes(required[0]);
      changes.push({ scope: 'plugin', action: present ? 'unchanged' : 'add' });
      if (!present)
        content = applyEdits(content, modify(content, ['plugin', -1], required[0], options));
      const permissions = editOpenCodeV1Permissions(content, root, installationUpgrade);
      content = permissions.content;
      changes.push(...permissions.changes);
    }
    const parsed = json(content);
    if (!source.trim()) content = JSON.stringify(parsed, null, 2) + eol;
  }
  return {
    content: bom + content,
    changes,
    requiresReplacement: changes.some((change) => change.action === 'replace'),
  };
}

/** Edit the v2 managed server, logical plugin entry and exact routine tool permissions. */
export function editOpenCodeV2Configuration(
  original: string,
  configuration: string,
  installationUpgrade = false,
): McpSetupEdit {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  const source = original.slice(bom.length);
  let root: Record<string, unknown>, desired: Record<string, unknown>;
  try {
    root = json(source);
    desired = json(configuration);
  } catch {
    throw new Error('The configuration contains invalid JSON/JSONC');
  }
  if (
    Object.hasOwn(root, 'plugin') ||
    Object.hasOwn(root, 'permission') ||
    Object.hasOwn(root, 'tools') ||
    Object.keys(table(root, 'mcp')).some((key) => !['servers', 'timeout'].includes(key))
  )
    throw new Error(
      'Select an OpenCode v2 configuration; a legacy v1 configuration cannot be converted',
    );
  const servers = table(table(root, 'mcp'), 'servers'),
    wanted = table(table(desired, 'mcp'), 'servers')[serverName];
  const plugins = own(root, 'plugins') ?? [],
    required = desired.plugins;
  if (
    !object(wanted) ||
    !Array.isArray(plugins) ||
    !Array.isArray(required) ||
    required.length !== 1 ||
    !object(required[0]) ||
    typeof required[0].package !== 'string' ||
    !object(required[0].options)
  )
    throw new Error('The OpenCode v2 integration configuration is invalid');
  const nextPlugin = required[0],
    targetId = (nextPlugin.options as Record<string, unknown>).targetId;
  if (typeof targetId !== 'string') throw new Error('The OpenCode v2 target is invalid');
  const indices = plugins.flatMap((plugin, index) =>
    object(plugin) && object(plugin.options) && plugin.options.targetId === targetId ? [index] : [],
  );
  if (indices.length > 1) throw new Error('The OpenCode v2 target has ambiguous plugin entries');
  const index = indices[0],
    previous = servers[serverName],
    equal = containsSettings(previous, wanted);
  const pluginEqual = index !== undefined && isDeepStrictEqual(plugins[index], nextPlugin);
  let content = source.trim() ? source : '{}';
  if (!equal)
    content = applyEdits(content, modify(content, ['mcp', 'servers', serverName], wanted, {}));
  if (!pluginEqual)
    content = applyEdits(content, modify(content, ['plugins', index ?? -1], nextPlugin, {}));
  const permissions = openCodeV2PermissionChanges(root, installationUpgrade);
  for (const [index, tool] of openCodeAllowedTools.entries()) {
    if (permissions[index].action === 'unchanged') continue;
    const rule = { action: tool, resource: '*', effect: 'allow' };
    content = applyEdits(content, modify(content, ['permissions', -1], rule, {}));
  }
  json(content);
  if (!source.trim()) content = JSON.stringify(json(content), null, 2) + '\n';
  return {
    content: bom + content,
    changes: [
      {
        scope: 'mcp.servers.' + serverName,
        action: equal ? 'unchanged' : previous === undefined ? 'add' : 'replace',
      },
      {
        scope: 'plugins',
        action: pluginEqual ? 'unchanged' : index === undefined ? 'add' : 'replace',
      },
      ...permissions,
    ],
    requiresReplacement:
      (previous !== undefined && !equal) || (index !== undefined && !pluginEqual),
  };
}

/** Hash only the managed representation, leaving unrelated provider/user changes independent. */
export function openCodeV2ConfigurationHash(source: string): string {
  const root = json(source.replace(/^\uFEFF/, '')),
    server = table(table(root, 'mcp'), 'servers')[serverName];
  if (!object(server) || typeof server.url !== 'string')
    throw new Error('V2_TARGET_CONFIGURATION_MISMATCH');
  const url = new URL(server.url),
    match = /^\/integrations\/opencode-v2\/([a-f0-9-]{36})\/([a-f0-9-]{36})\/mcp$/.exec(
      url.pathname,
    );
  if (!match || !Array.isArray(root.plugins)) throw new Error('V2_TARGET_CONFIGURATION_MISMATCH');
  const matches = root.plugins.filter(
    (plugin) => object(plugin) && object(plugin.options) && plugin.options.targetId === match[1],
  );
  if (
    matches.length !== 1 ||
    !object(matches[0]) ||
    !object(matches[0].options) ||
    matches[0].options.generation !== match[2]
  )
    throw new Error('V2_TARGET_CONFIGURATION_MISMATCH');
  const canonical = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(canonical)
      : object(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, canonical(value[key])]),
          )
        : value;
  return createHash('sha256')
    .update(JSON.stringify(canonical({ server, plugin: matches[0] })))
    .digest('hex');
}

// Agents Window reads user hooks directly. Keep a single registration even
// when the IDE also discovers the old local NCF plugin.
export function editCursorHooks(
  original: string,
  desired: string,
  removeLegacy = false,
): McpSetupEdit {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  let content = original.slice(bom.length);
  const root = json(content);
  if (Object.hasOwn(root, 'version') && root.version !== 1)
    throw new Error('Unsupported Cursor hooks version');
  const hooks = table(root, 'hooks');
  const required = table(json(desired), 'hooks');
  const changes: McpSetupEdit['changes'] = [];
  const write = (keys: (number | string)[], value: unknown) => {
    content = applyEdits(
      content,
      modify(content, keys, value, {
        formattingOptions: {
          insertSpaces: true,
          tabSize: 2,
          eol: original.includes('\r\n') ? '\r\n' : '\n',
        },
      }),
    );
  };
  if (!removeLegacy && !Object.hasOwn(root, 'version')) write(['version'], 1);
  for (const [event, entries] of Object.entries(required)) {
    if (!Array.isArray(entries) || entries.length !== 1 || typeof entries[0].command !== 'string')
      throw new Error('Invalid Cursor integration');
    const target = entries[0];
    const existing = own(hooks, event);
    const current = existing === undefined ? [] : existing;
    if (!Array.isArray(current)) throw new Error('Invalid Cursor hooks list');
    const indexes: number[] = [];
    for (const [i, entry] of current.entries()) {
      if (!object(entry) || typeof entry.command !== 'string') continue;
      // Match only this installation's generated command. User scripts and
      // hooks for another node are outside this setup transaction.
      if (entry.command === target.command) indexes.push(i);
    }
    const scope = 'hooks.' + event;
    if (!indexes.length) {
      if (!removeLegacy) {
        write(['hooks', event, -1], target);
        changes.push({ scope, action: 'add' });
      }
      continue;
    }
    const first = indexes[0];
    const unchanged = !removeLegacy && isDeepStrictEqual(current[first], target);
    for (const index of indexes.slice(removeLegacy ? 0 : 1).reverse())
      write(['hooks', event, index], undefined);
    if (!removeLegacy && !unchanged) write(['hooks', event, first], target);
    changes.push({ scope, action: unchanged && indexes.length === 1 ? 'unchanged' : 'replace' });
  }
  json(content);
  return {
    content: bom + content,
    changes,
    requiresReplacement: changes.some((change) => change.action === 'replace'),
  };
}
