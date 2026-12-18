import type { ReactNode } from 'react';
import { WorkspaceShell } from '../workspace-shell';

/** 让工具箱路由共用导航和账号操作。 */
export default function WorkspaceLayout({ children }: { children: ReactNode }) {
  return <WorkspaceShell>{children}</WorkspaceShell>;
}
