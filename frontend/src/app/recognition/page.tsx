import { MediaBrowser } from '../workflow/media-browser';
import { WorkflowPage } from '../workflow/workflow-page';

export const metadata = { title: '媒体识别 · 媒体工作流' };

export default function Page() {
  return (
    <WorkflowPage active="/recognition" title="媒体识别" description="预览或识别 Jellyfin 中尚未匹配的电影与电视剧。">
      <MediaBrowser recognition />
    </WorkflowPage>
  );
}
