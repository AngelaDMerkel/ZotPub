import { createHash } from 'node:crypto';
import { createReadStream, readFileSync, realpathSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { ServerResponse } from 'node:http';

const mime: Record<string, string> = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml',
  '.ftl': 'text/plain',
  '.csl': 'application/xml',
};
const basePolicy =
  "default-src 'self'; connect-src 'self' blob:; img-src 'self' blob: data:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:; frame-src 'self' blob:; object-src 'none'; form-action 'self'; frame-ancestors 'self'";
export function webPolicy(inline: string[] = [], reader = false) {
  // The reader sets a same-origin base for bundled resources and evaluates its
  // packaged Dark Reader module in the snapshot frame. That frame's own CSP
  // excludes script sources, including inline scripts from the attachment.
  return basePolicy + "; base-uri " + (reader ? "'self'" : "'none'") +
    "; script-src 'self' 'wasm-unsafe-eval' " + (reader ? "'unsafe-eval' " : '') + inline.join(' ');
}
const htmlPolicies = new Map<string, string>();
export async function staticAsset(res: ServerResponse, method: string, publicDir: string, path: string) {
  if (!path.startsWith('/static/web-library/')) return false;
  let file: string;
  try {
    const root = realpathSync(resolve(publicDir, 'static/web-library')) + sep;
    file = realpathSync(resolve(publicDir, '.' + decodeURIComponent(path)));
    if (!file.startsWith(root) || !statSync(file).isFile()) return false;
  } catch {
    return false;
  }
  const type = mime[extname(file).toLowerCase()] || 'application/octet-stream';
  res.setHeader('Content-Type', type);
  if (type === 'text/html') {
    if (!htmlPolicies.has(file)) {
      const html = readFileSync(file, 'utf8');
      const inline = Array.from(html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi))
        .filter(([, attributes, code]) => !/\bsrc\s*=/i.test(attributes) && code.trim())
        .map(([, , code]) => "'sha256-" + createHash('sha256').update(code).digest('base64') + "'");
      htmlPolicies.set(file, webPolicy(inline, file === resolve(publicDir, 'static/web-library/reader/reader.html')));
    }
    res.setHeader('Content-Security-Policy', htmlPolicies.get(file)!);
  }
  res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
  res.setHeader('Content-Length', statSync(file).size);
  if (method === 'HEAD') res.end();
  else await pipeline(createReadStream(file), res);
  return true;
}
