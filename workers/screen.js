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

    return Response.redirect(uploadFeed, 307);
  },
};
