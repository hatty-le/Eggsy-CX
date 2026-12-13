// DeepL API Free. The key is read from the environment by the caller and is never logged.
export const DEEPL_FREE_TRANSLATE_URL = "https://api-free.deepl.com/v2/translate";

export function deeplTargetLang(target: string): string {
  const t = String(target || "").toLowerCase();
  if (t === "en") return "EN-GB";
  if (t === "pt") return "PT-PT";
  return t.toUpperCase();
}

/** Stable error code for a DeepL HTTP status. Does not include response bodies or the key. */
export function deeplFailureCode(status: number): string {
  if (status === 456) return "deepl_quota_exceeded";
  if (status === 403) return "deepl_forbidden";
  if (status === 429) return "deepl_rate_limited";
  if (status === 400) return "deepl_bad_request";
  if (status === 413) return "deepl_too_large";
  if (status === 0) return "deepl_unreachable";
  return "deepl_" + status;
}
