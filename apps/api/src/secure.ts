import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { env } from "./config.js";
const key = () => {
  if (
    !env.TOKEN_ENCRYPTION_KEY ||
    !/^[0-9a-fA-F]{64}$/.test(env.TOKEN_ENCRYPTION_KEY)
  )
    throw new Error(
      "TOKEN_ENCRYPTION_KEY must be 32-byte hex to connect Slack",
    );
  return Buffer.from(env.TOKEN_ENCRYPTION_KEY, "hex");
};
export function seal(value: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv("aes-256-gcm", key(), iv),
    data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `v1.${iv.toString("hex")}.${cipher.getAuthTag().toString("hex")}.${data.toString("hex")}`;
}
export function unseal(value: string) {
  const [v, iv, tag, data] = value.split(".");
  if (v !== "v1" || !iv || !tag || !data)
    throw new Error("Invalid encrypted token");
  const decipher = createDecipheriv(
    "aes-256-gcm",
    key(),
    Buffer.from(iv, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tag, "hex"));
  return Buffer.concat([
    decipher.update(Buffer.from(data, "hex")),
    decipher.final(),
  ]).toString("utf8");
}
