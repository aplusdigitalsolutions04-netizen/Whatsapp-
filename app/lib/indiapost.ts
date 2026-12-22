// India Post's booking / tracking export (.xlsx or .csv): one row per article.
//   article-number    = the tracking id of the order
//   customer-bulk-reference starting "GEMC-" = a Government e-Marketplace order: not an order of this store, ignored
//   tarrif            = what India Post charged (their spelling)
//   event-description = where the article is: "Item Delivered(Addressee)" = delivered, "Item Delivered(Sender)" = came back (RTO)

export type IndiaPostState = "delivered" | "rto" | "transit";
export type IndiaPostItem = { article: string; event: string; state: IndiaPostState; tariff: number | null };
export type IndiaPostParse = { items: IndiaPostItem[]; skippedRows: number; gemRows: number; problems: string[] };

const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
export const normArticle = (s: unknown) => String(s ?? "").replace(/\s+/g, "").toUpperCase();
/** An India Post article number: two letters, nine digits, two letters (ED507400845IN). */
export const isArticle = (s: string) => /^[A-Z]{2}\d{9}[A-Z]{2}$/.test(s);

export function eventState(event: string): IndiaPostState {
  const e = norm(event);
  // "Item Not Delivered (Addressee ...)" is not a delivery: the word "delivered" must follow "item" directly
  if (/^itemdelivered.*sender|returnedtosender|returntosender|^itemreturned/.test(e)) return "rto";
  if (/^itemdelivered(addressee)?$/.test(e)) return "delivered";
  return "transit";
}

const RANK: Record<IndiaPostState, number> = { transit: 0, delivered: 1, rto: 2 };

export function parseIndiaPost(sheets: { name: string; rows: string[][] }[]): IndiaPostParse {
  const out: IndiaPostParse = { items: [], skippedRows: 0, gemRows: 0, problems: [] };
  const by = new Map<string, IndiaPostItem>();
  let readAny = false;
  for (const sh of sheets) {
    const head = (sh.rows[0] ?? []).map(norm);
    const iArt = head.indexOf("articlenumber");
    const iEvent = head.indexOf("eventdescription");
    const iTariff = head.findIndex((h) => h === "tarrif" || h === "tariff");
    const iRef = head.indexOf("customerbulkreference");
    if (iArt < 0 || (iEvent < 0 && iTariff < 0)) continue;
    readAny = true;
    for (const r of sh.rows.slice(1)) {
      if (!r || r.every((c) => !String(c ?? "").trim())) continue;
      if (iRef >= 0 && /^\s*GEMC/i.test(String(r[iRef] ?? ""))) {
        out.gemRows++;
        continue;
      }
      const article = normArticle(r[iArt]);
      if (!isArticle(article)) {
        out.skippedRows++;
        continue;
      }
      const event = String(iEvent >= 0 ? r[iEvent] ?? "" : "").trim();
      const raw = String(iTariff >= 0 ? r[iTariff] ?? "" : "").replace(/[₹,\s]/g, "");
      const n = raw ? Number(raw) : NaN;
      const item: IndiaPostItem = { article, event, state: eventState(event), tariff: Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null };
      const old = by.get(article);
      // the same article on several rows: a final state (delivered / returned) wins over "on the way"
      if (!old) by.set(article, item);
      else {
        const best = RANK[item.state] >= RANK[old.state] ? item : old;
        by.set(article, { ...best, tariff: best.tariff ?? item.tariff ?? old.tariff });
      }
    }
  }
  out.items = [...by.values()];
  if (!readAny) out.problems.push("This is not an India Post report: it needs the columns article-number, event-description and tarrif.");
  else if (!out.items.length) out.problems.push(out.gemRows ? "This file has only GeM orders, which are ignored." : "No India Post article numbers found in this file.");
  return out;
}
