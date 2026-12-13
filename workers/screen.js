const uploadFeed = 'https://axischronicle.vercel.app/api/uploads';

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname !== '/api/uploads' && pathname !== '/api/uploads/') {
      return env.ASSETS.fetch(request);
    }

    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    try {
      const source = await fetch(uploadFeed, {
        method: request.method,
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(20000),
      });
      if (source.ok && source.headers.get('Content-Type')?.startsWith('application/json')) {
        return new Response(source.body, {
          status: source.status,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': source.headers.get('Cache-Control') ?? 'no-cache',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
    } catch {
      // A temporary origin error should be handled by the page's feed status.
    }
    return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
  },
};
