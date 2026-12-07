import { TorrentNaming } from '../workflow/torrent-naming';
import { WorkflowPage } from '../workflow/workflow-page';

export const metadata = { title: '命名检查 · 媒体工作流' };

export default function Page() {
  return (
    <WorkflowPage active="/torrent-naming" title="命名检查" description="设置自动命名分类，预览并应用种子内文件名变更。">
      <TorrentNaming />
    </WorkflowPage>
  );
}
