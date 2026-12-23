// Self-contained entry point. The launcher supplies the private integration directory.
import { parseArgs } from 'node:util';
import { readFile, writeFile, mkdir, unlink } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';

const [directory, command, ...args] = process.argv.slice(2);
async function run() {
  const {
    values: { to, node, text },
  } = parseArgs({
    args,
    options: { to: { type: 'string' }, node: { type: 'string' }, text: { type: 'string' } },
  });
  if (
    !to ||
    to.trim() !== to ||
    to.length > 120 ||
    /[\x00-\x1f\x7f]/.test(to) ||
    (node !== undefined && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(node))
  )
    throw Error();
  const { url, nodeId } = JSON.parse(await readFile(path.join(directory, 'notify.json'), 'utf8'));
  if (typeof nodeId !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(url)) throw Error();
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
  const grants = path.join(directory, 'notifications');
  const file = path.join(grants, key);
  if (command === 'allow' || command === 'revoke') {
    if (!process.stdin.isTTY || text !== undefined) throw Error();
    const prompt = createInterface({ input: process.stdin, output: process.stderr });
    try {
      if (
        (await prompt.question(
          'ncfai ' + command + ' --to ' + JSON.stringify(to) + ' --node ' + target + ' [yes] ',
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
  if (command !== 'notify' || !text || text.length > 65536) throw Error();
  const secret = await readFile(file, 'utf8');
  if (!/^[a-f0-9]{64}$/.test(secret)) throw Error();
  const id = randomUUID();
  try {
    const response = await fetch(new URL('/integrations/notify', url), {
      method: 'POST',
      headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
      body: JSON.stringify({ id, to, node: target, text }),
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    const result = await response.json();
    if (
      result.id === id &&
      ((response.ok && result.status === 'accepted') ||
        (response.status === 403 && result.status === 'rejected'))
    )
      return { status: result.status, id };
  } catch {
    /* A missing response does not prove rejection. */
  }
  return { status: 'unknown', id };
}
const result = await run().catch(() => ({ status: 'rejected' }));
process.stdout.write(JSON.stringify(result) + '\n');
process.exitCode = result.status === 'unknown' ? 2 : result.status === 'rejected' ? 1 : 0;
