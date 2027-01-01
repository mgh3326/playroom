// Reads a local folder, applies the upload rules and names each file's type.
import { lstat, readdir, readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { PLAY_CONFIG_FILE, PLAY_RESERVED, PlayConfigError, parsePlayConfig } from '../src/shared.js';

export const LIMITS = {
  files: 2000,
  fileBytes: 100_000_000,
  folderBytes: 300_000_000,
  bucketBytes: 2_000_000_000,
  minDays: 1,
  maxDays: 60,
};

/** A request the command turns down; the message is meant for the person. */
export class Refusal extends Error {}

export const formatBytes = (bytes) => {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  if (bytes >= 1e3) return `${(bytes / 1e3).toFixed(1)} kB`;
  return `${bytes} B`;
};

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.xml': 'application/xml',
  '.vtt': 'text/vtt; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
};

const ENCODINGS = { '.br': 'br', '.gz': 'gzip' };
// The files a Unity web build writes compressed. Any other .gz or .br is a
// download of its own and must reach the visitor still compressed.
const UNITY_COMPRESSED = ['.data', '.wasm', '.js', '.symbols.json', '.mem'];

const typeFor = (name) => TYPES[extname(name).toLowerCase()] ?? 'application/octet-stream';

export function describe(name) {
  const suffix = extname(name).toLowerCase();
  const inner = name.slice(0, -suffix.length);
  if (ENCODINGS[suffix] && UNITY_COMPRESSED.some((ext) => inner.toLowerCase().endsWith(ext))) {
    return { type: typeFor(inner), encoding: ENCODINGS[suffix] };
  }
  return { type: typeFor(name), encoding: null };
}

/** Lists the folder's files, or throws a Refusal naming the first broken rule. */
export async function scanFolder(dir) {
  const root = await stat(dir).catch(() => null);
  if (!root?.isDirectory()) throw new Refusal(`not a folder: ${dir}`);

  const files = [];
  let total = 0;
  async function walk(relative) {
    const names = (await readdir(join(dir, relative))).sort();
    for (const name of names) {
      const path = relative ? `${relative}/${name}` : name;
      if (!relative && PLAY_RESERVED.includes(name)) {
        throw new Refusal(`top-level "${name}" is reserved for play mode: ${path}`);
      }
      if (name.startsWith('.')) throw new Refusal(`dot files are not uploaded: ${path}`);
      if (name.includes('..')) throw new Refusal(`names with ".." are not uploaded: ${path}`);
      const abs = join(dir, path);
      const info = await lstat(abs);
      if (info.isSymbolicLink()) throw new Refusal(`links are not uploaded: ${path}`);
      if (info.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!info.isFile()) throw new Refusal(`not a regular file: ${path}`);
      if (files.length === LIMITS.files) throw new Refusal(`more than ${LIMITS.files} files`);
      if (info.size > LIMITS.fileBytes) {
        throw new Refusal(`file above ${formatBytes(LIMITS.fileBytes)}: ${path} (${formatBytes(info.size)})`);
      }
      total += info.size;
      if (total > LIMITS.folderBytes) throw new Refusal(`folder above ${formatBytes(LIMITS.folderBytes)} in total`);
      files.push({ path, abs, size: info.size, ...describe(name) });
    }
  }
  await walk('');
  if (!files.some((file) => file.path === 'index.html')) throw new Refusal('the folder needs an index.html');
  const configFile = files.find((file) => file.path === PLAY_CONFIG_FILE);
  if (configFile) {
    if (configFile.size > 100_000) throw new Refusal(`${PLAY_CONFIG_FILE} is above 100 kB`);
    let text;
    try {
      text = await readFile(configFile.abs, 'utf8');
    } catch {
      throw new Refusal(`cannot read ${PLAY_CONFIG_FILE}`);
    }
    try {
      parsePlayConfig(text);
    } catch (error) {
      if (error instanceof PlayConfigError) throw new Refusal(`${PLAY_CONFIG_FILE}: ${error.message}`);
      throw error;
    }
  }
  return { files, total };
}
