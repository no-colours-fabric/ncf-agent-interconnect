import { codexChatHookMatcher, codexSendHookLabel } from '../shared/codex-send-hook-label.js';
import type { McpInstructions } from '../shared/contracts.js';
import { claudePlugin, claudeToolPrefix } from '../integrations/claude-code.js';
import { claudeLaunchCommand, openCodeAllowedTools } from '../shared/mcp-setup.js';

export const claudeSetupAllowRules = [
  'agent_connect',
  'agent_read',
  'agent_send',
  'agent_history',
  'agents_list',
  'attachment_receive',
  'connection_events',
  'node_peers',
  'node_status',
  'agent_disconnect',
].map((tool) => claudeToolPrefix + tool);

export function mcpInstructions(
  url: string,
  token: string,
  client: string,
  openCodePlugin: string,
  aionConfiguration?: string,
  cursorIntegration?: Pick<McpInstructions, 'configuration' | 'managedFiles'>,
  claudeMarketplace?: string,
  codexSendCommand?: string,
  codexTransportToken?: string,
  locale = 'en',
): McpInstructions {
  const testPrompt = 'Connect as agent <a name you choose>.';
  if (client === 'claude') {
    if (!claudeMarketplace) throw new Error('The Claude Code plugin is unavailable.');
    return {
      client,
      location: 'Claude Code user settings — ~/.claude/settings.json',
      text: 'Apply enables two plugins from the marketplace published by this app: the NCF plugin (its MCP server, lifecycle and tool-call hooks, and a mod for full incoming messages in the exact chat) and the NCF gate plugin it depends on, which checks one-use delivery authority before admitting the message. Apply adds ten exact allow rules in the selected Claude profile for connecting, exchanging messages, finding agents and nodes, checking status and connection events, accessing history and attachments, and disconnecting. Disconnect releases the current chat binding and preserves history. Deleting an agent and its history requires separate owner approval. Existing ask and deny rules still apply, including managed rules. Start or resume Claude Code normally. Direct incoming needs compatible Claude Code mods, which safe mode and some organization policies turn off; when unavailable, messages remain available through manual agent_read. A connected MCP server alone does not establish automatic delivery. Do not poll.',
      configuration: JSON.stringify(
        {
          extraKnownMarketplaces: {
            [claudePlugin.marketplace]: {
              source: { source: 'directory', path: claudeMarketplace },
            },
          },
          enabledPlugins: {
            [claudePlugin.name + '@' + claudePlugin.marketplace]: true,
            [claudePlugin.gate + '@' + claudePlugin.marketplace]: true,
          },
          permissions: { allow: claudeSetupAllowRules },
        },
        null,
        2,
      ),
      testPrompt,
      launchCommand: claudeLaunchCommand,
    };
  }
  if (client === 'aionui') {
    if (!aionConfiguration) throw new Error('The AionUi bridge configuration is unavailable.');
    return {
      client,
      location: 'Cursor Agent global MCP configuration',
      text: 'Apply configures the shared adaptive Cursor connection. The same MCP entry supports Cursor Agent in AionUi and direct Cursor; direct Cursor setup separately installs its reactive plugin.',
      configuration: aionConfiguration,
      testPrompt,
    };
  }
  if (client === 'codex') {
    const endpoint = [
      'url = ' + JSON.stringify(url),
      'http_headers = { Authorization = ' + JSON.stringify('Bearer ' + token) + ' }',
    ];
    return {
      client,
      location: 'MCP settings for the selected ChatGPT profile — config.toml',
      text: 'Add this section and reconnect MCP. Configure each profile once. The current chat and its ChatGPT instance are detected automatically. You choose the agent name.',
      configuration: [
        '[mcp_servers.ncf_agent_interconnect]',
        endpoint[0],
        codexTransportToken
          ? 'http_headers = { Authorization = ' +
            JSON.stringify('Bearer ' + token) +
            ', X-NCF-Codex-Transport = ' +
            JSON.stringify(codexTransportToken) +
            ' }'
          : endpoint[1],
        '',
        '[mcp_servers.ncf_agent_interconnect_inbox]',
        ...endpoint,
        'enabled_tools = ["agent_read"]',
        'supports_parallel_tool_calls = true',
        'tools.agent_read.output_token_limit = 65536',
        ...(codexSendCommand
          ? [
              '',
              '[[hooks.PreToolUse]]',
              'matcher = ' + JSON.stringify(codexChatHookMatcher),
              '[[hooks.PreToolUse.hooks]]',
              'type = "command"',
              'command = ' + JSON.stringify(codexSendCommand),
              'statusMessage = ' + JSON.stringify(codexSendHookLabel(locale)),
              'timeout = 30',
            ]
          : []),
        '',
      ].join('\n'),
      testPrompt,
    };
  }
  if (client === 'opencode')
    return {
      client,
      location: 'Your global OpenCode configuration — opencode.json or opencode.jsonc',
      text: 'Merge this snippet into the existing configuration, keeping other MCP servers, plugins and permission rules. The exact NCF permissions allow routine commands to run without approval. Restart OpenCode. The bundled plugin binds the current chat automatically, including in frontends that use this OpenCode instance. No session setup is required.',
      configuration: JSON.stringify(
        {
          plugin: [openCodePlugin],
          permission: Object.fromEntries(openCodeAllowedTools.map((tool) => [tool, 'allow'])),
          mcp: {
            ncf_agent_interconnect: {
              type: 'remote',
              url,
              headers: { Authorization: 'Bearer ' + token },
              oauth: false,
              enabled: true,
            },
          },
        },
        null,
        2,
      ),
      testPrompt,
    };
  return {
    client: 'cursor',
    location: 'Global Cursor MCP settings — ~/.cursor/mcp.json',
    text: 'Apply configures MCP and installs the included Cursor plugin. Restart Cursor once. The plugin binds the exact chat automatically and keeps open chats reactive. After restarting Cursor, any message sent in a previously connected chat restores its delivery wait.',
    configuration:
      cursorIntegration?.configuration ??
      JSON.stringify(
        {
          mcpServers: {
            ncf_agent_interconnect: { url, headers: { Authorization: 'Bearer ' + token } },
          },
        },
        null,
        2,
      ),
    managedFiles: cursorIntegration?.managedFiles,
    testPrompt,
  };
}
