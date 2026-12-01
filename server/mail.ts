import nodemailer from "nodemailer";

const mailErrorCodes = new Set([
  "EAUTH",
  "ECONNECTION",
  "ESOCKET",
  "ETIMEDOUT",
  "EDNS",
  "ETLS",
  "EENVELOPE",
  "EMESSAGE",
  "ESTREAM",
]);

export function mailFailureDetails(error: unknown) {
  const failure =
    error && typeof error === "object"
      ? (error as Record<string, unknown>)
      : {};
  const code =
    typeof failure.code === "string" && mailErrorCodes.has(failure.code)
      ? failure.code
      : failure.message === "SMTP_NOT_CONFIGURED" ||
          failure.message === "SMTP_NOT_ACCEPTED"
        ? failure.message
        : "UNKNOWN";
  // SMTP messages, responses and envelopes may contain credentials or personal data.
  const responseCode =
    typeof failure.responseCode === "number" &&
    Number.isInteger(failure.responseCode) &&
    failure.responseCode >= 100 &&
    failure.responseCode <= 599
      ? failure.responseCode
      : undefined;
  return { code, ...(responseCode === undefined ? {} : { responseCode }) };
}

export function verificationMailContent(
  code: string,
  locale: "zh-CN" | "en" = "zh-CN",
  purpose: "account" | "admin" = "account",
) {
  const copy =
    purpose === "admin"
      ? {
          subject: "Mewa 管理控制台登录验证码",
          heading: "Mewa 管理控制台",
          label: "管理员登录验证码",
          action:
            "请回到管理控制台输入验证码。本验证码仅用于管理员登录，不能用于普通账号登录。",
          expiry: "验证码 10 分钟内有效，请勿转发或告诉他人。",
          footer: "如果你没有尝试登录管理控制台，请忽略这封邮件，无需回复。",
        }
      : locale === "en"
        ? {
            subject: "Your Mewa sign-in code",
            heading: "Welcome to Mewa",
            label: "Your email verification code",
            action:
              "Return to Mewa and enter this code to sign in or create your account.",
            expiry:
              "This code expires in 10 minutes. Do not forward it or share it with anyone.",
            footer:
              "If you didn't try to sign in or create a Mewa account, you can ignore this email. No reply is needed.",
          }
        : {
            subject: "Mewa 登录验证码",
            heading: "欢迎来到 Mewa",
            label: "你的邮箱验证码",
            action: "请回到 Mewa 输入验证码，完成登录或注册。",
            expiry: "验证码 10 分钟内有效，请勿转发或告诉他人。",
            footer: "如果你没有尝试登录或注册 Mewa，请忽略这封邮件，无需回复。",
          };
  return {
    subject: copy.subject,
    text: `${copy.label}: ${code}\n\n${copy.action} ${copy.expiry}\n\n${copy.footer}`,
    html: `<div lang="${locale}" style="font-family:system-ui,sans-serif;max-width:440px;margin:40px auto;color:#191919"><h2>${copy.heading}</h2><p>${copy.label}</p><p style="font-size:32px;letter-spacing:8px;font-weight:600">${code}</p><p>${copy.action}</p><p>${copy.expiry}</p><p style="color:#666;font-size:13px">${copy.footer}</p></div>`,
  };
}

export function createCodeSender(
  env: NodeJS.ProcessEnv = process.env,
  purpose: "account" | "admin" = "account",
) {
  const host = env.SMTP_HOST;
  const user = env.SMTP_USERNAME;
  const pass = env.SMTP_PASSWORD;
  const from = env.SMTP_FROM_EMAIL;
  const secure = env.SMTP_USE_SSL === "true";
  const transporter =
    host && user && pass && from
      ? nodemailer.createTransport({
          host,
          port: Number(env.SMTP_PORT || (secure ? 465 : 587)),
          secure,
          requireTLS: !secure && env.SMTP_USE_TLS !== "false",
          auth: { user, pass },
          connectionTimeout: 10_000,
          greetingTimeout: 10_000,
          socketTimeout: 20_000,
          tls: { minVersion: "TLSv1.2", rejectUnauthorized: true },
        })
      : null;
  return async (
    email: string,
    code: string,
    locale: "zh-CN" | "en" = "zh-CN",
  ) => {
    if (!transporter || !from) throw new Error("SMTP_NOT_CONFIGURED");
    const result = await transporter.sendMail({
      from: { address: from, name: env.SMTP_FROM_NAME || "Mewa" },
      to: email,
      ...verificationMailContent(code, locale, purpose),
    });
    if (!result.accepted?.length) throw new Error("SMTP_NOT_ACCEPTED");
  };
}
