import { handleYouTube } from './youtube.js';
import { handleAdmin } from './admin.js';
import { handleViewer } from './viewer.js';

const uploadFeed = 'https://squargraph-screen.vercel.app/api/uploads';

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith('/api/youtube/')) return handleYouTube(request, env);
    if (pathname.startsWith('/api/admin/')) return handleAdmin(request, env, ctx);
    if (pathname.startsWith('/api/me/')) return handleViewer(request, env);
    if (pathname !== '/api/uploads' && pathname !== '/api/uploads/') {
      return env.ASSETS.fetch(request);
    }

    if (!['GET', 'HEAD'].includes(request.method)) {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    return Response.redirect(uploadFeed, 307);
  },
};
