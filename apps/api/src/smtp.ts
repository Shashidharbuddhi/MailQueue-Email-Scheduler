import nodemailer from "nodemailer";
import { env } from "./config.js";
import type { SendMailOptions } from "nodemailer";
export async function sendEmail(
  from: string,
  name: string | undefined,
  to: string,
  subject: string,
  html: string,
) {
  if (!env.ETHEREAL_USER || !env.ETHEREAL_PASSWORD)
    throw new Error("Ethereal SMTP credentials are not configured");
  const transport = nodemailer.createTransport({
    host: env.ETHEREAL_HOST,
    port: env.ETHEREAL_PORT,
    secure: env.ETHEREAL_PORT === 465,
    auth: { user: env.ETHEREAL_USER, pass: env.ETHEREAL_PASSWORD },
  });
  const result = await transport.sendMail({
    from: name ? `"${name}" <${from}>` : from,
    to,
    subject,
    html,
  } satisfies SendMailOptions);
  return {
    messageId: result.messageId,
    previewUrl: nodemailer.getTestMessageUrl(result) ?? undefined,
  };
}
