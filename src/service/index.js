import { QbittorrentService } from './qbittorrent.js';
import { JellyfinService } from './jellyfin.js';
import { DeepseekService } from './deepseek.js';
import { MediaLibraryService } from './media-library.js';
import { WorkflowService } from './workflow.js';
import { AuthService } from './auth.js';
import { TorrentNamingService } from './torrent-naming.js';
import { AppError } from '../util/error.js';
import { WorkflowRepository } from '../storage/workflow-repository.js';
import { CursorRepository } from '../storage/cursor-repository.js';
import { ConfigurationService } from './configuration.js';
import { RecoveryService } from './recovery.js';
import { CleanupRepository } from '../storage/cleanup-repository.js';
import { sleep } from '../util/timing.js';
import { RssRuleEngine } from './rss-rule-engine.js';
import { RssTorrentService } from './rss-torrent.js';
import { RssRuleRepository } from '../storage/rss-rule-repository.js';
export function createServices(config,{autoStart=true}={}) {
  if(!config.store?.initialized)throw new AppError('请通过首次运行引导初始化数据库配置',503);
  const services = { qbittorrent: new QbittorrentService(config), jellyfin: new JellyfinService(config), deepseek: new DeepseekService(config), auth: new AuthService(config) };
  services.torrentNaming = new TorrentNamingService(config, services.qbittorrent, services.deepseek, [config.qbtKey, config.deepseekKey, config.adminPassword, config.workflowToken]);
  const database = config.store.database;
  try {
    services.database=database;
    services.configuration=new ConfigurationService(config);
    if(config.store)services.recovery=new RecoveryService(config.store);
    services.mediaLibrary = new MediaLibraryService(config, services.jellyfin,new CursorRepository(database,config.jellyfinUrl));
    services.qbittorrent.history=new CleanupRepository(database);services.qbittorrent.sourceUrl=config.qbtUrl;
    services.workflow = new WorkflowService(config, services, { repository: new WorkflowRepository(database, config),autoStart:false });
    services.rssRules = new RssRuleEngine({ repository: new RssRuleRepository(database, config.qbtUrl), torrent: new RssTorrentService(config), qbittorrent: services.qbittorrent, identify: title => services.deepseek.identifyRssSeries(title), model: config.deepseekModel });
    let startPromise;
    services.start=()=>startPromise??=(async()=>{
      try{services.qbittorrent.cleanupRunning=true;try{await services.qbittorrent.history.recover(services.qbittorrent,config.qbtUrl);}finally{services.qbittorrent.cleanupRunning=false;}services.rssRules.start();await services.workflow.start();}
      catch(error){services.workflow.storageError=error;services.workflow.ready=false;}
    })();
    services.close = async (timeoutMs=config.shutdownMs??30000) => {
      const end=Date.now()+timeoutMs;services.workflow.stopping=true;
      const rssDrained = services.rssRules.close(timeoutMs);
      while(services.qbittorrent.cleanupRunning&&Date.now()<end)await sleep(25);
      const drained=await services.workflow.close(Math.max(0,end-Date.now()))&&await rssDrained&&!services.qbittorrent.cleanupRunning;
      if(drained)database.close();return drained;
    };
    if(autoStart)services.start();
    return services;
  } catch (error) { database.close(); throw error; }
}
