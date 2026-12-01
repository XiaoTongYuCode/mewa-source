import test from "node:test";
import assert from "node:assert/strict";
import { SendSmsVerifyCodeResponse, SendSmsVerifyCodeResponseBody, type SendSmsVerifyCodeRequest } from "@alicloud/dypnsapi20170525";
import { createSmsCodeSender, smsFailureDetails } from "./sms.js";

const env = { MEWA_ALIYUN_SMS_ACCESS_KEY_ID: "test-id", MEWA_ALIYUN_SMS_ACCESS_KEY_SECRET: "test-secret", MEWA_ALIYUN_SMS_SIGN_NAME: "test-sign", MEWA_ALIYUN_SMS_TEMPLATE_CODE: "100001" };
test("Aliyun SMS uses the +86 login template with the application's OTP and no returned secrets", async () => {
  const requests: SendSmsVerifyCodeRequest[] = [];
  const send = createSmsCodeSender(env, { async sendSmsVerifyCode(request) {
    requests.push(request);
    return new SendSmsVerifyCodeResponse({ body: new SendSmsVerifyCodeResponseBody({ code: "OK", success: true, model: { verifyCode: "123456", bizId: "test-biz" } }) });
  } });
  assert.equal(await send("+8613800138000", "123456"), undefined);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.countryCode, "86");
  assert.equal(request.phoneNumber, "13800138000");
  assert.equal(request.templateCode, "100001");
  assert.deepEqual(JSON.parse(request.templateParam!), { code: "123456", min: "10" });
  assert.equal(request.validTime, 600);
  assert.equal(request.interval, 60);
  assert.equal(request.returnVerifyCode, false);
  assert.equal(request.autoRetry, 0);
});

test("HTTP success without provider acceptance and transport failures cannot issue a valid code", async () => {
  for (const body of [{ code: "isv.BUSINESS_LIMIT_CONTROL", success: false }, { code: "OK", success: false }, { success: true }, {}]) {
    const send = createSmsCodeSender(env, { async sendSmsVerifyCode() { return new SendSmsVerifyCodeResponse({ body }); } });
    await assert.rejects(send("+8613800138000", "123456"));
  }
  let calls = 0;
  const send = createSmsCodeSender(env, { async sendSmsVerifyCode() {
    calls++;
    throw Object.assign(new Error("signed-url credential test-secret phone 13800138000 code 123456"), { code: "ETIMEDOUT" });
  } });
  await assert.rejects(send("+8613800138000", "123456"), error => {
    assert.deepEqual(smsFailureDetails(error), { code: "SMS_TRANSPORT_ERROR" });
    assert(!String(error).includes("123456"));
    return true;
  });
  assert.equal(calls, 1, "ambiguous sends must not be retried");
  assert.deepEqual(smsFailureDetails({ code: "injected-secret" }), { code: "SMS_TRANSPORT_ERROR" });
});

test("missing SMS config and invalid destinations fail closed without reaching the provider", async () => {
  let calls = 0;
  const client = { async sendSmsVerifyCode() { calls++; return new SendSmsVerifyCodeResponse(); } };
  await assert.rejects(createSmsCodeSender({}, client)("+8613800138000", "123456"), { code: "SMS_NOT_CONFIGURED" });
  for (const [phone, code] of [["13800138000", "123456"], ["+14155551234", "123456"], ["+8613800138000", "12345"]])
    await assert.rejects(createSmsCodeSender(env, client)(phone, code), { code: "SMS_INVALID_INPUT" });
  assert.equal(calls, 0);
  // Exercise the official SDK's real constructor under Node ESM without sending.
  assert.equal(typeof createSmsCodeSender(env), "function");
});
