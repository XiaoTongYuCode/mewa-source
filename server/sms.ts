import SDK, { SendSmsVerifyCodeRequest, type SendSmsVerifyCodeResponse } from "@alicloud/dypnsapi20170525";
import { $OpenApiUtil } from "@alicloud/openapi-core";

// The official SDK publishes CommonJS; support both Node ESM and bundled imports.
const Client = (SDK as unknown as { default?: typeof SDK }).default ?? SDK;
type SmsClient = { sendSmsVerifyCode(request: SendSmsVerifyCodeRequest): Promise<SendSmsVerifyCodeResponse> };
const knownCodes = new Set([
  "SMS_NOT_CONFIGURED", "SMS_NOT_ACCEPTED", "SMS_INVALID_INPUT", "SMS_TRANSPORT_ERROR",
  "isv.BUSINESS_LIMIT_CONTROL", "isv.MOBILE_NUMBER_ILLEGAL", "isv.SMS_SIGNATURE_ILLEGAL",
  "isv.SMS_TEMPLATE_ILLEGAL", "isv.AMOUNT_NOT_ENOUGH", "isv.PRODUCT_UN_SUBSCRIPT",
  "isv.ACCOUNT_ABNORMAL", "InvalidAccessKeyId.NotFound", "InvalidAccessKeyId.Inactive",
  "SignatureDoesNotMatch", "Forbidden.RAM", "Forbidden", "Throttling",
]);
class SmsError extends Error {
  constructor(readonly code: string) { super("SMS delivery failed"); }
}
export function smsFailureDetails(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
  // SDK exceptions may include a signed URL, destination, template and OTP.
  return { code: typeof code === "string" && knownCodes.has(code) ? code : "SMS_TRANSPORT_ERROR" };
}

export function createSmsCodeSender(env: NodeJS.ProcessEnv = process.env, suppliedClient?: SmsClient) {
  const accessKeyId = env.MEWA_ALIYUN_SMS_ACCESS_KEY_ID?.trim();
  const accessKeySecret = env.MEWA_ALIYUN_SMS_ACCESS_KEY_SECRET?.trim();
  const signName = env.MEWA_ALIYUN_SMS_SIGN_NAME?.trim();
  const templateCode = env.MEWA_ALIYUN_SMS_TEMPLATE_CODE?.trim();
  const client = accessKeyId && accessKeySecret && signName && templateCode
    ? suppliedClient ?? new Client(new $OpenApiUtil.Config({
      accessKeyId, accessKeySecret, endpoint: "dypnsapi.aliyuncs.com", protocol: "HTTPS",
      connectTimeout: 5_000, readTimeout: 10_000,
      // A timeout is not proof of non-delivery. Never automatically send twice.
      retryOptions: { retryable: false },
    })) : null;
  return async (phone: string, code: string) => {
    if (!/^\+861[3-9]\d{9}$/.test(phone) || !/^\d{6}$/.test(code)) throw new SmsError("SMS_INVALID_INPUT");
    if (!client) throw new SmsError("SMS_NOT_CONFIGURED");
    try {
      const response = await client.sendSmsVerifyCode(new SendSmsVerifyCodeRequest({
        countryCode: "86", phoneNumber: phone.slice(3), signName, templateCode,
        schemeName: "Mewa", templateParam: JSON.stringify({ code, min: "10" }),
        codeLength: 6, validTime: 600, interval: 60, duplicatePolicy: 1,
        returnVerifyCode: false, autoRetry: 0,
      }));
      if (response.body?.code !== "OK" || response.body.success !== true)
        throw new SmsError(response.body?.code || "SMS_NOT_ACCEPTED");
      // The application owns verification (HMAC, expiry, attempts, one-time use).
      // Do not return provider payloads: they may include the verification code.
    } catch (error) { throw new SmsError(smsFailureDetails(error).code); }
  };
}
