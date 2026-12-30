import { promisify } from 'node:util';
import { gzip } from 'node:zlib';

const compress = promisify(gzip);

// Only finalized public scripts and styles participate. Keep the original
// bytes for integrity checks, uncompressed clients and version recovery.
export async function encodeStaticAssets(assets) {
  await Promise.all([...assets].map(async (asset) => {
    if (asset.data.length < 1024 || !/^text\/(?:javascript|css);/.test(asset.type)) return;
    const encoded = await compress(asset.data, { level: 5 });
    if (encoded.length < asset.data.length) asset.gzip = encoded;
  }));
}

export function acceptsGzip(header) {
  if (!header) return false;
  const weights = new Map();
  for (const item of header.toLowerCase().split(',')) {
    const [coding, parameter, ...extra] = item.split(';').map((part) => part.trim());
    if (!['gzip', '*', 'identity'].includes(coding)) continue;
    const value = parameter === undefined ? 1 : Number(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.exec(parameter)?.[1] ?? 0);
    weights.set(coding, extra.length ? 0 : Math.min(value, weights.get(coding) ?? 1));
  }
  const quality = weights.get('gzip') ?? weights.get('*') ?? 0;
  return quality > 0 && quality >= (weights.get('identity') ?? 0);
}
