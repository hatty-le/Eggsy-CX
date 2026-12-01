// Parsing and marker matching for Seller Central reply copies and refund notices.
// No network, no Supabase. Run: deno test supabase/functions/gmail-push/amazon-copies_test.ts
import { assertEquals } from "jsr:@std/assert@1";
import { copyBody, refundAmount } from "./amazon-copies.ts";

Deno.test("copyBody takes the text between Begin message and End message", () => {
  const raw = [
    "Amazon header",
    "----- Begin message -----",
    "Hello, your order 123-4567890-1234567 has shipped.",
    "",
    "Thanks",
    "----- End message -----",
    "footer",
  ].join("\n");
  assertEquals(
    copyBody(raw),
    "Hello, your order 123-4567890-1234567 has shipped.\n\nThanks",
  );
});

Deno.test("copyBody matches Dutch start and end markers and collapses blank lines", () => {
  const raw = "----- Bericht starten -----\r\nHallo,   \r\n\r\n\r\n   de bestelling is onderweg.\r\n----- Einde bericht -----";
  assertEquals(copyBody(raw), "Hallo,\n\nde bestelling is onderweg.");
});

Deno.test("copyBody matches the other Seller Central marker pairs", () => {
  const pairs = [
    ["Beginn der Nachricht", "Ende der Nachricht"],
    ["Début du message", "Fin du message"],
    ["Comenzar mensaje", "Finalizar mensaje"],
    ["Inizio messaggio", "Fine messaggio"],
    ["Börja meddelande", "Avsluta meddelande"],
    ["Rozpocznij wiadomość", "Zakończ wiadomość"],
  ];
  for (const [start, end] of pairs) {
    const raw = `----- ${start} -----\nBonjour\n----- ${end} -----`;
    assertEquals(copyBody(raw), "Bonjour", start);
  }
});

Deno.test("copyBody returns null when the markers are missing or out of order", () => {
  assertEquals(copyBody("no markers here"), null);
  assertEquals(copyBody("----- Begin message -----"), null);
  assertEquals(copyBody("----- End message -----\nhello\n----- Begin message -----"), null);
  assertEquals(copyBody("----- Begin message -----\n   \n----- End message -----"), null);
});

Deno.test("refundAmount reads a symbol or code before or after the number", () => {
  assertEquals(refundAmount("Refund initiated: €12.50"), { amount: 12.5, currency: "EUR" });
  assertEquals(refundAmount("Amount £9.99"), { amount: 9.99, currency: "GBP" });
  assertEquals(refundAmount("Refund of $10.00"), { amount: 10, currency: "USD" });
  assertEquals(refundAmount("We refunded 12,50 EUR today"), { amount: 12.5, currency: "EUR" });
  assertEquals(refundAmount("Kwota 19.99 zł"), { amount: 19.99, currency: "PLN" });
  assertEquals(refundAmount("Belopp 150.00 kr"), { amount: 150, currency: "SEK" });
  assertEquals(refundAmount("CAD 10.00 was returned"), { amount: 10, currency: "CAD" });
});

Deno.test("refundAmount returns null when the notice has no money figure", () => {
  assertEquals(refundAmount("Refund initiated for order 123-4567890-1234567"), null);
  assertEquals(refundAmount(""), null);
});
