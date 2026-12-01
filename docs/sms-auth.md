# 手机号与邮箱登录

登录页使用同一个“账号”输入框，自动识别邮箱或中国大陆手机号。裸 11 位手机号、`+86` 和 `0086` 前缀统一保存为 E.164（`+861…`）；不支持其他国家/地区号码。验证码页按渠道显示短信/邮箱说明，可重发、修改账号和刷新恢复。

手机号和邮箱是独立身份，不会自动合并账号。邮箱与 Google 登录的既有绑定规则不变。手机号账号使用 `phone` 字段，不会伪造邮箱；PostgreSQL 的历史 `mewa_accounts.email` 列仍作为唯一登录标识列使用，现有邮箱数据和旧验证码挑战无需迁移。

## 阿里云服务

使用 **号码认证服务 PNVS 的短信认证**（`Dypnsapi.SendSmsVerifyCode`），不是传统短信服务 `Dysmsapi.SendSms`。当前个人认证账号可使用平台赠送的签名和登录/注册模板，无需提供企业资质或申请自定义签名。

1. 在[短信认证控制台](https://dypns.console.aliyun.com/smsServiceOverview)开通短信认证并接受相应服务协议。选择按量付费即可，无需预购套餐；发送成功会产生短信费用。
2. 在“短信认证参数配置”选择赠送签名和登录/注册模板（`100001`）。不可混用传统短信服务中的签名和模板。
3. 为应用配置专用 RAM 用户，只授予 `dypns:SendSmsVerifyCode`，资源 `*`。密钥仅存于服务器环境变量或本地忽略的 `.env`，不得放到前端或提交 Git。
4. 配置下列变量后重启应用；部署到其他环境时需要单独设置相同变量。

```dotenv
MEWA_ALIYUN_SMS_ACCESS_KEY_ID=
MEWA_ALIYUN_SMS_ACCESS_KEY_SECRET=
MEWA_ALIYUN_SMS_SIGN_NAME=
MEWA_ALIYUN_SMS_TEMPLATE_CODE=100001
```

配置缺失或短信供应商拒绝发送时，手机号发码返回 `503 SMS_UNAVAILABLE`；邮箱仍使用原 SMTP 配置。发送必须同时满足阿里云 `Code=OK`、`Success=true` 才建立可用挑战，API 接受不等于运营商已投递，应结合控制台发送记录与手机收件确认。

## 校验与限流

应用生成随机 6 位数字，并将指定验证码通过阿里云模板参数发送。按阿里云接口约定，自定义验证码由 Mewa 校验，不调用 `CheckSmsVerifyCode`。数据库只保存 HMAC 摘要，10 分钟有效、单次使用、最多尝试 5 次，重发成功后旧挑战失效。

单账号 60 秒冷却、每小时最多 5 次；单 IP 每小时最多 20 次；全局每小时最多 200 次。手机号不同写法共用同一个限流键。发送前预留限额，避免并发绕过；短信超时或失败仍保留冷却，不自动重试，避免重复扣费。日志只保留允许的错误码，不含号码、验证码、签名请求或密钥。

普通登录支持 `POST /api/auth/code { "account": "…" }`；旧客户端的 `{ "email": "…" }` 继续可用。管理后台继续使用固定管理员邮箱，不接受手机号登录。

## 验证

- `node --import tsx --test server/auth.test.ts server/auth-google.test.ts server/sms.test.ts src/lib/account-identity.test.ts`
- 使用隔离测试库设置 `MEWA_TEST_DATABASE_URL`，运行 `server/database-store.test.ts` 和 `server/google-login.test.ts`，验证重启持久化和 Google 兼容性。
- `npm run build` 后运行 `node --import tsx scripts/qa-auth-preview.ts`，在 `http://localhost:4180/chat` 检查界面。此实例只写临时测试邮件/短信文件，绝不调用真实短信或邮箱；关闭进程即清理。
- 实际验收还需要授权的测试手机号接收短信，并完成注册、退出、重新登录；模拟运输层测试不能替代这一步。

官方依据：[短信认证指引](https://help.aliyun.com/zh/pnvs/getting-started/sms-authentication-service-novice-guide)、[签名与模板](https://help.aliyun.com/zh/pnvs/user-guide/sms-authentication-service)、[SendSmsVerifyCode](https://help.aliyun.com/zh/pnvs/developer-reference/api-dypnsapi-2017-05-25-sendsmsverifycode)。

## 本次接入验收（2026-10-24）

已在阿里云控制台开通短信认证，并确认赠送签名及登录/注册模板审核通过。应用使用专用 RAM 用户，已核实仅绑定 `dypns:SendSmsVerifyCode` 权限；配置只写入本地忽略的 `.env`。

在隔离的本地 PostgreSQL 与浏览器实例中，向用户授权号码发送两条真实短信，分别完成注册引导和退出后再次登录；用户提供收到的验证码，第二次登录返回原有账号及欢迎聊天。控制台两条记录均显示发送成功及运营商回执。测试未触及线上账号数据，也未将手机号或验证码写入本说明。

自动化验证覆盖手机号规范化、邮箱与 Google 兼容、失败/过期/重放/限流、权限隔离、PostgreSQL 重启与多实例协调；构建及本地界面检查通过。此验收证明本地实现和真实短信链路，线上发布仍需同步代码及服务器环境变量。
