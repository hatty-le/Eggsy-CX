// TikTok Shop Partner API signature.
// https://partner.tiktokshop.com/docv2/page/sign-your-api-request
// Sort query params excluding sign and access_token, concatenate key+value,
// prefix the path, append the raw JSON body (not for multipart), wrap with
// app_secret on both sides, HMAC-SHA256 with app_secret, hex.

import { createHmac } from "node:crypto";

const EXCLUDED = { sign: true, access_token: true };

export function signRequest({ path, params, body, appSecret, multipart }) {
  const source = params || {};
  const keys = Object.keys(source)
    .filter((key) => !EXCLUDED[key] && source[key] != null && source[key] !== "")
    .sort();
  let signed = String(path || "");
  for (const key of keys) signed += key + String(source[key]);
  if (!multipart && body != null && body !== "") {
    signed += typeof body === "string" ? body : JSON.stringify(body);
  }
  const secret = String(appSecret || "");
  const wrapped = secret + signed + secret;
  return createHmac("sha256", secret).update(wrapped).digest("hex");
}
