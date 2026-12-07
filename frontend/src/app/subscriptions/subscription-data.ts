export type SubscriptionArticle = {
  id: string;
  title: string;
  date: string | null;
  link: string | null;
};

export type SubscriptionFeed = {
  path: string;
  name: string;
  articles: SubscriptionArticle[];
};

export const INITIAL_LOAD_ERROR = '暂时无法读取订阅，请稍后重试。';

export async function responseErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = await response.json() as { message?: unknown } | null;
    if (typeof body?.message === 'string' && body.message.trim()) return body.message;
  } catch {
    // A reverse proxy can return a non-JSON error page.
  }
  return fallback;
}

export function articleLink(value: string | null): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    return undefined;
  }
}
