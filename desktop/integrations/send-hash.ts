import { createHash } from 'node:crypto';
/** Canonical public send arguments, including the schema default for files. */
export function sendInputHash(args: Record<string, unknown>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        args.recipientNode,
        args.recipientNickname,
        args.replyRef,
        args.replyTo,
        args.text,
        args.files ?? [],
        args.id,
      ]),
    )
    .digest('hex');
}

/** Match hook input with the parsed MCP call, including optional flag defaults. */
export function connectInputHash(args: Record<string, unknown>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        args.nickname,
        args.connectionId,
        args.recoverOnly ?? false,
        args.transferId,
        args.confirmTransfer ?? false,
        args.resetHistory ?? false,
      ]),
    )
    .digest('hex');
}

// A stable message ID allows the same native invocation to recover a committed
// write across service restarts. It is public and never grants sender authority.
export function nativeMessageId(namespace: string, ...identity: string[]) {
  const bytes = createHash('sha256')
    .update(JSON.stringify([namespace, ...identity]))
    .digest();
  bytes[6] = (bytes[6] & 15) | 0x80;
  bytes[8] = (bytes[8] & 63) | 0x80;
  return bytes
    .subarray(0, 16)
    .toString('hex')
    .replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}
