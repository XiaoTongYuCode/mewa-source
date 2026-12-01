export const number = (n: number, digits = 0) =>
  new Intl.NumberFormat("zh-CN", { maximumFractionDigits: digits }).format(n);
export const shortNumber = (n: number) =>
  n >= 1000000
    ? `${number(n / 1000000, 1)}M`
    : n >= 1000
      ? `${number(n / 1000, 1)}k`
      : number(n, 1);
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfter = 0,
  ) {
    super(message);
  }
}
export async function api<T>(
  path: string,
  body?: unknown,
  method = "POST",
): Promise<T> {
  const response = await fetch(`/api/billing-admin${path}`, {
    credentials: "same-origin",
    cache: "no-store",
    ...(body === undefined
      ? {}
      : {
          method,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok)
    throw new ApiError(
      data.error ?? "服务暂时不可用，请稍后重试。",
      response.status,
      Number(response.headers.get("Retry-After")) || 0,
    );
  return data;
}
export const message = (error: unknown) =>
  error instanceof Error ? error.message : "操作失败，请稍后重试。";
