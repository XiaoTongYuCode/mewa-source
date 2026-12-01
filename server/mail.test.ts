import test from "node:test";
import assert from "node:assert/strict";
import { mailFailureDetails, verificationMailContent } from "./mail.js";

test("mail diagnostics never include arbitrary transport error content", () => {
  const sensitive = "recipient@example.test password=secret code=123456";
  for (const error of [
    sensitive,
    null,
    {
      message: sensitive,
      code: sensitive,
      response: sensitive,
      responseCode: sensitive,
      command: sensitive,
    },
    { message: sensitive, code: sensitive, responseCode: 123456 },
  ]) {
    assert.deepEqual(mailFailureDetails(error), { code: "UNKNOWN" });
  }
  assert.deepEqual(mailFailureDetails(new Error("SMTP_NOT_CONFIGURED")), {
    code: "SMTP_NOT_CONFIGURED",
  });
});

test("admin verification mail identifies its separate purpose from ordinary login mail", () => {
  const admin = verificationMailContent("123456", "zh-CN", "admin");
  assert.match(admin.subject, /管理控制台/);
  assert.match(admin.text, /仅用于管理员登录/);
  assert.match(admin.html, /123456/);
  assert.equal(verificationMailContent("123456").subject, "Mewa 登录验证码");
  assert.match(verificationMailContent("123456").text, /登录或注册/);
});
