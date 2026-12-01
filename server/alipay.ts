import { AlipaySdk } from "alipay-sdk";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import AdmZip from "adm-zip";
import { HttpError } from "./http-error.js";

export interface PaymentResult {
  outTradeNo: string;
  tradeNo: string;
  amountFen: number;
  status: "pending" | "paid" | "closed";
  paidAt?: string;
  sellerId?: string;
}
export interface RefundInput {
  outTradeNo: string;
  tradeNo: string;
  requestId: string;
  amountFen: number;
  reason: string;
}
export interface RefundResult {
  requestId: string;
  amountFen: number;
  status: "pending" | "succeeded" | "failed";
  tradeNo?: string;
  refundedAt?: string;
  failureCode?: string;
}
export interface PaymentBill {
  date: string;
  rows: { type: "payment" | "refund"; outTradeNo: string; tradeNo: string; amountFen: number; refundFen: number }[];
  rawDigest?: string;
}
export interface PaymentGateway {
  readonly available: boolean;
  checkout(order: { id: string; outTradeNo: string; amountFen: number; subject: string; expiresAt: string }): Promise<{ url: string }>;
  query(outTradeNo: string): Promise<PaymentResult | null>;
  close(outTradeNo: string): Promise<void>;
  verifyNotification(fields: Record<string, string>): PaymentResult;
  refund(input: RefundInput): Promise<RefundResult>;
  queryRefund(input: RefundInput): Promise<RefundResult | null>;
  downloadBill(date: string): Promise<PaymentBill>;
}

const invalid = () => new HttpError(502, "支付宝返回的数据无法核实，请稍后重试。", "PAYMENT_RESPONSE_INVALID");
const unavailable = () => new HttpError(503, "支付宝暂时不可用，订单状态将继续核实。", "PAYMENT_UNAVAILABLE");
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const diagnosticToken = (value: unknown): string | undefined =>
  typeof value === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(value) ? value : undefined;

// Separate from HttpError.details: these diagnostics belong in the operator audit,
// not the public API. Never retain SDK messages, sub_msg, raw bodies or signatures.
export class AlipayProviderError extends HttpError {
  readonly diagnostics: {
    provider: "alipay"; method: string; source: "response" | "sdk";
    gatewayCode?: string; subCode?: string; sdkCode?: string; transportCode?: string;
    httpStatus?: number; traceId?: string;
  };
  constructor(method: string, response?: unknown, sdkError?: unknown) {
    super(503, "支付宝暂时不可用，订单状态将继续核实。", "PAYMENT_UNAVAILABLE");
    const sdk = record(sdkError);
    let data = record(response);
    if (sdkError !== undefined && typeof sdk.responseDataRaw === "string" && sdk.responseDataRaw.length <= 65536) {
      try {
        const body = record(JSON.parse(sdk.responseDataRaw));
        data = record(body[`${method.replaceAll(".", "_")}_response`] ?? body.error_response);
      } catch { /* Malformed responses must not hide the original failure. */ }
    }
    this.diagnostics = {
      provider: "alipay", method, source: sdkError === undefined ? "response" : "sdk",
      gatewayCode: typeof data.code === "string" && /^\d{5}$/.test(data.code) ? data.code : undefined,
      subCode: diagnosticToken(data.sub_code),
      sdkCode: diagnosticToken(sdk.code),
      transportCode: diagnosticToken(record(sdk.cause).code),
      httpStatus: typeof sdk.responseHttpStatus === "number" && Number.isInteger(sdk.responseHttpStatus)
        && sdk.responseHttpStatus >= 100 && sdk.responseHttpStatus <= 599 ? sdk.responseHttpStatus : undefined,
      traceId: diagnosticToken(sdk.traceId ?? data.traceId),
    };
  }
}
export function yuanToFen(value: unknown): number {
  if (typeof value !== "string" || !/^\d{1,10}(?:\.\d{1,2})?$/.test(value)) throw invalid();
  const [whole, fraction = ""] = value.split(".");
  const n = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(n)) throw invalid();
  return n;
}
function fenToYuan(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0) throw invalid();
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, "0")}`;
}
function required(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw invalid();
  return value;
}
function paidAt(value: unknown): string | undefined {
  if (value === undefined) return;
  const text = required(value);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)) throw invalid();
  const date = new Date(text.replace(" ", "T") + "+08:00");
  if (!Number.isFinite(date.getTime())) throw invalid();
  return date.toISOString();
}
function parsePayment(data: Record<string, unknown>): PaymentResult {
  const status = data.trade_status === "WAIT_BUYER_PAY" ? "pending"
    : ["TRADE_SUCCESS", "TRADE_FINISHED"].includes(String(data.trade_status)) ? "paid"
    : data.trade_status === "TRADE_CLOSED" ? "closed" : null;
  if (!status) throw invalid();
  return { outTradeNo: required(data.out_trade_no), tradeNo: required(data.trade_no),
    amountFen: yuanToFen(data.total_amount), status, paidAt: paidAt(data.gmt_payment ?? data.send_pay_date),
    sellerId: typeof data.seller_id === "string" ? data.seller_id : undefined };
}

// Parse quoted CSV without interpreting spreadsheet formulae or persisting buyer details.
function csv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { if (quoted && text[i + 1] === '"') { field += '"'; i++; } else quoted = !quoted; }
    else if (c === "," && !quoted) { row.push(field.trim()); field = ""; }
    else if (c === "\n" && !quoted) { row.push(field.trim()); rows.push(row); row = []; field = ""; }
    else if (c !== "\r" || quoted) field += c;
  }
  if (quoted) throw invalid();
  if (field || row.length) { row.push(field.trim()); rows.push(row); }
  return rows;
}
export function parseAlipayBill(text: string): PaymentBill["rows"] {
  const records = csv(text.replace(/^\uFEFF/, ""));
  const headerIndex = records.findIndex(r => r.includes("支付宝交易号") && (r.includes("商户订单号") || r.includes("商家订单号")) && r.includes("业务类型"));
  if (headerIndex < 0) throw new HttpError(502, "支付宝账单格式无法识别，请人工核对原始账单。", "BILL_FORMAT_INVALID");
  const header = records[headerIndex].map(v => v.replace(/（/g, "(").replace(/）/g, ")"));
  const index = (...names: string[]) => header.findIndex(v => names.includes(v));
  const order = index("商户订单号", "商家订单号"), trade = index("支付宝交易号"), type = index("业务类型");
  const amount = index("订单金额(元)", "总金额(元)"), refund = index("退款金额(元)");
  if (amount < 0) throw invalid();
  const result: PaymentBill["rows"] = [];
  for (const r of records.slice(headerIndex + 1)) {
    if (!r.some(Boolean) || r[0]?.startsWith("#")) continue;
    if (!["交易", "退款"].includes(r[type])) throw new HttpError(502, "支付宝账单包含无法识别的业务类型。", "BILL_FORMAT_INVALID");
    const isRefund = r[type] === "退款";
    // Standard trade bills put negative order amounts on refund rows; some
    // merchant templates expose a separate refund column instead.
    const raw = isRefund && refund >= 0 ? r[refund] : r[amount];
    const cents = yuanToFen(isRefund ? raw?.replace(/^-/, "") : raw);
    result.push({ type: isRefund ? "refund" : "payment", outTradeNo: required(r[order]),
      tradeNo: required(r[trade]), amountFen: isRefund ? 0 : cents, refundFen: isRefund ? cents : 0 });
  }
  return result;
}

export interface AlipayClient {
  pageExecute(method: string, httpMethod: "GET", params: Record<string, unknown>): string;
  exec(method: string, params: Record<string, unknown>, options: { validateSign: boolean }): Promise<Record<string, unknown>>;
  checkNotifySignV2(fields: Record<string, string>): boolean;
}
export function createAlipayGateway(env: NodeJS.ProcessEnv, dependencies: {
  client?: AlipayClient; fetch?: typeof fetch;
} = {}): PaymentGateway | null {
  const appId = env.MEWA_ALIPAY_APP_ID?.trim(), sellerId = env.MEWA_ALIPAY_SELLER_ID?.trim();
  if (!appId && !sellerId && !env.MEWA_ALIPAY_PRIVATE_KEY_PATH && !env.MEWA_ALIPAY_PRIVATE_KEY) return null;
  const configError = () => new Error("支付宝配置不完整：需要 AppID、商户 UID、私钥、公钥或证书及 HTTPS MEWA_PUBLIC_URL。");
  const publicUrl = env.MEWA_PUBLIC_URL;
  if (!appId || !/^\d{16}$/.test(appId) || !sellerId || !/^2088\d{12}$/.test(sellerId) || !publicUrl) throw configError();
  const base = new URL(publicUrl);
  if (base.protocol !== "https:" || base.username || base.password || base.pathname !== "/" || base.search || base.hash) throw configError();
  const privateKey = env.MEWA_ALIPAY_PRIVATE_KEY_PATH ? readFileSync(env.MEWA_ALIPAY_PRIVATE_KEY_PATH, "utf8") : env.MEWA_ALIPAY_PRIVATE_KEY;
  const alipayPublicKey = env.MEWA_ALIPAY_PUBLIC_KEY_PATH ? readFileSync(env.MEWA_ALIPAY_PUBLIC_KEY_PATH, "utf8") : env.MEWA_ALIPAY_PUBLIC_KEY;
  const appCertPath = env.MEWA_ALIPAY_APP_CERT_PATH, alipayPublicCertPath = env.MEWA_ALIPAY_PUBLIC_CERT_PATH, alipayRootCertPath = env.MEWA_ALIPAY_ROOT_CERT_PATH;
  if (!privateKey || (!alipayPublicKey && !(appCertPath && alipayPublicCertPath && alipayRootCertPath))) throw configError();
  if ([appCertPath, alipayPublicCertPath, alipayRootCertPath].some(Boolean) && ![appCertPath, alipayPublicCertPath, alipayRootCertPath].every(Boolean)) throw configError();
  const gateway = env.MEWA_ALIPAY_SANDBOX === "true" ? "https://openapi-sandbox.dl.alipaydev.com/gateway.do" : "https://openapi.alipay.com/gateway.do";
  const client: AlipayClient = dependencies.client ?? new AlipaySdk({ appId, privateKey, alipayPublicKey,
    appCertPath, alipayPublicCertPath, alipayRootCertPath, gateway, signType: "RSA2", camelcase: false,
    keyType: privateKey.includes("BEGIN RSA PRIVATE KEY") ? "PKCS1" : "PKCS8", timeout: 10000 });
  const fetcher = dependencies.fetch ?? fetch;
  async function call(method: string, bizContent: Record<string, unknown>) {
    try { return await client.exec(method, { bizContent }, { validateSign: true }); }
    catch (error) { throw new AlipayProviderError(method, undefined, error); }
  }
  function success(method: string, data: Record<string, unknown>) {
    if (data.code !== "10000") throw new AlipayProviderError(method, data);
    return data;
  }
  function identity(data: Record<string, unknown>, outTradeNo: string, tradeNo?: string) {
    if (data.out_trade_no !== outTradeNo || (tradeNo && data.trade_no !== tradeNo) || (data.seller_id && data.seller_id !== sellerId)) throw invalid();
  }
  async function queryRefund(input: RefundInput): Promise<RefundResult | null> {
    const d = await call("alipay.trade.fastpay.refund.query", { out_trade_no: input.outTradeNo, trade_no: input.tradeNo,
      out_request_no: input.requestId, query_options: ["gmt_refund_pay"] });
    if (["ACQ.TRADE_NOT_EXIST", "ACQ.REFUND_NOT_EXIST"].includes(String(d.sub_code))) return null;
    success("alipay.trade.fastpay.refund.query", d);
    // An absent refund_status is the documented "not received / unsuccessful"
    // outcome. The durable intent can retry the same out_request_no safely.
    if (!d.refund_status) {
      if ((d.out_trade_no && d.out_trade_no !== input.outTradeNo) || (d.trade_no && d.trade_no !== input.tradeNo) ||
        (d.out_request_no && d.out_request_no !== input.requestId) || (d.refund_amount && yuanToFen(d.refund_amount) !== input.amountFen)) throw invalid();
      return null;
    }
    identity(d, input.outTradeNo, input.tradeNo);
    if (d.out_request_no !== input.requestId || yuanToFen(d.refund_amount) !== input.amountFen) throw invalid();
    return { requestId: input.requestId, amountFen: input.amountFen, tradeNo: input.tradeNo,
      status: d.refund_status === "REFUND_SUCCESS" ? "succeeded" : "pending", refundedAt: paidAt(d.gmt_refund_pay) };
  }
  return {
    available: true,
    async checkout(order) {
      const returnUrl = new URL(base); returnUrl.searchParams.set("paymentOrder", order.id);
      const expires = new Date(order.expiresAt);
      if (!Number.isFinite(expires.getTime())) throw invalid();
      const local = new Date(expires.getTime() + 8 * 3600000).toISOString().slice(0, 19).replace("T", " ");
      return { url: client.pageExecute("alipay.trade.page.pay", "GET", {
        notifyUrl: new URL("/api/payments/alipay/notify", base).href, returnUrl: returnUrl.href,
        bizContent: { out_trade_no: order.outTradeNo, total_amount: fenToYuan(order.amountFen), subject: order.subject,
          product_code: "FAST_INSTANT_TRADE_PAY", time_expire: local, seller_id: sellerId },
      }) };
    },
    async query(outTradeNo) {
      const d = await call("alipay.trade.query", { out_trade_no: outTradeNo });
      if (d.sub_code === "ACQ.TRADE_NOT_EXIST") return null;
      success("alipay.trade.query", d); identity(d, outTradeNo); return parsePayment(d);
    },
    async close(outTradeNo) {
      const d = await call("alipay.trade.close", { out_trade_no: outTradeNo });
      if (["ACQ.TRADE_NOT_EXIST", "ACQ.TRADE_STATUS_ERROR"].includes(String(d.sub_code))) return;
      success("alipay.trade.close", d); identity(d, outTradeNo);
    },
    verifyNotification(fields) {
      if (fields.sign_type !== "RSA2" || fields.app_id !== appId || fields.seller_id !== sellerId || !fields.sign || !client.checkNotifySignV2(fields)) throw new HttpError(400, "支付通知验证失败。", "PAYMENT_SIGNATURE_INVALID");
      return parsePayment(fields);
    },
    async refund(input) {
      const response = await call("alipay.trade.refund", { out_trade_no: input.outTradeNo, trade_no: input.tradeNo,
        out_request_no: input.requestId, refund_amount: fenToYuan(input.amountFen), refund_reason: input.reason });
      // Release the hold only for a documented final refusal, after a signed
      // query confirms this request did not already succeed. Network errors,
      // balance shortage and ambiguous trade states must remain pending.
      if (response.code === "40004" && ["ACQ.TRADE_HAS_FINISHED", "ACQ.ONLINE_TRADE_VOUCHER_NOT_ALLOW_REFUND", "ACQ.BUYER_NOT_EXIST"].includes(String(response.sub_code))) {
        return await queryRefund(input) ?? { requestId: input.requestId, amountFen: input.amountFen, tradeNo: input.tradeNo,
          status: "failed", failureCode: String(response.sub_code) };
      }
      const d = success("alipay.trade.refund", response);
      identity(d, input.outTradeNo, input.tradeNo);
      if (yuanToFen(d.refund_fee) !== input.amountFen) throw invalid();
      if (d.fund_change === "Y") return { requestId: input.requestId, amountFen: input.amountFen, status: "succeeded", tradeNo: input.tradeNo, refundedAt: paidAt(d.gmt_refund_pay) };
      return await queryRefund(input) ?? { requestId: input.requestId, amountFen: input.amountFen, status: "pending" };
    },
    queryRefund,
    async downloadBill(date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw invalid();
      const d = await call("alipay.data.dataservice.bill.downloadurl.query", { bill_type: "trade", bill_date: date, secure: "true" });
      if (d.sub_code === "NO_BILL_DATA") return { date, rows: [] };
      if (d.sub_code === "BILL_NOT_EXIST") throw new HttpError(503, "支付宝账单尚未生成，请稍后重试。", "BILL_NOT_READY");
      success("alipay.data.dataservice.bill.downloadurl.query", d);
      const url = new URL(required(d.bill_download_url));
      if (url.protocol !== "https:" || url.hostname !== "dwbillcenter.alipay.com" || url.port || url.username || url.password) throw invalid();
      const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(15000) });
      if (!response.ok || !response.body || Number(response.headers.get("content-length") ?? 0) > 10_000_000) throw unavailable();
      const reader = response.body.getReader(), chunks: Uint8Array[] = []; let length = 0;
      try { while (true) { const { value, done } = await reader.read(); if (done) break; length += value.length;
        if (length > 10_000_000) throw invalid(); chunks.push(value); } }
      finally { await reader.cancel(); }
      const zipBytes = Buffer.concat(chunks), entries = new AdmZip(zipBytes).getEntries();
      if (entries.length > 50 || entries.reduce((n, e) => n + e.header.size, 0) > 20_000_000) throw invalid();
      const files = entries.filter(e => !e.isDirectory && e.entryName.endsWith(".csv") && !e.entryName.includes("汇总"));
      if (!files.length) throw invalid();
      const rows: PaymentBill["rows"] = [];
      for (const file of files) {
        const bytes = file.getData();
        if (bytes.length > 20_000_000) throw invalid();
        let text: string;
        try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
        catch { text = new TextDecoder("gb18030", { fatal: true }).decode(bytes); }
        rows.push(...parseAlipayBill(text));
      }
      return { date, rows, rawDigest: createHash("sha256").update(zipBytes).digest("hex") };
    },
  };
}
