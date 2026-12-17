import type { McpInstructions } from '../shared/contracts.js';

export interface CursorIntegrationOptions {
  executable: string;
  bridge: string;
  hook: string;
  nodeFile: string;
  platform: NodeJS.Platform;
}

export function quote(value: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') return "'" + value.replaceAll("'", "''") + "'";
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function cursorIntegration(
  options: CursorIntegrationOptions,
): Pick<McpInstructions, 'configuration' | 'managedFiles'> {
  const command = (event: string): string =>
    options.platform === 'win32'
      ? [
          '& {',
          "$env:ELECTRON_RUN_AS_NODE='1';",
          '$utf8 = [System.Text.UTF8Encoding]::new($false);',
          '$OutputEncoding = $utf8;',
          '[Console]::InputEncoding = $utf8;',
          '[Console]::OutputEncoding = $utf8;',
          '$input | &',
          quote(options.executable, options.platform),
          quote(options.hook, options.platform),
          "'--node-file'",
          quote(options.nodeFile, options.platform),
          "'--event'",
          quote(event, options.platform),
          '| ForEach-Object { $_ };',
          'exit $LASTEXITCODE',
          '}',
        ].join(' ')
      : [
          'ELECTRON_RUN_AS_NODE=1',
          quote(options.executable, options.platform),
          quote(options.hook, options.platform),
          '--node-file',
          quote(options.nodeFile, options.platform),
          '--event',
          quote(event, options.platform),
        ].join(' ');
  return {
    configuration: JSON.stringify(
      {
        mcpServers: {
          ncf_agent_interconnect: {
            command: options.executable,
            args: [options.bridge, '--node-file', options.nodeFile],
            env: { ELECTRON_RUN_AS_NODE: '1' },
          },
        },
      },
      null,
      2,
    ),
    managedFiles: [
      {
        id: 'cursor-user-hooks',
        relativePath: ['.cursor', 'hooks.json'],
        content:
          JSON.stringify(
            {
              version: 1,
              hooks: {
                preToolUse: [
                  {
                    command: command('preToolUse'),
                    matcher: 'MCP:.*agent_(connect|rename)$',
                    timeout: 15,
                  },
                ],
                beforeMCPExecution: [
                  {
                    command: command('beforeMCPExecution'),
                    matcher: 'MCP:.*agent_send$',
                    timeout: 15,
                  },
                ],
                postToolUse: [
                  { command: command('postToolUse'), matcher: 'MCP:.*agent_send$', timeout: 60 },
                ],
                beforeSubmitPrompt: [{ command: command('beforeSubmitPrompt'), timeout: 10 }],
                stop: [
                  {
                    command: command('stop'),
                    timeout: 604800,
                    loop_limit: null,
                  },
                ],
                sessionEnd: [{ command: command('sessionEnd'), timeout: 10 }],
              },
            },
            null,
            2,
          ) + '\n',
      },
    ],
  };
}
