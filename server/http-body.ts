import type { IncomingMessage } from 'node:http';
import { object, RequestError } from './library.ts';

export class BodyError extends RequestError {
  code: string;
  constructor(status: number, code: string, message: string) {
    super(status, message);
    this.code = code;
  }
}

export async function readBody(req: IncomingMessage, limit: number) {
  const tooLarge = () => new BodyError(413, 'limit', 'The request body is too large.');
  if (Number(req.headers['content-length']) > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  // Keep the socket available to send a 413 for a chunked request too.
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

export async function readJsonObject(req: IncomingMessage, limit: number, allowEmpty = false) {
  const isJson = req.headers['content-type']?.split(';')[0].trim().toLowerCase() === 'application/json';
  if (!isJson && !allowEmpty) throw new BodyError(415, 'content_type', 'Send a JSON object.');
  const raw = await readBody(req, limit);
  if (!raw.length && allowEmpty) return {};
  if (!isJson) throw new BodyError(415, 'content_type', 'Send a JSON object.');
  try {
    return object(JSON.parse(raw.toString()));
  } catch {
    throw new BodyError(400, 'invalid', 'Invalid JSON object.');
  }
}
