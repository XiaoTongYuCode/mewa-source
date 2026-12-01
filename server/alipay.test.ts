import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createSign } from "node:crypto";
import AdmZip from "adm-zip";
import { AlipayProviderError, createAlipayGateway, parseAlipayBill, yuanToFen, type AlipayClient } from "./alipay.js";

const key = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const env = { MEWA_ALIPAY_APP_ID: "2021005193695190", MEWA_ALIPAY_SELLER_ID: "2088000000000000", MEWA_ALIPAY_PRIVATE_KEY: key.privateKey, MEWA_ALIPAY_PUBLIC_KEY: key.publicKey, MEWA_PUBLIC_URL: "https://mewa.example.test" };
const fields = { app_id: env.MEWA_ALIPAY_APP_ID, seller_id: env.MEWA_ALIPAY_SELLER_ID, out_trade_no: "mewa-order-1", trade_no: "alipay-1", trade_status: "TRADE_SUCCESS", total_amount: "39.00", gmt_payment: "2026-10-14 12:00:00", subject: "Mewa + 套餐 %20" };
function sign(value: Record<string, string>) {
  return { ...value, sign_type: "RSA2", sign: createSign("RSA-SHA256").update(Object.keys(value).sort().map(k => `${k}=${value[k]}`).join("&")).sign(key.privateKey, "base64") };
}
test("RSA2 notification verifies unmodified form values and merchant/app identity", () => {
  const gateway = createAlipayGateway(env)!;
  const signed = sign(fields);
  assert.deepEqual(gateway.verifyNotification(signed), { outTradeNo: "mewa-order-1", tradeNo: "alipay-1", status: "paid", amountFen: 3900, paidAt: "2026-10-14T04:00:00.000Z", sellerId: env.MEWA_ALIPAY_SELLER_ID });
  for (const modified of [{ ...signed, total_amount: "1.00" }, sign({ ...fields, app_id: "2021005193695191" }), sign({ ...fields, seller_id: "2088111111111111" }), { ...signed, sign_type: "RSA" }]) assert.throws(() => gateway.verifyNotification(modified), { code: "PAYMENT_SIGNATURE_INVALID" });
});
test("configuration fails closed and checkout signs server snapshot and fixed callbacks", async () => {
  assert.equal(createAlipayGateway({}), null);
  assert.throws(() => createAlipayGateway({ MEWA_ALIPAY_APP_ID: env.MEWA_ALIPAY_APP_ID }));
  assert.throws(() => createAlipayGateway({ ...env, MEWA_PUBLIC_URL: "http://example.com" }));
  const { url } = await createAlipayGateway(env)!.checkout({ id: "order-uuid", outTradeNo: "trade-1", amountFen: 3900, subject: "Mewa Plus", expiresAt: "2026-10-14T05:00:00Z" });
  const params = new URL(url).searchParams;
  assert.equal(new URL(url).origin, "https://openapi.alipay.com");
  assert.equal(params.get("method"), "alipay.trade.page.pay");
  assert.equal(params.get("notify_url"), "https://mewa.example.test/api/payments/alipay/notify");
  assert.equal(params.get("return_url"), "https://mewa.example.test/?paymentOrder=order-uuid");
  assert.equal(JSON.parse(params.get("biz_content")!).total_amount, "39.00");
  assert.equal(JSON.parse(params.get("biz_content")!).product_code, "FAST_INSTANT_TRADE_PAY");
  assert(params.get("sign"));
});
test("money parser preserves exact fen and rejects malformed values", () => {
  assert.equal(yuanToFen("0.29"), 29); assert.equal(yuanToFen("129"), 12900);
  for (const value of [39, "NaN", "0.001", "-1", "1e2", "Infinity", "1.000"]) assert.throws(() => yuanToFen(value));
});
test("gateway failures retain only diagnostic codes without exposing provider payloads", async () => {
  const client: AlipayClient = { pageExecute: () => "", checkNotifySignV2: () => true,
    async exec() { return { code: "40004", sub_code: "ACQ.SELLER_BALANCE_NOT_ENOUGH", traceId: "trace-123",
      msg: "private response", sub_msg: "signed request and buyer details", sign: "secret-signature" }; } };
  const gateway = createAlipayGateway(env, { client })!;
  await assert.rejects(gateway.refund({ outTradeNo: fields.out_trade_no, tradeNo: fields.trade_no,
    requestId: "refund-diagnostic", amountFen: 3900, reason: "unused" }), error => {
    assert(error instanceof AlipayProviderError);
    assert.equal(error.code, "PAYMENT_UNAVAILABLE");
    assert.equal(error.details, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(error.diagnostics)), {
      provider: "alipay", method: "alipay.trade.refund", source: "response",
      gatewayCode: "40004", subCode: "ACQ.SELLER_BALANCE_NOT_ENOUGH", traceId: "trace-123",
    });
    assert.doesNotMatch(JSON.stringify(error), /private response|signed request|buyer details|secret-signature/);
    return true;
  });
});
test("SDK failures extract bounded codes from raw errors and discard sensitive or malformed fields", async () => {
  const raw = JSON.stringify({ error_response: { code: "40002", sub_code: "isv.invalid-signature",
    sub_msg: "secret-signature and private request" }, sign: "secret-signature" });
  let failure: unknown = Object.assign(new Error("secret-signature and private request"), {
    code: "response-signature-verify-error", traceId: "trace-456", responseDataRaw: raw, responseHttpStatus: 502,
    responseHttpHeaders: { authorization: "secret-token" }, cause: Object.assign(new Error("secret-token"), { code: "ECONNRESET" }),
  });
  const client: AlipayClient = { pageExecute: () => "", checkNotifySignV2: () => true, async exec() { throw failure; } };
  const gateway = createAlipayGateway(env, { client })!;
  await assert.rejects(gateway.query(fields.out_trade_no), error => {
    assert(error instanceof AlipayProviderError);
    assert.deepEqual(JSON.parse(JSON.stringify(error.diagnostics)), {
      provider: "alipay", method: "alipay.trade.query", source: "sdk", gatewayCode: "40002",
      subCode: "isv.invalid-signature", sdkCode: "response-signature-verify-error",
      traceId: "trace-456", httpStatus: 502, transportCode: "ECONNRESET",
    });
    assert.equal(error.details, undefined);
    assert.doesNotMatch(JSON.stringify(error), /secret-signature|private request|secret-token|responseDataRaw|cause/);
    return true;
  });
  for (const responseDataRaw of ["not json", "x".repeat(65537),
    JSON.stringify({ error_response: { code: "40002\nprivate", sub_code: "isv.invalid-signature\nprivate" } })]) {
    failure = { responseDataRaw, code: "private data", traceId: "trace\nprivate", responseHttpStatus: 999,
      cause: { code: "private data" } };
    await assert.rejects(gateway.query(fields.out_trade_no), error => {
      assert(error instanceof AlipayProviderError);
      assert.deepEqual(JSON.parse(JSON.stringify(error.diagnostics)), {
        provider: "alipay", method: "alipay.trade.query", source: "sdk",
      });
      return true;
    });
  }
});
test("final refund refusal releases hold only after signed no-success query", async () => {
  let queryFails = false, alreadyPaid = false;
  const client: AlipayClient = { pageExecute: () => "", checkNotifySignV2: () => true, async exec(method) {
    if (method === "alipay.trade.refund") return { code: "40004", sub_code: "ACQ.TRADE_HAS_FINISHED" };
    if (queryFails) throw new Error("network unavailable");
    return alreadyPaid ? { code: "10000", ...fields, out_request_no: "refund-final", refund_amount: "39.00", refund_status: "REFUND_SUCCESS" } : { code: "10000" };
  } };
  const gateway = createAlipayGateway(env, { client })!;
  const input = { outTradeNo: fields.out_trade_no, tradeNo: fields.trade_no, requestId: "refund-final", amountFen: 3900, reason: "unused" };
  assert.equal((await gateway.refund(input)).status, "failed");
  alreadyPaid = true; assert.equal((await gateway.refund(input)).status, "succeeded");
  queryFails = true; await assert.rejects(gateway.refund(input), { code: "PAYMENT_UNAVAILABLE" });
});
test("provider query verifies signature and identity; uncertain refunds are queried", async () => {
  const calls: string[] = [];
  let answer: Record<string, unknown> = { code: "10000", ...fields };
  const client: AlipayClient = { pageExecute: () => "", checkNotifySignV2: () => true,
    async exec(method, params, options) {
      assert.equal(options.validateSign, true);
      if (method === "alipay.trade.fastpay.refund.query") {
        assert.deepEqual((params.bizContent as Record<string, unknown>).query_options, ["gmt_refund_pay"]);
      }
      calls.push(method); return answer;
    } };
  const gateway = createAlipayGateway(env, { client })!;
  assert.equal((await gateway.query(fields.out_trade_no))?.amountFen, 3900);
  answer = { code: "40004", sub_code: "ACQ.TRADE_NOT_EXIST" }; assert.equal(await gateway.query("missing"), null);
  answer = { code: "10000", ...fields, out_trade_no: "other" }; await assert.rejects(gateway.query(fields.out_trade_no));
  answer = { code: "10000", ...fields, out_request_no: "refund-1", refund_fee: "39.00", refund_amount: "39.00", fund_change: "N", refund_status: "REFUND_SUCCESS", gmt_refund_pay: "2026-10-15 00:00:01" };
  const input = { outTradeNo: fields.out_trade_no, tradeNo: fields.trade_no, requestId: "refund-1", amountFen: 3900, reason: "unused" };
  const refund = await gateway.refund(input);
  assert.equal(refund.status, "succeeded");
  assert.equal(refund.refundedAt, "2026-10-14T16:00:01.000Z");
  assert.equal(calls.at(-1), "alipay.trade.fastpay.refund.query");
  answer.refund_status = undefined; assert.equal((await gateway.refund(input)).status, "pending");
  answer.refund_amount = "1.00"; await assert.rejects(gateway.queryRefund(input));
});
const bill = "#支付宝交易账单\n支付宝交易号,商户订单号,业务类型,订单金额（元）,商品名称\ntrade-1,order-1,交易,39.00,\"Mewa, Plus\"\ntrade-1,order-1,退款,-39.00,Mewa\n#合计\n";
test("bill parser handles quoted CSV, signed refunds and rejects unknown format", () => {
  assert.deepEqual(parseAlipayBill(bill), [
    { type: "payment", tradeNo: "trade-1", outTradeNo: "order-1", amountFen: 3900, refundFen: 0 },
    { type: "refund", tradeNo: "trade-1", outTradeNo: "order-1", amountFen: 0, refundFen: 3900 },
  ]);
  assert.throws(() => parseAlipayBill("not a supported bill"), { code: "BILL_FORMAT_INVALID" });
  assert.throws(() => parseAlipayBill(bill.replace("退款,-39", "转账,-39")), { code: "BILL_FORMAT_INVALID" });
});
test("bill download requests HTTPS, limits archives, and rejects offsite download URLs", async () => {
  let downloadUrl = "https://dwbillcenter.alipay.com/downloadBillFile.resource?fileId=fixture";
  const zip = new AdmZip(); zip.addFile("交易明细.csv", Buffer.from(bill)); zip.addFile("汇总.csv", Buffer.from("ignored summary"));
  let requestCount = 0;
  const client: AlipayClient = { pageExecute: () => "", checkNotifySignV2: () => true, async exec(_method, params, opts) {
    assert.deepEqual(params, { bizContent: { bill_type: "trade", bill_date: "2026-10-13", secure: "true" } }); assert(opts.validateSign);
    return { code: "10000", bill_download_url: downloadUrl };
  } };
  const gateway = createAlipayGateway(env, { client, fetch: (async (_url, init) => { requestCount++; assert.equal(init?.redirect, "error"); return new Response(new Uint8Array(zip.toBuffer())); }) as typeof fetch })!;
  const result = await gateway.downloadBill("2026-10-13"); assert.equal(result.rows.length, 2); assert.equal(result.rawDigest?.length, 64);
  downloadUrl = "https://evil.example/bill"; await assert.rejects(gateway.downloadBill("2026-10-13")); assert.equal(requestCount, 1);
  downloadUrl = "http://dwbillcenter.alipay.com/bill"; await assert.rejects(gateway.downloadBill("2026-10-13")); assert.equal(requestCount, 1);
});
