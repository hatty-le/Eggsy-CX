// Cheap local check used before DeepL. True only when the text is clearly English.
// Anything uncertain (short text, accents, a foreign function word) returns false,
// and the caller sends it to DeepL. This exists to spare the free-tier character quota.

const EN_STOP = new Set([
  "a", "about", "all", "an", "and", "any", "are", "as", "at", "be", "been", "but",
  "can", "could", "did", "do", "for", "from", "get", "got", "had", "has", "have",
  "he", "hello", "help", "her", "hi", "his", "i", "if", "in", "is", "it", "its",
  "just", "me", "my", "not", "of", "on", "or", "our", "please", "she", "should",
  "so", "some", "thank", "thanks", "that", "the", "their", "them", "there", "they",
  "this", "to", "was", "we", "were", "what", "when", "where", "which", "will",
  "with", "would", "you", "your",
  "dont", "cant", "didnt", "havent", "im", "ive", "its", "isnt", "wasnt", "wont",
]);

// Content words that show up in short Lucky Egg emails. Used only for the short-text rule.
const EN_CONTENT = new Set([
  "arrived", "box", "broken", "code", "delivery", "egg", "email", "game", "item",
  "late", "lucky", "missing", "number", "order", "ordered", "package", "parcel",
  "piece", "pieces", "received", "refund", "sent", "team", "tracking", "wrong",
  "working", "yet", "check", "much", "back", "still", "today", "week",
]);

// Function words from the languages customers actually write in.
// A single hit means "not sure" — the text goes to DeepL.
// Ambiguous English words (no, die, was, a, i) are left out on purpose.
const FOREIGN_STOP = new Set([
  // German
  "ich", "nicht", "und", "der", "das", "ist", "mein", "meine", "habe", "bitte",
  "danke", "hallo", "sie", "ihre", "fuer", "für", "mit", "eine", "einen", "einem",
  "einer", "bestellung", "vielen", "guten", "mir", "den", "dem", "des", "ein",
  "keine", "kein", "kann", "koennen", "können", "uns", "wir", "auf", "zu", "von",
  "noch", "schon", "aber", "auch", "sehr", "paket", "erhalten", "bekommen",
  "liebe", "lieber", "heute", "woche",
  // Dutch
  "ik", "niet", "het", "een", "van", "mijn", "heb", "alsjeblieft", "alstublieft",
  "dank", "dankjewel", "bestelling", "ontvangen", "maar", "voor", "naar", "geen",
  "kunnen", "jullie", "graag", "wordt", "hebt", "heeft", "uw", "wij", "nog",
  "beste", "ontvangen",
  // French
  "je", "vous", "pas", "une", "des", "mon", "ma", "mes", "merci", "commande",
  "bonjour", "est", "pour", "avec", "dans", "nous", "votre", "cette", "que",
  "qui", "les", "aux", "le", "la", "du", "au", "ne", "plus", "tres", "très",
  "salut", "colis", "recu", "reçu", "avez", "suis", "une", "bonjour",
  // Spanish
  "el", "que", "mi", "mis", "gracias", "pedido", "hola", "por",
  "para", "con", "una", "está", "esta", "recibido", "pero", "como", "muy",
  "buenos", "dias", "días", "ayuda", "envio", "envío",
  // Italian
  "non", "che", "per", "grazie", "ordine", "ciao", "sono", "mio", "mia", "ho",
  "ricevuto", "della", "questo", "questa", "del", "dei", "gli", "buongiorno",
  "pacco", "ancora", "molto",
  // Swedish
  "jag", "inte", "och", "hej", "tack", "beställning", "bestallning",
  "har", "fått", "fatt", "kan", "ni", "det", "att", "för", "ett", "som", "till",
  "den", "är", "vi", "om", "på", "pa",
]);

const ACCENT = /[àáâãäåæçèéêëìíîïðñòóôõöøùúûüýÿœß¿¡]/i;

function tokensOf(text: string): string[] {
  const cleaned = text
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, " ")
    .replace(/\b\d{3}-\d{7}-\d{7}\b/g, " ")
    .replace(/\b\d{4,}\b/g, " ")
    .toLowerCase()
    .replace(/[’‘]/g, "'");
  const raw = cleaned.match(/[a-zàáâãäåæçèéêëìíîïðñòóôõöøùúûüýÿœ]+(?:'[a-z]+)?/g) || [];
  return raw.map((word) => word.replace(/'/g, "")).filter((word) => word.length > 0 && !/^\d+$/.test(word));
}

/** English words that also sit in the foreign list. Should stay empty. */
export function heuristicWordOverlap(): string[] {
  const both: string[] = [];
  for (const word of EN_STOP) if (FOREIGN_STOP.has(word)) both.push(word);
  for (const word of EN_CONTENT) if (FOREIGN_STOP.has(word)) both.push("content:" + word);
  return both;
}

/** True when we can skip DeepL. False means "not sure" — call DeepL. */
export function looksConfidentlyEnglish(text: string): boolean {
  const src = String(text || "");
  if (!src.trim()) return false;
  if (ACCENT.test(src)) return false;
  const tokens = tokensOf(src);
  if (tokens.length === 0) return false;
  let foreign = 0;
  let english = 0;
  let known = 0;
  for (const word of tokens) {
    if (FOREIGN_STOP.has(word)) foreign += 1;
    if (EN_STOP.has(word)) english += 1;
    if (EN_STOP.has(word) || EN_CONTENT.has(word)) known += 1;
  }
  if (foreign > 0) return false;
  if (tokens.length >= 6 && english >= 3 && english / tokens.length >= 0.2) {
    const strong = tokens.some((word) =>
      word === "the" || word === "you" || word === "your" || word === "please" ||
      word === "have" || word === "has" || word === "my" || word === "was" ||
      word === "are" || word === "with" || word === "this" || word === "that" ||
      word === "for" || word === "and" || word === "not" || word === "can" ||
      word === "help" || word === "order"
    );
    if (strong) return true;
  }
  if (tokens.length >= 3 && tokens.length <= 8 && known === tokens.length) return true;
  return false;
}
