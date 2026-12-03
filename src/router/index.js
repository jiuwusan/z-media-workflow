import Router from '@koa/router';
import { authenticationMiddleware } from '../middleware/auth.js';
import { authController } from '../controller/auth.js';
import { workflowController } from '../controller/workflow.js';
import { qbittorrentController } from '../controller/qbittorrent.js';
import { systemController } from '../controller/system.js';
import { historyController, recoveryController } from '../controller/administration.js';
import { configurationController } from '../controller/configuration.js';
import { lifecycleController } from '../controller/lifecycle.js';
import { rssRulesController } from '../controller/rss-rules.js';
export function createRouter(config, services) {
  const router = new Router();
  const auth = authController(config, services.auth), workflow = workflowController(services.workflow, services.mediaLibrary, services.jellyfin, services.rssRules), qbt = qbittorrentController(services.qbittorrent, config), system = systemController(config, services);
  const { admin, webhook, cleanup: cleanupAuth } = authenticationMiddleware(services.auth);
  const history = historyController(services), recovery = recoveryController(services.recovery);
  const configuration = configurationController(services.configuration);
  const lifecycle = lifecycleController(services);
  router.get('/health', lifecycle.health);
  router.get('/api/service/status', admin, lifecycle.status);
  router.post('/api/service/restart', admin, lifecycle.restart);
  router.post('/api/auth/login', auth.login);
  if(services.recovery){
    router.get('/api/auth/recovery/context',recovery.context);
    router.post('/api/auth/recovery/verify',recovery.verify);
    router.post('/api/auth/recovery/reset',recovery.reset);
  }
  router.get('/api/auth/session', admin, auth.session);
  router.post('/api/auth/logout', admin, auth.logout);
  router.get('/api/dashboard', admin, system.dashboard);
  router.post('/api/connections/check', admin, system.check);
  router.get('/api/notifications/context', admin, system.notifications);
  if (services.rssRules) {
    const rules = rssRulesController(services.rssRules);
    router.get('/api/download-rules', admin, rules.list);
    router.post('/api/download-rules', admin, rules.create);
    router.post('/api/download-rules/reorder', admin, rules.reorder);
    router.get('/api/download-rules/history', admin, rules.history);
    router.put('/api/download-rules/settings', admin, rules.settings);
    router.post('/api/download-rules/run', admin, rules.run);
    router.get('/api/download-rules/runs/:id', admin, rules.job);
    router.put('/api/download-rules/:id', admin, rules.edit);
    router.patch('/api/download-rules/:id', admin, rules.toggle);
    router.delete('/api/download-rules/:id', admin, rules.remove);
    router.post('/api/download-rules/reviews/:id', admin, rules.review);
  }
  router.get('/api/config', admin, configuration.get);
  router.post('/api/config/secret', admin, configuration.secret);
  router.get('/api/config/history',admin,history.configuration);
  router.put('/api/config', admin, configuration.save);
  router.get('/api/qbittorrent/completion-notification', admin, qbt.completionNotification);
  router.get('/api/qbittorrent/added-notification', admin, qbt.addedNotification);
  if(services.qbittorrent?.history){
    router.get('/api/qbittorrent/cleanup-history',admin,history.cleanup);
    router.get('/api/qbittorrent/cleanup-history/:id',admin,history.cleanupDetail);
  }
  router.put('/api/qbittorrent/added-notification', admin, qbt.setAddedNotification);
  router.put('/api/qbittorrent/completion-notification', admin, qbt.setCompletionNotification);
  router.get('/api/qbittorrent/rss', admin, qbt.rss);
  router.get('/api/qbittorrent/torrents', admin, qbt.torrents);
  router.get('/api/qbittorrent/naming-settings', admin, qbt.namingSettings);
  router.put('/api/qbittorrent/naming-settings', admin, qbt.saveNamingSettings);
  router.get('/api/qbittorrent/cleanup-settings', admin, qbt.cleanupSettings);
  router.put('/api/qbittorrent/cleanup-settings', admin, qbt.saveCleanupSettings);
  router.post('/api/qbittorrent/cleanup-missing-files', cleanupAuth, qbt.cleanupMissingFiles);
  router.get('/api/qbittorrent/categories', admin, qbt.categories);
  router.get('/api/qbittorrent/rss/rules', admin, qbt.rules);
  router.post('/api/qbittorrent/rss/feeds', admin, qbt.addFeed);
  router.delete('/api/qbittorrent/rss/feeds', admin, qbt.removeFeed);
  router.post('/api/qbittorrent/rss/refresh', admin, qbt.refresh);
  router.put('/api/qbittorrent/rss/rules/:name', admin, qbt.setRule);
  router.delete('/api/qbittorrent/rss/rules/:name', admin, qbt.removeRule);
  router.post('/api/webhooks/qbittorrent/completed', webhook, workflow.completed);
  router.post('/api/webhooks/qbittorrent/added', webhook, workflow.added);
  router.get('/api/media/unidentified', admin, workflow.unidentified);
  router.get('/api/media/libraries', admin, workflow.libraries);
  router.get('/api/media/items', admin, workflow.media);
  router.get('/api/media/:itemId/poster', admin, workflow.poster);
  router.post('/api/media/:itemId/identify', admin, workflow.identify);
  router.get('/api/workflows', admin, workflow.list);
  router.post('/api/workflows/scan', admin, workflow.scan);
  router.post('/api/workflows/check-torrents', admin, workflow.checkTorrents);
  router.get('/api/workflows/:jobId', admin, workflow.get);
  router.post('/api/workflows/:jobId/retry', admin, workflow.retry);
  router.post('/api/workflows/:jobId/confirm', admin, workflow.confirm);
  router.post('/api/workflows/:jobId/skip', admin, workflow.skip);
  router.post('/api/workflows/:jobId/search', admin, workflow.search);
  return router;
}
