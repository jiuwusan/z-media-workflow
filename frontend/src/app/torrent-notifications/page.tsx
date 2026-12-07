import { TorrentNotifications } from '../workflow/torrent-notifications';
import { WorkflowPage } from '../workflow/workflow-page';

export const metadata = { title: '种子通知 · 媒体工作流' };

export default function Page() {
  return (
    <WorkflowPage active="/torrent-notifications" title="种子通知" description="配置添加种子与下载完成时的 qBittorrent 通知。">
      <TorrentNotifications />
    </WorkflowPage>
  );
}
