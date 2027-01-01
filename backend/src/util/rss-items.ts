/** 判断值是否为普通 JSON 对象（非 null、非数组）。 */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
