/**
 * The Studio client files. `public/index.html` is the only list of client scripts: the server, the
 * static export and the tests all read it, so a new file cannot be forgotten in one of them.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

/** Data for the static demo is generated, so it never comes from the public folder. */
const GENERATED_SCRIPT = 'demo-data.js';

/** Script paths in load order, relative to the public folder. */
export function studioScripts(indexHtml) {
  return [...String(indexHtml).matchAll(/<script src="\.\/((?:[a-z0-9-]+\/)?[a-z0-9-]+\.js)"><\/script>/g)]
    .map((match) => match[1])
    .filter((file) => file !== GENERATED_SCRIPT);
}

/** Read the page, the stylesheet and every listed script. Returns `Map<relative path, Buffer>`. */
export async function readStudioAssets() {
  const indexHtml = await fs.readFile(path.join(PUBLIC_DIR, 'index.html'));
  const files = ['styles.css', ...studioScripts(indexHtml)];
  const contents = await Promise.all(files.map((file) => fs.readFile(path.join(PUBLIC_DIR, file))));
  return new Map([['index.html', indexHtml], ...files.map((file, index) => [file, contents[index]])]);
}
