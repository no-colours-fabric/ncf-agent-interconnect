// This is also the export boundary. A syntactically valid event can still contain private data.
const chatEvents = [
  /^hook\.(?:probe-(?:path|schema|profile|errors|missing|matcher|command|duplicate|unavailable|trust)|invalid-event|invalid-(?:hook_event_name|tool_name|session_id|turn_id|tool_use_id|tool_input|review_only)|review-only|subagent|http-[1-5]\d\d|registration-failed|status-(?:review|disabled|trusted|unknown))$/,
  /^(?:connect|send)\.(?:hook-registered|invalid-invocation-metadata|arguments-changed|no-matching-hook|already-consumed|no-thread|unverified-transport|legacy-confirmation|transport-missing|transport-mismatch|transport-unconfigured|owner-changed|expired|verified|other-call-in-turn|unbound|node-not-ready|capacity)$/,
  /^desktop\.refresh-(?:requested|failed)$/,
];
const tools = new Set(
  'agent_connect agent_compact agent_send agent_read agent_history agent_clear_history agent_disconnect agent_rename agents_list connection_events node_status node_peers attachment_stage attachment_receive'.split(
    ' ',
  ),
);
const outcomes = new Set(
  'invalid_arguments agent_moved apply_codex_setup attachment_filename_required attachment_stage_outcome_unverified attachment_stage_storage_unavailable attachment_unavailable chat_already_bound clear_outcome_unverified clear_preview_required codex_chat_unverified codex_recovery_required codex_rename_reconnect_required condition_required confirmation_required connect_chat_unverified connect_context_expired connect_outcome_unverified connection_events_unavailable connection_not_found delivery_held directory_page_unavailable directory_unavailable failed history_page_unavailable history_row_replaced message_cleared nickname_in_use node_not_configured outcome_unverified own_binding_unverified peer_list_unavailable read_attachment_unavailable read_pending recipient_node_not_configured rename_chat_unverified rename_context_expired rename_outcome_unverified reply_route_unverified request_not_admitted send_address_required send_attachment_rejected send_chat_changed send_chat_unbound send_chat_unverified send_id_conflict send_not_stored send_outcome_unverified'.split(
    ' ',
  ),
);
const clientEvents = [
  /^setup\.cli\.path\.failed$/,
  /^setup\.upgrade\.(?:codex|opencode|opencode-v2|cursor|aionui|claude|marker)\.(?:failed|conflict)$/,
  /^opencode-v2\.refresh\.(?:failed|skipped)$/,
  /^cursor\.(?:before|after)\.(?:server|command|remote|output|marker|witness|arguments|bridge-missing|pending-missing|key|descriptor|response|http-[1-5]\d\d|timeout|refused|reset|failed|prepared|accepted|rejected)$/,
  /^codex\.(?:profile|desktop_owner|app_server|chat|queue|history|transcript|turn)\.(?:missing|ambiguous|different|ephemeral|unavailable|failed)$/,
  /^http\.reject\.[4-5]\d\d$/,
  /^delivery\.(?:manual|opencode-http|opencode-v2|codex-desktop|cursor-hook|aionui|claude-code)\.(?:failed|revoked|uncertain|error|blocked|waiting|queued|offered|unavailable)$/,
  /^setup\.(?:mcpsetup(?:apply|status|preview|browse|defaults|open)|desktopsessiondelivery)\.(?:codex|opencode|cursor|aionui|claude|unknown)$/,
  /^background\.(?:enable|disable|status)\.(?:verifyinstall|verifyprofile|startserver|verifyowner|connectserver|savesetting|stopserver|readsetting|conflict|unavailable|configuration-required|close-required)$/,
  /^ui\.(?:aionuistatus|aionuiinstructions|aionuipair|aionuicancelpair|aionuidisconnect|snapshot|startlansearch|stoplansearch|acklansearch|history|chathistory|instructions|accesscode|connectpeer|removepeer|requestpeerapproval|peerapprovalprogress|cancelpeerapproval|registeragent|renameagent|clearagents|saveattachmentlimit|receivedattachmentusage|removereceivedattachments|savenode|stop|start|send)$/,
  /^node\.problem$/,
  /^app\.start\.\d{1,4}\.\d{1,4}\.\d{1,4}(?:-alpha-\d{1,4}-\d{8}t\d{6})?$/,
  /^hook\.(?:descriptor|key|request)$/,
];
const systemCodes = new Set(
  'EACCES EPERM EINVAL ENOENT EIO EROFS EPROFILE ELOOP ENOTDIR EISDIR ENOSPC EEXIST EBUSY EMFILE ETIMEDOUT ECONNREFUSED ECONNRESET EADDRINUSE EPIPE ABORT_ERR TIMEOUT REJECTED DESKTOP_DATA DATABASE_LOCATION EXIT_TIMEOUT INSTALLATION JOB_FILE JOB_PATH PROFILE PROFILE_PATH SELECTOR_CHANGED SELECTOR_STILL_SET SOCKET_IN_USE SOCKET_TIMEOUT SOCKET_URL UNKNOWN'.split(
    ' ',
  ),
);
export function diagnosticCode(value: unknown): string {
  if (typeof value !== 'string') return 'UNKNOWN';
  return systemCodes.has(value) || /^STATUS_\d{1,5}$/.test(value) ? value : 'UNKNOWN';
}
export function errorCode(error: unknown) {
  try {
    const value = error as NodeJS.ErrnoException;
    return diagnosticCode(
      value?.code ??
        (value?.cause as NodeJS.ErrnoException)?.code ??
        (value?.name === 'TimeoutError' ? 'TIMEOUT' : undefined),
    );
  } catch {
    return 'UNKNOWN';
  }
}
export function chatEvent(event: string) {
  return chatEvents.some((pattern) => pattern.test(event));
}
export function supportEvent(event: string) {
  if (typeof event !== 'string' || event.length > 80) return false;
  const [family, name, result, ...rest] = event.split('.');
  if (family === 'chatgpt') return chatEvent(event.slice(8));
  if (family === 'mcp') return rest.length === 0 && tools.has(name) && outcomes.has(result);
  return clientEvents.some((pattern) => pattern.test(event));
}
export function toolEvent(name: string, status: unknown) {
  return (
    'mcp.' + name + '.' + (typeof status === 'string' && outcomes.has(status) ? status : 'failed')
  );
}
