// Remove app secrets, access tokens and refresh tokens from errors and notes.

const TOKEN_RE = /TTP_[A-Za-z0-9._-]{8,}/g;
const LABELED_RE = /(access_token|refresh_token|app_secret|client_secret|x-tts-access-token)(["'\s:=]+)[^\s"',}&]+/gi;

export function scrubTikTok(text, secrets) {
  let out = String(text == null ? "" : text);
  const seen = new Set();
  for (const secret of secrets || []) {
    const value = secret == null ? "" : String(secret);
    if (value.length < 6 || seen.has(value)) continue;
    seen.add(value);
    out = out.split(value).join("[redacted]");
  }
  return out.replace(TOKEN_RE, "[redacted]").replace(LABELED_RE, "$1$2[redacted]");
}
