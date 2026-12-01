// Parsing and marker matching for Seller Central reply copies and refund notices.
// No network, no Supabase. Run: deno test supabase/functions/gmail-push/amazon-copies_test.ts
import { assertEquals } from "jsr:@std/assert@1";
import {
  amazonCopyExternalId,
  copyBody,
  importAmazonCopies,
  refundAmount,
  replyCopyAlreadyLogged,
  type LoggedMessage,
} from "./amazon-copies.ts";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2";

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

const ORDER = "123-4567890-1234567";
const AT = "2026-12-01T10:43:27.000Z";
const MINUTE_ID = `amazon-msg:${ORDER}:2026-12-01T10:43:seller`;

Deno.test("new copies use the minute-level id that manual Seller Central logs use", () => {
  assertEquals(amazonCopyExternalId(ORDER, AT), MINUTE_ID);
  assertEquals(amazonCopyExternalId(ORDER, "2026-12-01T10:43:00.000Z"), MINUTE_ID);
});

Deno.test("a minute-level id already on the ticket is a duplicate, even when sent_at is far away", () => {
  const existing: LoggedMessage[] = [{
    external_id: MINUTE_ID,
    sent_at: "2026-12-01T08:00:00.000Z",
    author: "someone else",
    direction: "note",
  }];
  assertEquals(replyCopyAlreadyLogged(ORDER, AT, existing), true);
});

Deno.test("a second-level id from the same minute is a duplicate", () => {
  const existing: LoggedMessage[] = [{
    external_id: `amazon-msg:${ORDER}:2026-12-01T10:43:00:seller`,
    sent_at: "2026-11-01T00:00:00.000Z",
  }];
  assertEquals(replyCopyAlreadyLogged(ORDER, AT, existing), true);
});

Deno.test("the Seller Central author within ±2 minutes is a duplicate", () => {
  const author = "Lucky Egg Team (sent in Seller Central)";
  assertEquals(replyCopyAlreadyLogged(ORDER, AT, [{
    author,
    external_id: "hand-logged",
    sent_at: "2026-12-01T10:45:00.000Z",
  }]), true);
  assertEquals(replyCopyAlreadyLogged(ORDER, "2026-12-01T10:43:00.000Z", [{
    sender: author,
    sent_at: "2026-12-01T10:45:00.000Z",
  }]), true);
  assertEquals(replyCopyAlreadyLogged(ORDER, AT, [{
    author,
    sent_at: "2026-12-01T10:45:27.001Z",
  }]), false);
});

Deno.test("an outbound amazon-msg seller row within ±2 minutes is a duplicate even in the next minute", () => {
  const near: LoggedMessage = {
    direction: "outbound",
    author: "Kim",
    external_id: `amazon-msg:${ORDER}:2026-12-01T10:42:seller`,
    sent_at: "2026-12-01T10:42:00.000Z",
  };
  assertEquals(replyCopyAlreadyLogged(ORDER, AT, [near]), true);
  const tooFar: LoggedMessage = { ...near, sent_at: "2026-12-01T10:41:26.000Z" };
  assertEquals(replyCopyAlreadyLogged(ORDER, AT, [tooFar]), false);
});

Deno.test("an unrelated message in the same window is not a duplicate", () => {
  assertEquals(replyCopyAlreadyLogged(ORDER, AT, [{
    direction: "inbound",
    author: "Buyer",
    external_id: `amazon-msg:${ORDER}:2026-12-01T10:40:seller`,
    sent_at: "2026-12-01T10:43:27.000Z",
  }]), false);
  assertEquals(replyCopyAlreadyLogged(ORDER, AT, []), false);
});

function b64url(s: string) {
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_");
}

function copyMessage(id: string, atIso: string) {
  const plain = "----- Begin message -----\nHello from Seller Central\n----- End message -----";
  return {
    id,
    internalDate: String(Date.parse(atIso)),
    payload: {
      mimeType: "text/plain",
      body: { data: b64url(plain) },
      headers: [{ name: "Subject", value: `Your e-mail to Kim ${ORDER}` }],
    },
  };
}

type Filter = ["eq" | "gte" | "lte" | "like", string, string];

function matches(row: Record<string, unknown>, filters: Filter[]) {
  return filters.every(([op, col, val]) => {
    const cur = row[col];
    if (op === "eq") return cur === val;
    if (op === "gte") return String(cur ?? "") >= val;
    if (op === "lte") return String(cur ?? "") <= val;
    const re = new RegExp("^" + val.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*") + "$");
    return re.test(String(cur ?? ""));
  });
}

function fakeSb(messages: Record<string, unknown>[]) {
  const inserts: Record<string, unknown>[] = [];
  const updates: string[] = [];
  const sb = {
    from(table: string) {
      const filters: Filter[] = [];
      const b: Record<string, unknown> = {
        select() { return b; },
        eq(c: string, v: string) { filters.push(["eq", c, v]); return b; },
        gte(c: string, v: string) { filters.push(["gte", c, v]); return b; },
        lte(c: string, v: string) { filters.push(["lte", c, v]); return b; },
        like(c: string, v: string) { filters.push(["like", c, v]); return b; },
        or() { return b; },
        is() { return b; },
        order() { return b; },
        limit() { return b; },
        neq() { return b; },
        lt() { return b; },
        insert(row: Record<string, unknown>) {
          inserts.push(row);
          return Promise.resolve({ error: null });
        },
        update() { updates.push(table); return b; },
        then(ok: (v: unknown) => unknown, err?: (v: unknown) => unknown) {
          const rows = table === "conversations"
            ? [{ id: "conv-1", status: "open" }]
            : table === "messages"
              ? messages.filter((row) => matches(row, filters))
              : [];
          return Promise.resolve({ data: rows, error: null }).then(ok, err);
        },
      };
      return b;
    },
  };
  return { sb: sb as unknown as SupabaseClient, inserts, updates };
}

function gmailFor(atIso: string) {
  const msg = copyMessage("g1", atIso);
  return async (path: string) => {
    if (path.startsWith("messages?")) return { messages: [{ id: msg.id }] };
    if (path.startsWith(`messages/${msg.id}`)) return msg;
    throw new Error(path);
  };
}

Deno.test("an already logged minute-level copy is skipped and does not supersede drafts", async () => {
  const { sb, inserts, updates } = fakeSb([{
    conversation_id: "conv-1",
    author: "Lucky Egg Team (sent in Seller Central)",
    direction: "outbound",
    external_id: MINUTE_ID,
    sent_at: "2026-12-01T10:43:00.000Z",
  }]);
  const counts = await importAmazonCopies(sb, gmailFor(AT), "2026-12-01T00:00:00.000Z");
  assertEquals(counts, { replies: 0, refunds: 0, unmatched: 0, duplicate: 1, unparsed: 0, errors: 0 });
  assertEquals(inserts, []);
  assertEquals(updates, []);
});

Deno.test("a new copy is inserted with a minute id and only then supersedes drafts", async () => {
  const { sb, inserts, updates } = fakeSb([]);
  const counts = await importAmazonCopies(sb, gmailFor(AT), "2026-12-01T00:00:00.000Z");
  assertEquals(counts.replies, 1);
  assertEquals(counts.duplicate, 0);
  assertEquals(inserts.length, 1);
  assertEquals(inserts[0].external_id, MINUTE_ID);
  assertEquals(inserts[0].author, "Lucky Egg Team (sent in Seller Central)");
  assertEquals(updates, ["suggested_drafts"]);
});
