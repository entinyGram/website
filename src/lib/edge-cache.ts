/**
 * Keeps rendered pages in the Cloudflare edge cache, so repeat visits skip the
 * render and its CPU time. Works on a real domain; on workers.dev it is a no-op.
 */
const TTL = 300;

declare const __BUILD_ID__: string;

export async function cachedPage(
  request: Request,
  variant: string,
  render: () => Promise<Response>,
  keep: (response: Response) => boolean = () => true,
): Promise<Response> {
  const cache = (globalThis.caches as unknown as { default?: Cache } | undefined)?.default;
  if (!cache || request.method !== 'GET') return render();

  // the build id keeps a new deploy from serving pages that point at old assets
  const url = new URL(request.url);
  url.searchParams.set('__page', `${typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev'}:${variant}`);
  const key = new Request(url);

  const hit = await cache.match(key);
  if (hit) {
    const response = new Response(hit.body, hit);
    const original = response.headers.get('X-Origin-Cache-Control');
    if (original) response.headers.set('Cache-Control', original);
    else response.headers.delete('Cache-Control');
    response.headers.delete('X-Origin-Cache-Control');
    response.headers.set('X-Page-Cache', 'HIT');
    return response;
  }

  const response = await render();
  const html = response.headers.get('Content-Type')?.includes('text/html');
  if (response.status !== 200 || !html || response.headers.has('Set-Cookie') || !keep(response)) return response;

  const copy = new Response(response.clone().body, response);
  copy.headers.set('X-Origin-Cache-Control', response.headers.get('Cache-Control') ?? '');
  copy.headers.set('Cache-Control', `public, max-age=${TTL}`);
  await cache.put(key, copy);
  return response;
}
