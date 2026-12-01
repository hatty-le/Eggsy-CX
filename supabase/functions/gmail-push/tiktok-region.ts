/** TikTok buyer mail: which shop, and the EU country when the email has one. */

export type TikTokOrigin = "tiktok_uk" | "tiktok_eu" | "tiktok_us";

export type TikTokShopHit = {
  origin: TikTokOrigin;
  /** GB, US, or an EU country. Null when the shop is EU but the country is not in the mail. */
  cc: string | null;
};

const EU_CC = ["DE", "FR", "IT", "ES", "IE", "NL", "BE", "AT", "PL", "SE", "PT"];

/**
 * shop_region and the seller host are authoritative.
 * An explicit region we do not recognise returns null. It does not fall through to a guess.
 */
export function extractTikTokShopRegion(raw: string): TikTokShopHit | null {
  const text = raw || "";
  const region = text.match(/shop_region=([A-Za-z]{2})/i)?.[1]?.toUpperCase();
  if (region === "GB" || region === "UK") return { origin: "tiktok_uk", cc: "GB" };
  if (region === "US") return { origin: "tiktok_us", cc: "US" };
  if (region && EU_CC.includes(region)) return { origin: "tiktok_eu", cc: region };
  if (region) return null;
  if (/seller-uk\.tiktok\.com|oec_seller_id=7495000478933682401/i.test(text)) return { origin: "tiktok_uk", cc: "GB" };
  if (/seller-us\.tiktok\.com/i.test(text)) return { origin: "tiktok_us", cc: "US" };
  const host = text.match(/seller-(de|fr|it|es|ie|nl|be|at|pl|se|pt)\.tiktok\.com/i);
  if (host) return { origin: "tiktok_eu", cc: host[1].toUpperCase() };
  if (/seller-eu\.tiktok\.com/i.test(text)) return { origin: "tiktok_eu", cc: null };
  return null;
}

function euCountryFrom(blob: string): string | null {
  const m = blob.match(/shop_region=(DE|FR|IT|ES|IE|NL|BE|AT|PL|SE|PT)/i)
    || blob.match(/seller-(de|fr|it|es|ie|nl|be|at|pl|se|pt)\.tiktok/i);
  return m ? m[1].toUpperCase() : null;
}

export function tiktokShopName(origin: TikTokOrigin, cc: string | null): string {
  if (origin === "tiktok_uk") return "TikTok UK";
  if (origin === "tiktok_us") return "TikTok US";
  return cc ? `TikTok EU (${cc})` : "TikTok EU";
}

/**
 * Shop label for a TikTok buyer email.
 * UK hints stay as they were. EU needs a country code, a seller host, or the word "Europe",
 * not the letters "eu" inside another word. Unknown stays unknown (null): it is not TikTok US.
 */
export function resolveTikTokBuyerShop(hay: string, body: string): { origin: TikTokOrigin; shop: string } | null {
  const blob = `${hay}\n${body}`;
  const found = extractTikTokShopRegion(blob);
  if (found) {
    const cc = found.origin === "tiktok_eu" ? (found.cc || euCountryFrom(blob)) : found.cc;
    return { origin: found.origin, shop: tiktokShopName(found.origin, cc) };
  }
  // shop_region was present and was not UK, US, or a known EU country.
  if (/shop_region=[A-Za-z]{2}/i.test(blob)) return null;
  let origin: TikTokOrigin | null = null;
  if (/seller-uk\.tiktok|shop_region=GB|\b£\d|royal mail|inpost|evri|ZK\d+GB/i.test(blob)) origin = "tiktok_uk";
  else if (/@.*uk|tiktok uk|\.co\.uk/i.test(hay)) origin = "tiktok_uk";
  else if (
    /seller-(?:eu|de|fr|it|es|ie|nl|be|at|pl|se|pt)\.tiktok/i.test(blob)
    || /shop_region=(?:DE|FR|IT|ES|IE|NL|BE|AT|PL|SE|PT)/i.test(blob)
    || /\beurope(?:an)?\b/i.test(blob)
  ) origin = "tiktok_eu";
  if (!origin) return null;
  const cc = origin === "tiktok_eu" ? euCountryFrom(blob) : null;
  return { origin, shop: tiktokShopName(origin, cc) };
}
