import assert from "node:assert/strict";
import { heuristicWordOverlap, looksConfidentlyEnglish } from "../supabase/functions/translate-message/english.ts";
import { DEEPL_FREE_TRANSLATE_URL, deeplFailureCode, deeplTargetLang } from "../supabase/functions/translate-message/deepl.ts";

const english = [
  "Hi, I have not received my order yet. Can you please check the tracking for me?",
  "Thank you for your help. The game arrived today and it works.",
  "Hello, where is my package? I ordered it last week and it still has not arrived.",
  "Please can you refund my order? I have not received it and I would like my money back.",
  "Hi there, I need help with my order. The pieces are missing from the box.",
  "Where is my order",
  "Thank you so much for the help",
  "The die is missing from the box and I have not received a replacement.",
  "Hi, the parcel arrived 10 min late and the pieces are missing. Can you please help?",
  "He has not received his order. Can you please send a replacement?",
  "Please send the replacement to Los Angeles. I have not received the game.",
];

const unsure = [
  "Hallo, ich habe meine Bestellung nicht erhalten. Können Sie mir bitte helfen?",
  "Bonjour, je n'ai pas reçu ma commande. Pouvez-vous m'aider s'il vous plaît ?",
  "Hola, no he recibido mi pedido. ¿Pueden ayudarme por favor?",
  "Ciao, non ho ricevuto il mio ordine. Potete aiutarmi per favore?",
  "Hallo, ik heb mijn bestelling niet ontvangen. Kunnen jullie me helpen?",
  "Hej, jag har inte fått mitt paket. Kan ni hjälpa mig?",
  "Danke",
  "OK",
  "123-4567890-1234567",
  "Hi",
  "Merci beaucoup pour votre aide avec ma commande",
  "Hello, meine Bestellung ist nicht angekommen, please help",
  "Hi, meine Bestellung ist kaputt und ich möchte eine refund",
  "Obrigado, ainda não recebi a minha encomenda.",
  "Dzień dobry, nie otrzymałem zamówienia.",
];

for (const text of english) {
  assert.equal(looksConfidentlyEnglish(text), true, "expected English: " + text);
}
for (const text of unsure) {
  assert.equal(looksConfidentlyEnglish(text), false, "expected unsure: " + text);
}

assert.deepEqual(heuristicWordOverlap(), []);
assert.equal(looksConfidentlyEnglish(""), false);
assert.equal(looksConfidentlyEnglish("   "), false);
assert.equal(DEEPL_FREE_TRANSLATE_URL, "https://api-free.deepl.com/v2/translate");
assert.equal(deeplTargetLang("en"), "EN-GB");
assert.equal(deeplTargetLang("pt"), "PT-PT");
assert.equal(deeplTargetLang("de"), "DE");
assert.equal(deeplFailureCode(456), "deepl_quota_exceeded");
assert.equal(deeplFailureCode(403), "deepl_forbidden");
assert.equal(deeplFailureCode(429), "deepl_rate_limited");
assert.equal(deeplFailureCode(500), "deepl_500");
assert.equal(deeplFailureCode(0), "deepl_unreachable");

console.log("english heuristic ok");
