import { TorrentCleanup } from '../workflow/torrent-cleanup';
import { WorkflowPage } from '../workflow/workflow-page';

export const metadata = { title: '种子清理 · 媒体工作流' };

export default function Page() {
  return (
    <WorkflowPage active="/torrent-cleanup" title="种子清理" description="预览并核对待清理的种子，再提交清理任务。">
      <TorrentCleanup />
    </WorkflowPage>
  );
}
