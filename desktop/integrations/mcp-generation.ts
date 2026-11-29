import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

// The generation only invalidates a cached transport. It confers no chat authority.
export async function mcpTransportIdentity(
  nodeFile: string,
  descriptor: { url: string; token: string },
) {
  let generation = '';
  try {
    generation = z
      .uuid()
      .parse(
        JSON.parse(
          await readFile(path.join(path.dirname(nodeFile), 'mcp-generation.json'), 'utf8'),
        ),
      );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return JSON.stringify([descriptor.url, descriptor.token, generation]);
}
