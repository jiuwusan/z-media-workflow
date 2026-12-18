export type NotificationChannel = 'feishu' | 'dingtalk';

export type NotificationFormat = 'text' | 'markdown';

/** 业务模块提交给聚合通知服务的统一消息结构。 */
export type NotificationMessage = {
  /** 可选标题，提供时在飞书和钉钉中作为醒目标题展示。 */
  title?: string;
  /** 必填通知正文，支持纯文本或轻量 Markdown。 */
  content: string;
  /** 消息格式，默认 text。 */
  format?: NotificationFormat;
};

/** 单个通知渠道的发送结果明细。 */
export type NotificationChannelResult = {
  channel: NotificationChannel;
  ok: boolean;
  reason?: string;
};

/** 聚合通知发送结果，不中断业务主流程。 */
export type NotificationAggregateResult = {
  attempted: number;
  succeeded: number;
  results: NotificationChannelResult[];
};
