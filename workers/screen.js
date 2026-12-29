import { handleYouTube } from './youtube.js';
import { handleAdmin, handleAdminPreview } from './admin.js';
import { handleViewer } from './viewer.js';
import { analyticsCron, collectAnalytics, purgeAnalytics } from './analytics.js';
import { purgeDrafts } from './admin-publishing.js';
import { uploadFeed } from './analytics-catalogue.js';
import { publishingCron, runPublishingCron } from './admin-scheduling.js';
import { runSocialPublishing } from './admin-social.js';
import { publicArchiveData } from './public-archive-data.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;
    const archive = publicArchiveData(request, pathname);
    if (archive) return archive;
    if (pathname === '/api/analytics/playback') return collectAnalytics(request, env, url);
    if (pathname.startsWith('/api/youtube/')) return handleYouTube(request, env);
    if (pathname.startsWith('/admin/preview/')) return handleAdminPreview(request, env);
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
  async scheduled(controller, env) {
    if (controller.cron === publishingCron) await Promise.all([
      runPublishingCron(controller, env),
      runSocialPublishing(env, Math.floor(controller.scheduledTime / 1000)),
    ]);
    else if (controller.cron === analyticsCron) {
      await Promise.all([
        purgeAnalytics(env.VIEWERS, controller.scheduledTime),
        purgeDrafts(env, Math.floor(controller.scheduledTime / 1000)),
      ]);
    }
  },
};
