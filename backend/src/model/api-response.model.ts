/** HTTP 响应体中的业务状态码，供前端判断请求结果。 */
export enum ApiCode {
  Success = 200,
  InvalidRequest = 1400,
  Unauthenticated = 1401,
  Forbidden = 1403,
  NotFound = 1404,
  Conflict = 1409,
  SessionReplaced = 1410,
  UnsupportedMediaType = 1415,
  TooManyRequests = 1429,
  InternalError = 1500,
  Unavailable = 1503,
  InvalidCredentials = 2401,
  SubscriptionDisabled = 2410,
  ClientVersionTooOld = 2426,
}

/** API 的统一 JSON 响应，接口没有额外内容时省略 data。 */
export interface ApiResponse<T = unknown> {
  code: ApiCode;
  message: string;
  data?: T;
}
