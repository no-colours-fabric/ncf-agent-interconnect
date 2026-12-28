import { z } from 'zod';
import type { Tool, CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { agentTools, type AgentToolName } from './agent-tools.js';

const connectionId = '00000000-0000-4000-8000-000000000001';
const node = '00000000-0000-4000-8000-000000000002';
const nickname = '<user-assigned name>';
// Only synthetic examples. No confirmation, reset, transfer or live capability.
const examples: Record<AgentToolName, Record<string, unknown>[]> = {
  node_status: [{}, { tool: 'agent_connect' }],
  node_peers: [{}],
  agent_connect: [{ nickname }, { nickname, recoverOnly: true }],
  agent_rename: [{ connectionId, nickname }],
  agent_clear_history: [{ connectionId, scope: 'agent' }],
  agent_read: [{ connectionId }],
  agent_history: [{ connectionId, limit: 10 }],
  agent_compact: [{ agent: 'Dana' }, { operationId: connectionId }],
  agent_send: [
    { recipientNode: node, recipientNickname: 'Dana', text: 'Hello' },
    { replyRef: 'r012345', text: 'Received' },
  ],
  agents_list: [{ nickname: 'Dana' }],
  agent_disconnect: [{ connectionId }],
  attachment_stage: [{ connectionId, name: 'report.txt' }],
  attachment_receive: [{ connectionId, messageId: node, fileId: 'a'.repeat(64) }],
  connection_events: [{ connectionId }],
};
export function knownTool(name: string): name is AgentToolName {
  return Object.hasOwn(agentTools, name);
}
export function toolCatalog(hideContext: boolean): Tool[] {
  return Object.entries(agentTools).map(([name, { shape, description, annotations }]) => {
    const published = { ...shape };
    if (hideContext) Reflect.deleteProperty(published, 'contextToken');
    const inputSchema = z.toJSONSchema(z.strictObject(published), {
      target: 'draft-7',
      io: 'input',
    }) as Tool['inputSchema'];
    return { name, description, annotations, inputSchema, execution: { taskSupport: 'forbidden' } };
  });
}
function calls(name: AgentToolName) {
  return examples[name].map((args) => name + '(' + JSON.stringify(args) + ')');
}
export function toolHelp(name: AgentToolName) {
  const definition = toolCatalog(true).find((t) => t.name === name)!;
  return {
    tool: name,
    description: definition.description,
    parameters: definition.inputSchema,
    examples: calls(name),
    note: 'Replace example values with actual names and IDs. Use binding.connectionId from your own chat. Follow the owner approval requirements.',
  };
}

function combination(name: AgentToolName, a: Record<string, unknown>) {
  if (name === 'node_status' && typeof a.tool === 'string' && !knownTool(a.tool))
    return 'Choose a tool from ' + Object.keys(agentTools).join(', ') + '.';
  if (name === 'agent_send') {
    if (a.replyRef !== undefined) {
      if (
        a.recipientNode !== undefined ||
        a.recipientNickname !== undefined ||
        a.replyTo !== undefined
      )
        return 'Use replyRef alone or an explicit address. Never combine them.';
      if (
        typeof a.replyRef !== 'string' ||
        !/^r(?:0[0-9a-z]{4,10}|[1-9a-z][0-9a-z]{0,10})$/.test(a.replyRef)
      )
        return 'Copy the exact Reply-To value into replyRef.';
    } else if (!a.recipientNode || !a.recipientNickname)
      return 'recipientNode and recipientNickname are required for a new message. For a reply, use replyRef.';
  }
  if (name === 'agent_connect') {
    if (a.recoverOnly && (a.resetHistory || a.confirmTransfer || a.transferId))
      return 'Recovery cannot transfer an agent or reset its history.';
    if (
      (a.confirmTransfer || a.resetHistory || a.transferId) &&
      !(a.connectionId && a.transferId && a.confirmTransfer)
    )
      return 'A transfer requires explicit approval, connectionId and the selected transferId from the offer, and confirmTransfer=true. Never infer consent.';
  }
  if (name === 'agent_clear_history' && Boolean(a.confirm) !== Boolean(a.operationId))
    return 'Preview first. Only after approval, pass the preview operationId with confirm=true.';
  if (name === 'agent_compact' && a.operationId && a.agent)
    return 'Check operationId on the same node without agent. Do not start another operation.';
}

export function argumentFailure(
  name: string,
  args: Record<string, unknown>,
  hideContext = false,
): CallToolResult | undefined {
  if (!knownTool(name))
    return failure(
      'Unknown tool. Available tools include ' + Object.keys(agentTools).join(', ') + '.',
      'node_status',
    );
  const shape = { ...agentTools[name].shape };
  if (hideContext) Reflect.deleteProperty(shape, 'contextToken');
  const parsed = z.strictObject(shape).safeParse(args);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 10).map((issue) => {
      if (issue.code === 'unrecognized_keys')
        return (
          'Unrecognized key(s) ' +
          issue.keys
            .slice(0, 10)
            .map((k) => (/^[a-zA-Z_]\w{0,39}$/.test(k) ? k : '<unknown>'))
            .join(', ') +
          '.'
        );
      const field = issue.path.join('.');
      if (issue.code === 'invalid_type' && !Object.hasOwn(args, issue.path[0]))
        return 'Missing required parameter ' + field + ' (' + issue.expected + ').';
      return field + ' — ' + issue.message + '.';
    });
    if (name === 'agent_send' && Object.hasOwn(args, 'connectionId'))
      issues.push('No message was sent. Retry the same agent_send without connectionId.');
    return failure(issues.join(' '), name);
  }
  const issue = combination(name, args);
  if (issue)
    return failure(
      issue,
      name,
      name === 'agent_connect' && args.recoverOnly ? 'own_binding_unverified' : 'invalid_arguments',
    );
}

function failure(
  reason: string,
  name: AgentToolName,
  status = 'invalid_arguments',
): CallToolResult {
  const description =
    reason +
    ' Nothing was executed. Example syntax (replace sample values): ' +
    calls(name).join(' or ') +
    '.';
  const structuredContent = {
    status,
    executed: false,
    description,
    tool: name,
    examples: calls(name),
  };
  return { isError: true, content: [{ type: 'text', text: description }], structuredContent };
}
