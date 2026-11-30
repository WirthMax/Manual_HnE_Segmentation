// Thin wrappers around the server API.

const enc = encodeURIComponent;

async function errorText(r) {
  try {
    const j = await r.json();
    return j.error || r.statusText;
  } catch {
    return `${r.status} ${r.statusText}`;
  }
}

export async function listImages() {
  const r = await fetch('/api/images', { cache: 'no-store' });
  if (!r.ok) throw new Error(await errorText(r));
  return r.json();
}

/** Fetch an image and decode it off the main thread into an ImageBitmap. */
export async function loadImage(name) {
  const r = await fetch(`/api/image/${enc(name)}`);
  if (!r.ok) throw new Error(`${name}: ${await errorText(r)}`);
  const blob = await r.blob();
  return createImageBitmap(blob);
}

/**
 * Fetch a label mask. Returns {width, height, data: Uint16Array} or null if the
 * image has no mask yet. The server gzips the body; the browser inflates it.
 */
export async function loadMask(name) {
  const r = await fetch(`/api/mask/${enc(name)}`, { cache: 'no-store' });
  if (r.status === 204) return null;
  if (!r.ok) {
    const err = new Error(`${name}: ${await errorText(r)}`);
    err.status = r.status;
    throw err;
  }
  const width = Number(r.headers.get('X-Width'));
  const height = Number(r.headers.get('X-Height'));
  const buf = await r.arrayBuffer();
  if (buf.byteLength !== width * height * 2) throw new Error(`${name}: mask payload has the wrong size`);
  return { width, height, data: new Uint16Array(buf) };
}

async function gzip(typedArray) {
  if (typeof CompressionStream === 'undefined') return typedArray; // server accepts raw too
  const stream = new Blob([typedArray]).stream().pipeThrough(new CompressionStream('gzip'));
  return new Response(stream).arrayBuffer();
}

/** Save a uint16 label array. Resolves to the server response {n_cells, mask}. */
export async function saveMask(name, width, height, data) {
  const body = await gzip(data);
  const r = await fetch(`/api/mask/${enc(name)}`, {
    method: 'PUT',
    body,
    headers: { 'Content-Type': 'application/octet-stream', 'X-Width': String(width), 'X-Height': String(height) },
  });
  if (!r.ok) {
    const err = new Error(`${name}: ${await errorText(r)}`);
    err.status = r.status;
    throw err;
  }
  return r.json();
}
