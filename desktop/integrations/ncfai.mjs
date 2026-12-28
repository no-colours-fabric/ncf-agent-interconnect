// Self-contained entry point. The launcher supplies the private integration directory.
import { request } from 'node:http';
import { parseArgs } from 'node:util';
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';

const [directory, command, ...args] = process.argv.slice(2);

const usage = {
  notify: 'ncfai notify --to "Dana" --text "Build finished" [--node <uuid>]',
  compact:
    'ncfai compact --agent "Dana" [--node <uuid>] [--wait-ms 0..25000] [--operation-id <uuid>]',
  allow: 'ncfai allow (--to "Dana" | --agent "Dana") [--node <uuid>]',
  revoke: 'ncfai revoke (--to "Dana" | --agent "Dana") [--node <uuid>]',
};
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
function invalid(description) {
  return {
    status: 'rejected',
    executed: false,
    description,
    usage: Object.hasOwn(usage, command) ? usage[command] : usage,
    example:
      command === 'compact'
        ? 'ncfai compact --agent "Dana"'
        : command === 'allow' || command === 'revoke'
          ? 'ncfai ' + command + ' --to "Dana"'
          : 'ncfai notify --to "Dana" --text "Build finished"',
  };
}
async function run() {
  if (!Object.hasOwn(usage, command)) return invalid('Choose notify, compact, allow or revoke.');
  const parsed = parseArgs({
    args,
    tokens: true,
    options: {
      to: { type: 'string' },
      agent: { type: 'string' },
      node: { type: 'string' },
      text: { type: 'string' },
      'operation-id': { type: 'string' },
      'wait-ms': { type: 'string' },
    },
  });
  const {
    to: recipient,
    agent,
    node,
    text,
    'operation-id': operation,
    'wait-ms': wait,
  } = parsed.values;
  if (parsed.tokens.length !== Object.keys(parsed.values).length)
    return invalid('Specify each option once.');
  const compact = agent !== undefined;
  const to = agent ?? recipient;
  if (
    (compact && recipient !== undefined) ||
    (command === 'compact' && !compact) ||
    (command === 'notify' && compact)
  )
    return invalid('Use --agent for Compact or --to for notifications.');
  if (!to || to.trim() !== to || to.length > 120 || /[\x00-\x1f\x7f]/.test(to))
    return invalid('Specify a valid agent name (1–120 characters).');
  if (node !== undefined && !uuid.test(node)) return invalid('--node requires a node UUID.');
  if (command === 'notify' ? !text || text.length > 65536 : text !== undefined)
    return invalid('Only notify takes --text (1–65536 characters).');
  if (command !== 'compact' && (wait !== undefined || operation !== undefined))
    return invalid('Only compact accepts --wait-ms and --operation-id.');
  if (operation !== undefined && !uuid.test(operation))
    return invalid('Use the operationId returned by compact.');
  if (wait !== undefined && (!/^\d+$/.test(wait) || Number(wait) > 25000))
    return invalid('--wait-ms must be an integer from 0 to 25000.');
  const waitMs = Number(wait ?? 0);
  return execute({ compact, to, node, text, operation, waitMs }).catch(() => ({
    status: 'rejected',
    description: 'Check the local node and the owner’s permission for this action and agent.',
  }));
}
async function execute({ compact, to, node, text, operation, waitMs }) {
  const { url, nodeId } = JSON.parse(await readFile(path.join(directory, 'notify.json'), 'utf8'));
  if (
    typeof nodeId !== 'string' ||
    !uuid.test(nodeId) ||
    !/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url)
  )
    throw Error();
  const target = (node ?? nodeId).toLowerCase();
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        target,
        to
          .normalize('NFC')
          .toLowerCase()
          .replace(/\u03c2/g, '\u03c3')
          .replace(/ß/g, 'ss'),
      ]),
    )
    .digest('hex');
  const grants = path.join(directory, compact ? 'compact' : 'notifications');
  const file = path.join(grants, key);
  if (command === 'allow' || command === 'revoke') {
    if (!process.stdin.isTTY)
      return invalid('The owner must confirm this command in an interactive terminal.');
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try {
      if (
        (await prompt.question(
          'ncfai ' +
            command +
            (compact ? ' --agent ' : ' --to ') +
            JSON.stringify(to) +
            ' --node ' +
            target +
            ' [yes] ',
        )) !== 'yes'
      )
        throw Error();
    } finally {
      prompt.close();
    }
    if (command === 'allow') {
      await mkdir(grants, { recursive: true, mode: 0o700 });
      await writeFile(file, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
    } else await unlink(file);
    return { status: command === 'allow' ? 'allowed' : 'revoked' };
  }

  const secret = await readFile(file, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error();
  const id = operation?.toLowerCase() ?? randomUUID();
  try {
    const body = JSON.stringify({
      id,
      to,
      node: target,
      ...(compact ? { lookup: operation !== undefined, waitMs } : { text }),
    });
    // One dedicated loopback connection. Never follow redirects or retry a POST.
    const { status, result } = await new Promise((resolve, reject) => {
      const req = request(
        new URL(compact ? '/integrations/compact' : '/integrations/notify', url),
        {
          method: 'POST',
          agent: false,
          signal: AbortSignal.timeout(15000 + waitMs),
          headers: {
            authorization: 'Bearer ' + secret,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('error', reject);
          res.on('data', (chunk) => {
            data += chunk;
            if (data.length > 4096) res.destroy(new Error());
          });
          res.on('end', () => {
            try {
              resolve({ status: res.statusCode, result: JSON.parse(data) });
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    if (result.id === id) {
      if (status === 403 && result.status === 'rejected') return { status: 'rejected', id };
      if (status === 200 && !compact && result.status === 'accepted')
        return { status: 'accepted', id };
      if (
        status === 200 &&
        compact &&
        result.operationId === id &&
        ['pending', 'completed', 'failed', 'unsupported'].includes(result.status)
      )
        return { status: result.status, operationId: id };
    }
  } catch {
    // Admission is uncertain. Never replay a request on transport failure.
  }
  return compact
    ? {
        status: 'unknown',
        operationId: id,
        description: 'Check this operation with --operation-id. Do not start it again.',
      }
    : { status: 'unknown', id };
}
const result = await run().catch(() =>
  invalid('Unexpected option or missing value. Check the command syntax.'),
);
process.stdout.write(JSON.stringify(result) + '\n');
process.exitCode = ['unknown', 'pending'].includes(result.status)
  ? 2
  : ['rejected', 'failed', 'unsupported'].includes(result.status)
    ? 1
    : 0;
