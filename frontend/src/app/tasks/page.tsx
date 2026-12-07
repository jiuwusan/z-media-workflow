import { TaskManager } from '../workflow/task-manager';
import { WorkflowPage } from '../workflow/workflow-page';

export const metadata = { title: '任务管理 · 媒体工作流' };

export default async function Page({ searchParams }: { searchParams: Promise<{ id?: string | string[] }> }) {
  const { id } = await searchParams;
  return (
    <WorkflowPage active="/tasks" title="任务管理" description="查看媒体工作流的执行进度、处理结果和待确认项。">
      <TaskManager initialId={typeof id === 'string' ? id : undefined} />
    </WorkflowPage>
  );
}
