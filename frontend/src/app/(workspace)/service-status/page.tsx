import { redirect } from 'next/navigation';

/** 将原服务状态书签引导到现在展示状态的首页。 */
export default function ServiceStatusRedirect() {
  redirect('/');
}
