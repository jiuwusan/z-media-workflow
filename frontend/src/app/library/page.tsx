import { MediaBrowser } from '../workflow/media-browser';
import { WorkflowPage } from '../workflow/workflow-page';

export const metadata = { title: '媒体库 · 媒体工作流' };

export default function Page() {
  return (
    <WorkflowPage active="/library" title="媒体库" description="浏览 Jellyfin 的电影与电视剧，手动纠正媒体元数据。">
      <MediaBrowser />
    </WorkflowPage>
  );
}
