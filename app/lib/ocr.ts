// Parser for OCR text of the broker app's Activity screen → tx-import CSV rows.
// Pure functions (no tesseract import here) so the parsing is unit-testable in Node.

export type OcrTxRow = {
  csv: string;            // "DD/MM/YYYY HH:mm,B,SYMBOL,qty,price" — same format importTxCSV accepts
  iso: string;            // for sorting oldest→first (FIFO import needs chronological order)
  side: "B" | "S" | "+" | "-";  // "+"/"-" are the paired legs of a corporate-action split
  symbol: string;
  qty: number;
  qtyStr: string;         // raw OCR token — needed to count decimals (Number drops trailing zeros)
  price: number;
  priceStr: string;
  total?: number;         // the amount shown on the right in the screenshot
  currency?: string;      // USD rows can be cross-checked (price×qty≈total); THB can't (unknown FX rate)
  check: "ok" | "mismatch" | "unverified";
  isGold?: boolean;       // gold DCA rows use "Weight x oz" (4 decimals) & map to XAUUSD
  sideUncertain?: boolean;// Thai ซื้อ/ขาย was too garbled to read confidently — needs a look
  isSplit?: boolean;      // corporate-action leg — no price; qty is a share adjustment
  symbolFromHint?: boolean;// ticker came from the eng-only rescue pass — flag for review
  symbolHintMismatch?: string;// eng pass read a DIFFERENT ticker for this row — flag for review
  symbolCorrected?: string;// what OCR actually read, before the portfolio-whitelist fix
  sideFromTotal?: boolean; // side B inferred from a Thai total-style header (internal)
  monthInferred?: boolean; // month was filled from same-month neighbours, not read — flag
  monthReadAs?: string;    // what OCR actually rendered the month token as ("A.A.")
  monthBracketed?: boolean;// inferred month proven by the anchors immediately either side
  qtyDotRestored?: boolean;// the count's decimal point was rebuilt from the 7-digit format
};

// `partials` fingerprints each unfinished block by whatever numbers it did get: a block
// cut at the edge of one screenshot is read whole on the overlapping next one, and the
// multi-image merge uses these to tell that seam cut from a row that is really lost.
// `edge` marks a block left open by the screen's top or bottom edge — a header whose
// number lines are off screen has nothing to match on, but is a seam cut all the same.
// `side`/`symbol` are whatever the block did read, so a lost SELL is never "explained"
// by a BUY of the same share count (closing a whole lot sells exactly what was bought).
// `pass` tells the two upscale passes apart: both report the same block, so unread is
// counted per pass, never by merging fingerprints (two lost blocks that read nothing
// would share one).
export type PartialBlock = {
  qtyStr?: string; priceStr?: string; side?: string; symbol?: string;
  edge?: "top" | "bottom"; pass?: "a" | "b";
};
export type OcrParseResult = { rows: OcrTxRow[]; incomplete: number; partials?: PartialBlock[] };

const MONTHS: Record<string, string> = { jan:"01", feb:"02", mar:"03", apr:"04", may:"05", jun:"06", jul:"07", aug:"08", sep:"09", oct:"10", nov:"11", dec:"12" };

// Thai month abbreviations, keyed by their consonants with dots/spaces stripped
// (มิ.ย. → มิย). The broker also prints them on the date line.
const THAI_MON: Record<string, string> = { "มค":"01", "กพ":"02", "มีค":"03", "เมย":"04", "พค":"05", "มิย":"06", "กค":"07", "สค":"08", "กย":"09", "ตค":"10", "พย":"11", "ธค":"12" };
// Full Thai month names appear in the section headers ("มิถุนายน 2569")
const THAI_FULL_MON = /(มกราคม|กุมภาพันธ์|มีนาคม|เมษายน|พฤษภาคม|มิถุนายน|กรกฎาคม|สิงหาคม|กันยายน|ตุลาคม|พฤศจิกายน|ธันวาคม)/;
const THAI_FULL_MON_MAP: Record<string, string> = { "มกราคม":"01","กุมภาพันธ์":"02","มีนาคม":"03","เมษายน":"04","พฤษภาคม":"05","มิถุนายน":"06","กรกฎาคม":"07","สิงหาคม":"08","กันยายน":"09","ตุลาคม":"10","พฤศจิกายน":"11","ธันวาคม":"12" };
const despace = (s: string) => s.replace(/\s+/g, "");
const dedot = (s: string) => s.replace(/[.\s]/g, "");
// OCR renderings of Thai month abbreviations that degraded into Latin/digits, mapped
// back. Each key is unambiguous: only one month fits the surviving glyph shapes
// (ก.พ→"AW" is the only ก-then-พ month; มิ.ย→"09" the only ม-then-ย; ก.ค→"nA"/"คค";
// ต.ค→"๓ค"/"ต๓ค" — the ต glyph misread as the Thai digit ๓, either replacing it or
// appearing alongside it — is the only ต-then-ค month).
const DEGRADED_MON: Record<string, string> = { aw: "02", "09": "06", na: "07", "คค": "07", "๓ค": "10", "ต๓ค": "10" };
// Stray combining vowels/tone marks OCR injects mid-abbreviation ("พ.ุย." → พย);
// none of the real abbreviation keys use these marks, so stripping them is lossless.
const monKey = (s: string) => dedot(s).replace(/[ุู่้๊๋็์ํๆ]/g, "");
const thaiMonth = (tok: string): string | undefined => {
  const k = monKey(tok);
  return THAI_MON[k] ?? DEGRADED_MON[k.toLowerCase()];
};

// Parse a Thai date line ("24 มิ.ย. 69 - 08:42:13 น.") into its parts. `mon` is
// undefined when the month glyphs are unreadable/ambiguous — day/year/time are still
// trusted (validated in range) so the caller can defer for month inference. `prefix`
// is the text before the date, where the executed price sits.
type ThaiDate = { day: string; mon?: string; rawMon: string; year: string; hh: string; mm: string; prefix: string };
function parseThaiDate(numLine: string): ThaiDate | null {
  // Strict path (clean spacing). Preferred for the day/time/prefix fields.
  let a: ThaiDate | null = null;
  const td = numLine.match(/(\d{1,2})\s+([฀-๿.\s]+?)\s*(\d{2,4})\s*[-–—]\s*(\d{1,2})[:.](\d{2})/);
  if (td) {
    const dN = +td[1], hN = +td[4], mN = +td[5];
    if (dN >= 1 && dN <= 31 && hN <= 23 && mN <= 59)
      a = { day: td[1], mon: thaiMonth(td[2]), rawMon: td[2].trim(), year: td[3], hh: td[4], mm: td[5], prefix: numLine.slice(0, td.index) };
  }
  if (a?.mon) return a;
  // Degraded fallback: month/day glyphs collapsed into Latin/digits ("26 0.9. 69",
  // "| ก.ค. 69"). Anchor on "- hh:mm", then walk tokens before it: year, month, day.
  // Tried whenever the strict path didn't RESOLVE A MONTH — its different tokenization
  // recovers many months the strict token can't (restoring pre-refactor behaviour).
  let b: ThaiDate | null = null;
  const t = numLine.match(/^(.*?)[-–—]\s*(\d{1,2})[:.](\d{2})/);
  if (t) {
    const toks = t[1].trim().split(/\s+/);
    const y = toks.pop();
    if (y && /^\d{2,4}$/.test(y)) {
      const monToks: string[] = [];
      let dd = "";
      while (toks.length && monToks.length <= 6) {
        const tk = toks.pop()!;
        if (/^[\d|lI]{1,2}$/.test(tk) && monToks.length) { dd = numFix(tk); break; }
        monToks.unshift(tk);
      }
      const dN = parseInt(dd, 10), hN = +t[2], mN = +t[3];
      if (dd && dN >= 1 && dN <= 31 && hN <= 23 && mN <= 59)
        b = { day: dd, mon: thaiMonth(monToks.join("")), rawMon: monToks.join(" ").trim(), year: y, hh: t[2], mm: t[3], prefix: toks.join(" ") };
    }
  }
  if (b?.mon) return b;
  return a ?? b; // no month anywhere → return best fields (strict preferred) for deferral
}
// Thai screenshots print the Buddhist year, short ("69") or full ("2569"); English
// screenshots print the CE year (2026). Normalise everything to CE.
function toCEYear(y: string): number {
  const n = parseInt(y, 10);
  if (y.length <= 2) return 1957 + n; // "69" = 2569 BE = 2026 CE
  if (n >= 2500) return n - 543;      // 2569 BE → 2026 CE
  return n;                           // already CE
}

// OCR digit fixups applied only inside tokens we already believe are numbers.
// "]" is a misread "1"; a number has exactly one decimal point, so extra dots
// ("2,.069.22") are separator noise — keep the last dot only.
const numFix = (s: string) => {
  let t = s.replace(/[Oo]/g, "0").replace(/[lI|\]]/g, "1").replace(/,/g, "");
  const i = t.lastIndexOf(".");
  if (i >= 0) t = t.slice(0, i).replace(/\./g, "") + t.slice(i);
  return t;
};
const toNum = (s: string) => parseFloat(numFix(s));
// A "]" in a share count is either a misread trailing 1 ("0.588568]") or inserted
// noise ("0.144660]1"), and an extra dot can land on either side of the real one
// ("0.1.480446" — the FIRST dot is the decimal there, unlike prices). The broker
// always prints dp decimals, so try every repair variant and pick the one that
// lands on exactly dp.
const qtyFix = (s: string, dp: number) => {
  const variants: string[] = [];
  for (const b of s.includes("]") ? [s.replace(/\]/g, "1"), s.replace(/\]/g, "")] : [s]) {
    variants.push(numFix(b)); // keep-last-dot (numFix default)
    const i = b.indexOf(".");
    if (i >= 0 && i !== b.lastIndexOf(".")) {
      variants.push(numFix(b.slice(0, i + 1) + b.slice(i + 1).replace(/\./g, ""))); // keep-first-dot
    }
  }
  for (const v of variants) if ((v.split(".")[1] || "").length === dp) return v;
  // No point anywhere, and exactly one digit more than the fixed format: OCR swallowed
  // the separator ("11367187" for 1.1367187). The broker always prints `dp` decimals and
  // every count on these pages has a single digit in front, so there is only one place
  // the point can go. A LONGER run is left alone — a point misread AS a digit would put
  // it in the wrong place, and a review flag beats a wrong value.
  const digits = variants[0].replace(/\D/g, "");
  if (!variants[0].includes(".") && digits.length === dp + 1)
    return digits.slice(0, 1) + "." + digits.slice(1);
  return variants[0];
};
// The point above was reconstructed from the format, not read off the screen, so the row
// says so unless the arithmetic confirms it (see emitRow).
const qtyDotWasRestored = (raw: string, fixed: string) => !raw.includes(".") && fixed.includes(".");
// Ticker shapes: a plain symbol (NVDA) or a class share, which the broker prints with a
// dot (BRK.B) while the portfolio and importer store it with a dash (BRK-B). Matching only
// [A-Z]{1,6} truncated "BRK.B" to "BRK" — a valid-LOOKING symbol, so it was emitted with no
// flag at all. SCAN_TICKER finds one in a line; TICKER_OK validates an already-picked one.
// "10 พ.ย. 69 - 1116:34 น." — the first colon of the time is gone, and with it the whole
// date line, which takes the transaction with it. The broker always prints HH:MM:SS, so
// four digits in front of a lone colon can only be HH and MM with the separator lost;
// the same goes for MM and SS behind one. Put it back only when every part is in range.
const fixTimeColon = (s: string) =>
  s.replace(/(?<![\d:])(\d{2})(\d{2}):(\d{2})(?!\d)/g, (m, h, mi, se) =>
      +h <= 23 && +mi <= 59 && +se <= 59 ? `${h}:${mi}:${se}` : m)
   .replace(/(?<!\d)(\d{1,2}):(\d{2})(\d{2})(?!\d)/g, (m, h, mi, se) =>
      +h <= 23 && +mi <= 59 && +se <= 59 ? `${h}:${mi}:${se}` : m);

const SCAN_TICKER = /\b([A-Z]{1,6}(?:[.\-][A-Z]{1,2})?)\b/g;
const TICKER_OK = /^[A-Z]{1,6}(-[A-Z]{1,2})?$/;
const normTicker = (t: string) => t.toUpperCase().replace(/\./g, "-");

// Currency/marker words that match the ticker shape but are never tickers
const NOT_TICKERS = new Set(["USD", "THB", "DCA", "CA", "GOLD", "OZ", "AM", "PM"]);

// True when a and b differ by exactly one edit (substitution, insertion or deletion).
// Used for the portfolio-whitelist fix: OCR reading "IPR" when the portfolio holds
// IIPR (double-I merged into one glyph) is a 1-edit miss.
const editDist1 = (a: string, b: string): boolean => {
  if (a === b) return false;
  const [s, t] = a.length <= b.length ? [a, b] : [b, a];
  if (t.length - s.length > 1) return false;
  if (s.length === t.length) {
    let d = 0;
    for (let i = 0; i < s.length; i++) if (s[i] !== t[i]) d++;
    return d === 1;
  }
  let i = 0, j = 0, skipped = false;
  while (i < s.length && j < t.length) {
    if (s[i] === t[j]) { i++; j++; }
    else if (!skipped) { skipped = true; j++; }
    else return false;
  }
  return true;
};

// ── eng-only rescue pass ───────────────────────────────────────────────────────
// The eng+tha passes sometimes render a Latin ticker as Thai glyphs (IVV → "เง"),
// while an English-only pass reads the ticker fine but mangles the Thai words.
// Extract (share-count → ticker) pairs from the eng-only text: the broker prints
// share counts with 7 decimals, so the count uniquely identifies its row and lets
// the main parse adopt the eng reading for blocks whose ticker it couldn't read.
// Merge ticker hints read at different upscales. Neither scale dominates — 2x reads names
// 3x loses and vice versa ("IPR" at 2x vs the correct "IIPR" at 3x) — so a fixed precedence
// picks wrong half the time. Arbitrate on the portfolio instead: a name the user actually
// holds beats one they don't, and only when neither (or both) are held does 2x win.
export function mergeTickerHints(
  primary: Record<string, string>, secondary: Record<string, string>, known?: string[],
): Record<string, string> {
  const held = new Set((known ?? []).map(k => k.toUpperCase()));
  const out = { ...secondary, ...primary };
  for (const k of Object.keys(out)) {
    const p = primary[k], s = secondary[k];
    if (p && s && p !== s && held.size && !held.has(p) && held.has(s)) out[k] = s;
  }
  return out;
}

export function extractTickerHints(text: string, known?: string[]): Record<string, string> {
  // One-letter tickers (O, V) are normally excluded: mangled Thai sheds stray capitals,
  // and a single letter is indistinguishable from that noise. They are accepted only when
  // the portfolio actually holds that symbol, which is the same whitelist gate the rest of
  // the ticker recovery uses. Without this, "O" — which ONLY the eng pass reads, and only
  // at 3x, since eng+tha renders it as the Thai zero ๐ — can never come through.
  const single = new Set((known ?? []).filter(k => k.length === 1).map(k => k.toUpperCase()));
  const hints: Record<string, string> = {};
  const clash = new Set<string>();
  const add = (q: string, t: string) => {
    const k = numFix(q);
    if (clash.has(k)) return;
    if (hints[k] && hints[k] !== t) { delete hints[k]; clash.add(k); return; } // ambiguous → unusable
    hints[k] = t;
  };
  const qty7 = (l: string) => l.match(/(\d+\.[\d\]]{7})(?!\d)/); // 7-decimal count ("]" = misread 1)
  let pending: string | null = null, ttl = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    // Executed-price/date lines ("... 175.32 26 A.W. 69 - 21:46:06") are not headers —
    // the mangled Thai label can shed uppercase junk that must not be taken as a ticker.
    const dateLine = /[-–—]\s*\d{1,2}[:.]\d{2}/.test(line);
    let ticker: string | null = null;
    if (!dateLine) {
      const pat = single.size ? /\b([A-Z]{1,6}(?:[.\-][A-Z]{1,2})?)\b/g : /\b([A-Z]{2,6}(?:[.\-][A-Z]{1,2})?)\b/g;
      for (const m of line.matchAll(pat)) {
        if (NOT_TICKERS.has(m[1])) continue;
        if (m[1].length === 1 && !single.has(m[1])) continue;   // stray capital, not a held ticker
        ticker = m[1]; break;
      }
    }
    const q = qty7(line);
    if (ticker && q) { add(q[1], ticker); pending = null; continue; }        // sell header: ticker + count
    if (ticker && /\d+\.\d{2}(?!\d)/.test(line)) { pending = ticker; ttl = 3; continue; } // buy header: ticker + total
    if (pending && ttl-- > 0) { if (q) { add(q[1], pending); pending = null; } } // count on a following line
    else if (!dateLine) pending = null;
  }
  return hints;
}

// Ticker hints for several screenshots, extracted image by image. extractTickerHints
// carries a pending ticker from a buy header to the share count on the next few lines,
// so fed glued text, a header at the bottom of one image grabbed a count from the top of
// the next. That false pairing then clashed with the true one and deleted it — and with
// no hint left, the block fell through to the one-letter "O" whitelist guess. Within an
// image the 2x/3x reads are arbitrated as before; across images, readings that agree
// stand, a held name beats an unheld one, and an unresolvable disagreement is dropped.
export function extractTickerHintsByImage(texts: { e2: string; e3: string }[], known?: string[]): Record<string, string> {
  const held = new Set((known ?? []).map(k => k.toUpperCase()));
  const out: Record<string, string> = {};
  const clash = new Set<string>();
  for (const t of texts) {
    const h = mergeTickerHints(extractTickerHints(t.e2, known), extractTickerHints(t.e3, known), known);
    for (const [k, v] of Object.entries(h)) {
      if (clash.has(k)) continue;
      const prev = out[k];
      if (!prev || prev === v) { out[k] = v; continue; }
      if (held.has(v) && !held.has(prev)) { out[k] = v; continue; }
      if (held.has(prev) && !held.has(v)) continue;
      delete out[k]; clash.add(k);
    }
  }
  return out;
}

// Read months from a Thai-ONLY OCR pass. The eng+tha model renders many Thai month
// abbreviations as Latin ("ต.ค." → "A.A.", "ก.พ." → "n.w."), but a tha-only pass reads
// them correctly — at the cost of mangling the Latin tickers/numbers, which the main
// passes already have. Keyed by day+time (both passes read those alike), so the main
// parse can borrow the correctly-read month for a line whose month it lost. Ambiguous
// keys (two dates at the same day+minute — effectively impossible) are dropped.
export function extractMonthHints(thaText: string): Record<string, { mon: string; year: string }> {
  const hints: Record<string, { mon: string; year: string }> = {};
  const clash = new Set<string>();
  for (const raw of thaText.split("\n")) {
    const pd = parseThaiDate(raw.trim().replace(/\](?=\d)/g, "1").replace(/(?<=\d)\]/g, "1"));
    if (!pd?.mon) continue;
    const k = `${pd.day.padStart(2, "0")}|${pd.hh.padStart(2, "0")}:${pd.mm}`;
    if (clash.has(k)) continue;
    if (hints[k] && (hints[k].mon !== pd.mon || hints[k].year !== pd.year)) { delete hints[k]; clash.add(k); continue; }
    hints[k] = { mon: pd.mon, year: pd.year };
  }
  return hints;
}

const decimalsOf = (s: string) => (s.split(".")[1] || "").length;
const SHARE_DP = 7; // the broker always prints share counts with 7 decimals

// Build one leg of a corporate-action split. The "-" leg has no price column and the
// "+" leg has an explicit 0 — exactly the shape importTxCSV pairs into splitHistory.
const splitRow = (symbol: string, iso: string, qtyStr: string, side: "+" | "-"): OcrTxRow => {
  const d = new Date(iso);
  const csvDate = `${String(d.getDate()).padStart(2,"0")}/${String(d.getMonth()+1).padStart(2,"0")}/${d.getFullYear()} ${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`;
  return {
    csv: side === "-" ? `${csvDate},-,${symbol},${qtyStr}` : `${csvDate},+,${symbol},${qtyStr},0`,
    iso, side, symbol, qty: parseFloat(qtyStr), qtyStr,
    price: 0, priceStr: "", check: "unverified", isSplit: true,
  };
};

export function parseActivityText(text: string, hints?: Record<string, string>, known?: string[], monthHints?: Record<string, { mon: string; year: string }>): OcrParseResult {
  const knownSet = new Set((known ?? []).map(s => s.toUpperCase()));
  const lines = text.split("\n").map(l => l.trim()).filter(Boolean);
  // Which screen this is, decided once for the page. The Thai STOCK layout labels every
  // block "จำนวนหุ้น"; its sell headers print "<qty> หุ้น" and NEVER a money total, so a
  // total-style header there is structurally a BUY. That already held per line, but only
  // where OCR left some Thai on the header itself — on th-stock-20/21 it renders ซื้อ as
  // "#9"/"Ho", leaving "#9 IONQ 2.94 USD" with no Thai glyph and the side flagged on a
  // page that cannot contain a sell of that shape. The English screen DOES print a total
  // on sells, hence the gate on the page's own Thai labels. Gold is excluded twice over:
  // its pages say "น้ำหนัก … oz" instead, and flush re-flags a gold block regardless.
  const thaiStockPage = /นวนห/.test(despace(text));
  const rows: OcrTxRow[] = [];
  let incomplete = 0;
  const partials: PartialBlock[] = [];

  // Month glyphs OCR the worst ("ต.ค." → "A.A."), and are sometimes genuinely
  // ambiguous. The broker lists transactions in strict reverse-chronological order, so
  // a row whose month is unreadable but which sits between two neighbours of the SAME
  // month must share it. We collect every readable (day,month,year) as a positional
  // "anchor" (including section headers), and defer blocks whose month didn't resolve
  // until after the pass, then fill them only when the bracketing anchors agree.
  type Draft = Partial<OcrTxRow> & { pendDay?: string; pendHH?: string; pendMM?: string; pendYear?: string; ord?: number; monthReadAs?: string; isCA?: boolean; caOutStr?: string; zeroTicker?: boolean; rawPrice?: string };
  let cur: Draft | null = null;
  const anchors: { ord: number; mon: string; year: number }[] = [];
  const pending: Draft[] = [];
  // Corporate-action legs seen this pass, paired into split rows after the loop.
  const caLegs: { symbol: string; iso: string; qtyStr: string; dir: "in" | "out" }[] = [];

  // Emit a completed draft (iso already set) as a CSV row.
  const emitRow = (c: Draft) => {
    let check: OcrTxRow["check"] = "unverified";
    if (c.currency === "USD" && c.total) {
      const expect = c.qty! * c.price!;
      check = Math.abs(expect - c.total) <= Math.max(0.6, c.total * 0.03) ? "ok" : "mismatch";
      // count x price landing on the printed total IS the proof that the rebuilt decimal
      // point sits where the format says it does — no review flag needed.
      if (check === "ok") c.qtyDotRestored = false;
    }
    const symbol = c.isGold ? "XAUUSD" : c.symbol!;
    const d = new Date(c.iso!);
    const csvDate = `${String(d.getDate()).padStart(2,"0")}/${String(d.getMonth()+1).padStart(2,"0")}/${d.getFullYear()} ${String(d.getHours()).padStart(2,"0")}:${String(d.getMinutes()).padStart(2,"0")}`;
    rows.push({
      csv: `${csvDate},${c.side},${symbol},${c.qtyStr},${c.priceStr}`,
      iso: c.iso!, side: c.side!, symbol,
      qty: c.qty!, qtyStr: c.qtyStr || String(c.qty),
      price: c.price!, priceStr: c.priceStr || String(c.price),
      total: c.total, currency: c.currency, check, isGold: c.isGold,
      sideUncertain: c.sideUncertain, symbolFromHint: c.symbolFromHint,
      symbolHintMismatch: c.symbolHintMismatch, symbolCorrected: c.symbolCorrected,
      monthInferred: c.monthInferred, monthReadAs: c.monthReadAs, monthBracketed: c.monthBracketed,
      qtyDotRestored: c.qtyDotRestored,
    });
  };

  const flush = (atEnd = false) => {
    if (!cur) return;
    // Corporate action ("CA - แตกหรือรวมหุ้น"): not a buy/sell — it has no price, only a
    // +/- share adjustment. Park the leg; the two legs are paired after the pass.
    if (cur.isCA) {
      const q = cur.caOutStr ?? cur.qtyStr;
      const sym = cur.symbol;
      if (q && sym && TICKER_OK.test(sym) && !NOT_TICKERS.has(sym) && cur.iso)
        caLegs.push({ symbol: sym, iso: cur.iso, qtyStr: q, dir: cur.caOutStr ? "out" : "in" });
      cur = null; return;
    }
    // The "Thai total-header = buy" inference only holds for stocks; if the block
    // turned out to be gold (an oz weight line appeared, even with the product name
    // mangled), a USD total could be sale proceeds — downgrade to uncertain.
    if (cur.sideFromTotal && cur.isGold && cur.currency !== "THB") cur.sideUncertain = true;
    // eng-rescue: when the main pass couldn't read this block's ticker, adopt the
    // eng-only pass's reading for this exact share count (flagged in mergeParses).
    // A ticker the main pass DID read cleanly is never overridden — the eng pass can
    // shed uppercase junk — but a disagreement is surfaced as a review flag.
    if (!cur.isGold && cur.qtyStr && hints) {
      const hint = hints[cur.qtyStr];
      const valid = cur.symbol && TICKER_OK.test(cur.symbol) && !NOT_TICKERS.has(cur.symbol);
      if (hint && !valid) {
        cur.symbol = hint;
        // A rescued name the user actually holds has two independent confirmations
        // (the 7-decimal share count matched AND the portfolio contains it) — clean.
        // A rescued name NOT in the portfolio keeps the review flag.
        cur.symbolFromHint = !knownSet.has(hint);
      }
      // Compare NAMES, not spellings: the broker prints class shares with a dot and we
      // store them with a dash, so an eng pass reading "BRK.B" against a stored "BRK-B"
      // was reported as a disagreement about a symbol both passes had read correctly.
      else if (hint && valid && normTicker(hint) !== cur.symbol) cur.symbolHintMismatch = hint;
    }
    // Last resort for the one-letter ticker "O": it has no letter shape to survive Thai
    // OCR (both passes render it as a zero glyph), so nothing above can have read it.
    // Only adopt it when no pass produced a ticker AND the portfolio holds O — a name any
    // pass actually read always wins, and the row is flagged as a whitelist fix.
    if (!cur.isGold && cur.zeroTicker && knownSet.has("O")) {
      const valid = cur.symbol && TICKER_OK.test(cur.symbol) && !NOT_TICKERS.has(cur.symbol);
      if (!valid) { cur.symbol = "O"; cur.symbolCorrected = "๐"; }
    }
    // Portfolio-whitelist fix: a read ticker the user doesn't hold, one edit away from
    // exactly ONE symbol they do hold, is almost certainly that symbol (OCR merged or
    // swapped a glyph). Ambiguity (2+ candidates) leaves the reading alone; the fix is
    // always flagged for review in mergeParses — never silent.
    // A held symbol is the read one plus a class suffix ("BRK" → "BRK-B"): the eng rescue
    // pass reads the base letters but loses the ".B", and one pass reading BRK while the
    // other reads BRK-B splits ONE transaction into two rows. Treated like the edit-1 fix.
    const classOf = (read: string, held: string) =>
      held.startsWith(read + "-") && /^[A-Z]{1,2}$/.test(held.slice(read.length + 1));
    if (!cur.isGold && cur.symbol && knownSet.size && !knownSet.has(cur.symbol)) {
      const cands = [...knownSet].filter(k => editDist1(cur!.symbol!, k) || classOf(cur!.symbol!, k));
      if (cands.length === 1) { cur.symbolCorrected = cur.symbol; cur.symbol = cands[0]; }
    }
    // Price with its point dropped. The row's own total settles where it goes: of the
    // handful of positions, only one makes count x price the amount the screen says was
    // paid, and the rest are out by a factor of ten or more. This needs a USD total — a
    // baht one would need the FX rate, which the page never prints — and an ambiguous or
    // unverifiable candidate is left out entirely rather than guessed at.
    if (cur.price == null && cur.rawPrice && cur.qty && cur.currency === "USD" && cur.total) {
      const d = cur.rawPrice, tol = Math.max(0.02, cur.total * 0.02);
      const hits: string[] = [];
      for (let i = 1; i < d.length; i++) {
        const cand = d.slice(0, i) + "." + d.slice(i);
        const v = parseFloat(cand);
        if (v > 0 && Math.abs(v * cur.qty - cur.total) <= tol) hits.push(cand);
      }
      if (hits.length === 1) { cur.priceStr = hits[0]; cur.price = parseFloat(hits[0]); }
    }
    // A ticker that OCR mangled must not be emitted with a wrong symbol
    const cleanSym = cur.isGold || (cur.symbol && TICKER_OK.test(cur.symbol) && !NOT_TICKERS.has(cur.symbol));
    const complete = cur.side && cleanSym && cur.qty && cur.price;
    if (complete && cur.iso) {
      emitRow(cur);
    } else if (complete && cur.pendDay && cur.pendYear) {
      // Everything but the month — defer for anchor-based month inference after the pass.
      pending.push(cur);
    } else if (cur.side || cur.price || cur.qty) {
      incomplete++;
      // first block on the page, or the one still open when the text ran out
      const edge = atEnd ? "bottom" as const
        : rows.length === 0 && pending.length === 0 && partials.length === 0 && caLegs.length === 0 ? "top" as const
        : undefined;
      const sym = cur.symbol && TICKER_OK.test(cur.symbol) && !NOT_TICKERS.has(cur.symbol) ? cur.symbol : undefined;
      partials.push({ qtyStr: cur.qtyStr, priceStr: cur.priceStr, side: cur.side, symbol: sym, edge });
    }
    cur = null;
  };

  // Month section headers ("December 2025") sit between transaction blocks — treat
  // them as record boundaries so a missed/garbled "Buy XXX" header line can't make
  // the previous record absorb the next block's numbers.
  const MONTH_HEADER = /^(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{4})\b/i;

  for (let li = 0; li < lines.length; li++) {
    const line = lines[li];
    const enHdr = line.match(MONTH_HEADER);
    if (enHdr) { flush(); anchors.push({ ord: li, mon: MONTHS[enHdr[1].slice(0, 3).toLowerCase()], year: parseInt(enHdr[2] ?? line.match(/\d{4}/)![0], 10) }); continue; }
    const compact = despace(line);
    // Thai section header ("มิถุนายน 2569") — full month name + year, no tx content
    const thHdr = compact.match(THAI_FULL_MON);
    if (thHdr && /\d{4}/.test(line) && !/GOLD|oz|USD/i.test(line)) {
      flush();
      anchors.push({ ord: li, mon: THAI_FULL_MON_MAP[thHdr[1]], year: toCEYear(line.match(/\d{4}/)![0]) });
      continue;
    }

    // Corporate action ("CA - แตกหรือรวมหุ้น", i.e. a split) — the "CA" marker is Latin
    // and reliable. These map to +/- share adjustments that the FIFO importer treats
    // specially; rather than risk a bad row, mark the current block to be skipped so the
    // user imports the (rare) split by hand.
    if (/\bCA\b/.test(line) && (compact.includes("แตก") || compact.includes("รวม"))) { if (cur) cur.isCA = true; }

    // New record starts at a Buy/Sell line: "Buy ARM", "Sell ARM" (symbol may touch: "BuyARM")
    const m = line.match(/\b(Buy|Sell)\s*([A-Z][A-Z0-9.\-]{0,9})\b/);
    if (m) {
      flush();
      cur = { side: m[1] === "Buy" ? "B" : "S", symbol: m[2].toUpperCase().replace(/\./g, "-") };
      // English SELL headers carry the share count themselves ("Sell ENPH 1.3241420
      // Shares"), the way the Thai layout does with หุ้น — only the BUY layout puts it on a
      // separate "Shares ..." line. Without this the count is never read and the block is
      // dropped as unfinished even though every line OCR'd perfectly.
      const sh = line.match(/([\d.OolI|\]]{7,})\s*Shares\b/i);
      if (sh) { const f = qtyFix(sh[1], 7); const v = parseFloat(f); if (v > 0) { cur.qty = v; cur.qtyStr = f; } }
    } else {
      // Thai header line. Anchors are all Latin/structural, so they survive the noisy Thai:
      //  • gold: the product name contains GOLD
      //  • buy:  a "<total> บาท/USD" amount (only BUYS show a spent total → side B is
      //          structural, not from the noisy word)
      //  • sell: "<ticker> <shares> หุ้น" (share count; side S needs the ขาย word)
      // A ticker that OCR mangled into Thai simply won't match [A-Z]{1,6} → the block is
      // dropped (missing), never emitted with a wrong symbol.
      const goldHdr = line.match(/\b([A-Z]{2,}-?GOLD)\b/i);
      const anyTotal  = /[\d,OolI|]+\.\d{2}\s*(?:บ|USD|THB)/i.test(line); // a spent/received total → header
      const bahtTotal = /[\d,OolI|]+\.\d{2}\s*(?:บ|THB)/i.test(line);     // baht spent = a BUY, unambiguously
      let sellM = line.match(/\b([A-Z]{1,6}(?:[.\-][A-Z]{1,2})?)\b\s+(-?[\d.OolI|\]]{6,})\s*(?:ห|Ku|Au|Kn)/); // "ticker qty หุ้น" (sell)
      if (sellM && NOT_TICKERS.has(sellM[1])) sellM = null;
      // uppercase-only — a Thai-mangled ticker won't match; skip currency/marker words
      // so "ซื้อ <mangled> 1.60 USD" can't emit USD as the symbol
      let ticker: string | null = null;
      for (const tm of line.matchAll(SCAN_TICKER)) {
        if (!NOT_TICKERS.has(tm[1])) { ticker = tm[1]; break; }
      }
      // The one-letter ticker "O" has no letter shape to survive Thai OCR — both passes
      // render it as a zero glyph (Thai ๐ / Latin 0), leaving the header with no ticker at
      // all. Adopt it only when the portfolio actually holds O, and record what was read so
      // the row is flagged like every other whitelist fix.
      const zeroTicker = !ticker && /(?:^|\s)[๐0](?=\s)/.test(line);
      const sellWord = compact.includes("ขาย") || compact.includes("ยาย") || compact.includes("บาย");
      const buyWord = compact.includes("ซื้อ") || compact.includes("ือ");
      // Share-count + หุ้น unit with an unreadable ticker ("ยาย เง 0.0045730 หุ้น") —
      // still a header; the eng-rescue pass may recover the symbol at flush time.
      const qtyUnit = !sellM && (sellWord || buyWord) ? line.match(/(-?[\d.OolI|\]]{6,})\s*(?:ห|Ku|Au|Kn)/) : null;
      // "ยอดที่ได้รับคืน X USD" (amount refunded) is an auxiliary detail line on a
      // sell-BY-WEIGHT gold row (header shows the oz sold, not a money total; this
      // line gives the USD equivalent afterward) — it carries a total-shaped number
      // but is never itself a header, so it must not open (and thereby prematurely
      // flush) a new record. Field-extraction below still runs on it as normal.
      const isRefundLine = compact.includes("ได้รับคืน");
      if (!isRefundLine && (goldHdr || anyTotal || sellM || qtyUnit)) {
        flush();
        const gold = !!goldHdr;
        // Side priority: the readable Thai word (ยาย/บาย are common OCR renderings of
        // ขาย), else a baht total (definitely a buy). A USD total is ambiguous (a buy can
        // be USD-funded; a gold sale shows USD proceeds), so if the word is unreadable we
        // flag rather than guess silently.
        let side: "B" | "S", uncertain = false, fromTotal = false;
        if (sellWord) side = "S";
        else if (buyWord) side = "B";
        else if (bahtTotal && !sellM) side = "B";
        else if (anyTotal && !sellM && !gold && (/[฀-๿]/.test(line) || thaiStockPage)) {
          // Thai STOCK layout: a sell header prints "<qty> หุ้น", never a money total —
          // so a total-style Thai header is structurally a BUY even when USD-funded.
          // (English headers do print totals on sells → Thai-glyph guard; gold sells
          // print USD proceeds → if the block turns out gold, flush downgrades this.)
          side = "B"; fromTotal = true;
        }
        else { side = sellM ? "S" : "B"; uncertain = true; }
        // When the "<ticker> <qty> หุ้น" shape matched, its capture is the ticker: it is
        // pinned to the share count, unlike `ticker` which is just the line's first
        // uppercase run and can pick up a Thai word OCR'd into caps ("รับ" → "SU NFLX …").
        const picked = sellM?.[1] ?? ticker;
        cur = { side, symbol: gold ? "MTS-GOLD" : (picked ? normTicker(picked) : undefined), isGold: gold, sideUncertain: uncertain, sideFromTotal: fromTotal };
        if (zeroTicker && !sellM) cur.zeroTicker = true;
        const qtyTok = sellM ? sellM[2] : qtyUnit?.[1];
        if (qtyTok && !bahtTotal) {
          const f = qtyFix(qtyTok, 7); const v = parseFloat(f);
          if (v > 0) { cur.qty = v; cur.qtyStr = f; }
          // A negative share count is never a buy/sell — it is the "หัก" (deduct) leg of
          // a corporate action. Keep the magnitude so flush() can pair it with the "รับ".
          else if (v < 0) cur.caOutStr = f.replace(/^-/, "");
        }
      } else if (cur && cur.price != null && (compact.includes("จริง") || /Executed\s*Price/i.test(line))) {
        // A second executed-price line while the open block already has its price means
        // the next block's header was too mangled to detect — flush so the open block
        // can't absorb the stranger's numbers (its own line then belongs to no record).
        flush();
      }
    }
    // Collect a month anchor from ANY readable date line — even one whose transaction
    // block was cut off (no header) contributes its month to bracket nearby ambiguous
    // rows. Runs regardless of whether a block is currently open.
    {
      const pd = parseThaiDate(fixTimeColon(line.replace(/\](?=\d)/g, "1").replace(/(?<=\d)\]/g, "1")));
      if (pd?.mon) anchors.push({ ord: li, mon: pd.mon, year: toCEYear(pd.year) });
    }
    if (!cur) continue;

    // All fields are first-value-wins: within one block each label appears once, so a
    // second occurrence means the next block's header was missed — never overwrite.

    // Total + currency, e.g. "12.09 USD" / "399.74 THB" / "14,000.96 บาท"
    const t = line.match(/([\d,OolI|]+\.\d{2})\s*(USD|THB|บ\s*า\s*ท)/i);
    if (t && cur.total == null) { cur.total = toNum(t[1]); cur.currency = /บ/.test(t[2]) ? "THB" : t[2].toUpperCase(); }

    // "Executed Price 325.00"
    const p = line.match(/Executed\s*Price[\s:]*([\d.,OolI|]+)/i);
    if (p && cur.price == null) { const v = toNum(p[1]); if (v > 0) { cur.price = v; cur.priceStr = numFix(p[1]); } }

    // "3 Jul 2026 - 06:03:10 PM" (dash/en-dash; seconds optional)
    const dm = line.match(/(\d{1,2})\s+([A-Za-z]{3,4})\.?\s+(\d{4})\s*[-–—]\s*(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?/i);
    if (dm && !cur.iso) {
      const mon = MONTHS[dm[2].slice(0, 3).toLowerCase()];
      if (mon) {
        let hh = parseInt(dm[4], 10);
        const ap = (dm[6] || "").toUpperCase();
        if (ap === "PM" && hh !== 12) hh += 12;
        if (ap === "AM" && hh === 12) hh = 0;
        cur.iso = `${dm[3]}-${mon}-${dm[1].padStart(2, "0")}T${String(hh).padStart(2, "0")}:${dm[5]}:00`;
      }
    }

    // Thai date: "24 มิ.ย. 69 - 08:42:13 น." (24h clock, Buddhist year). The executed
    // price sits on this same line before the day, so grab it here too. The time
    // separator tolerates a misread dot ("17.14:24"); "]" next to a digit is a 1.
    if (!cur.iso && !cur.pendDay) {
      const numLine = fixTimeColon(line.replace(/\](?=\d)/g, "1").replace(/(?<=\d)\]/g, "1"));
      const pd = parseThaiDate(numLine);
      if (pd) {
        // Month read here → use it. Else borrow the month a tha-only pass read for this
        // exact day+time (a real read, cross-confirmed by day/time → clean, no flag).
        // Only if that also fails do we defer for same-month-neighbour inference.
        const mh = !pd.mon ? monthHints?.[`${pd.day.padStart(2, "0")}|${pd.hh.padStart(2, "0")}:${pd.mm}`] : undefined;
        if (pd.mon) cur.iso = `${toCEYear(pd.year)}-${pd.mon}-${pd.day.padStart(2, "0")}T${pd.hh.padStart(2, "0")}:${pd.mm}:00`;
        else if (mh) cur.iso = `${toCEYear(mh.year)}-${mh.mon}-${pd.day.padStart(2, "0")}T${pd.hh.padStart(2, "0")}:${pd.mm}:00`;
        else { cur.pendDay = pd.day; cur.pendYear = pd.year; cur.pendHH = pd.hh; cur.pendMM = pd.mm; cur.ord = li; cur.monthReadAs = pd.rawMon; }
        if (cur.price == null) {
          // The executed price sits before the date; keep ALL its decimals (broker shows
          // 2 or 4, e.g. 48.35 / 449.8440). Searching only the pre-date prefix means a
          // mangled price can never be silently replaced by the time digits. A thousands
          // separator read as a space ("3 130.88") is joined first.
          const pre = pd.prefix.replace(/(\d)\s+(?=\d{3}\.\d{2})/g, "$1");
          const pm = pre.match(/([\d,.OolI|]+\.\d{2,})/);
          if (pm) { const v = toNum(pm[1]); if (v > 0) { cur.price = v; cur.priceStr = numFix(pm[1]); } }
          // No point at all ("2115" for 21.15). Where the point goes is decided at flush,
          // once the count is in and the row's own total can settle it — nothing is
          // reconstructed from the digits alone.
          else {
            const dm2 = pre.match(/(?:^|\s)([\dOolI|]{3,8})\s*$/);
            if (dm2) cur.rawPrice = numFix(dm2[1]);
          }
        }
      }
    }

    // A Thai executed-price line with NO date on it. The usual Thai layout prints the price
    // and the date together, so the price is normally taken from the date line's prefix —
    // but a sell whose date sits on a status line ("จับคู่แล้ว และกำลังคืนเงิน 3 ส.ค. 69 -
    // 22:00:26 น.") leaves "ราคาที่ได้จริง 39.1060" alone on its own row, where nothing read
    // it. Requiring the line to carry no time keeps this away from the combined layout.
    if (cur.price == null && compact.includes("จริง") && !/[-–—]\s*\d{1,2}[:.]\d{2}/.test(line)) {
      const pm = line.match(/([\d,.OolI|]+\.\d{2,})\s*$/);
      if (pm) { const v = toNum(pm[1]); if (v > 0) { cur.price = v; cur.priceStr = numFix(pm[1]); } }
    }

    // "Shares 0.0371384" (stocks) or "Weight 0.0029 oz" / "น้ำหนัก 0.0976 oz" (gold, 4dp).
    // The "oz" unit is Latin, so anchoring on it works regardless of label language.
    // OCR sometimes renders "oz" as the Thai digit zero + a stray digit ("๐ 7", "๐ 2") —
    // the Thai glyph for ๐ resembles "o", and the accompanying digit is noise from "z".
    const setQty = (raw: string, dp: number) => {
      const f = qtyFix(raw, dp);
      const v = parseFloat(f);
      if (v > 0) { cur!.qty = v; cur!.qtyStr = f; cur!.qtyDotRestored = qtyDotWasRestored(raw, f); }
    };
    const s = line.match(/Shares[\s:]*([\d.,OolI|\]]+)/i);
    if (s && cur.qty == null) setQty(s[1], 7);
    // The ๐-digit variant of the oz marker is riskier than the literal text (a Thai
    // STOCK line can shed "๐" junk too, which once invented a spurious XAUUSD row),
    // so it carries two extra guards: the number must be shaped exactly like a gold
    // weight (4 decimals), AND the block must not already be a known non-gold stock —
    // a block with a valid ticker that isn't GOLD-ish can never become gold this way.
    const wOz = line.match(/([\d.,OolI|\]]+)\s*[o0]z\b/i);
    const goldable = cur.isGold || !cur.symbol || /GOLD/i.test(cur.symbol);
    const w = wOz || (goldable ? line.match(/(\d+\.\d{4})\s*๐\s?\d/) : null);
    if (w && cur.qty == null) { setQty(w[1], 4); if (cur.qty != null) cur.isGold = true; }
    // Thai buy quantity on its own line ("จำนวนหุ้น 0.0128022"): a Thai-labelled line
    // ending in a 7-decimal number, with no ticker / total / date on it.
    if (cur.qty == null && !cur.isGold && !/[A-Z]{2,}/.test(line) && !/บ|USD|THB|:/.test(line)) {
      const jm = line.match(/([\d.OolI|\]]{7,})\s*$/);
      if (jm) setQty(jm[1], 7);
    }
  }
  flush(true);

  // Resolve deferred (unreadable-month) blocks from positional anchors. A block is
  // filled ONLY when the nearest readable month before it and the nearest after it
  // agree on month+year — a same-month bracket in the broker's strict chronological
  // list. Straddling a month boundary, or missing a neighbour on either side, leaves
  // it unread (never a guessed date). Filled rows are flagged for review.
  for (const p of pending) {
    let before: typeof anchors[0] | undefined, after: typeof anchors[0] | undefined;
    for (const a of anchors) {
      if (a.ord < p.ord!) before = a;                 // anchors are in ascending ord
      else if (a.ord > p.ord! && !after) { after = a; break; }
    }
    if (before && after && before.mon === after.mon && before.year === after.year) {
      p.iso = `${before.year}-${before.mon}-${p.pendDay!.padStart(2, "0")}T${p.pendHH!.padStart(2, "0")}:${p.pendMM}:00`;
      p.monthInferred = true;
      // A block is ~3 lines, so anchors this close are the readable dates of the rows
      // directly above and below. In a strictly chronological list, being between two
      // dates of the same month LEAVES NO OTHER OPTION — that is a proof, not a guess, so
      // it carries no review flag. A distant bracket stays flagged: rows in between could
      // have crossed a month boundary unseen.
      p.monthBracketed = (p.ord! - before.ord) <= 8 && (after.ord - p.ord!) <= 8;
      emitRow(p);
    } else {
      incomplete++;
      partials.push({ qtyStr: p.qtyStr, priceStr: p.priceStr, side: p.side, symbol: p.symbol });
    }
  }

  // Pair the corporate-action legs into split rows. A split shows as two entries —
  // "หัก <sym> -q" (whole position out) and "รับ <sym> q'" (new total in) — on the SAME
  // DAY but not necessarily the same minute (a real fixture has 15:41 vs 15:47). Emit
  // only a complete, self-consistent pair: same symbol, same day, both 7-decimal, and a
  // plausible ratio. Anything else is left out rather than guessed — a wrong split
  // rewrites the whole position, unlike a wrong single buy.
  const dayOf = (iso: string) => iso.slice(0, 10);
  for (const out of caLegs.filter(l => l.dir === "out")) {
    const inLeg = caLegs.find(l => l.dir === "in" && l.symbol === out.symbol && dayOf(l.iso) === dayOf(out.iso));
    if (!inLeg) continue;
    const qOut = parseFloat(out.qtyStr), qIn = parseFloat(inLeg.qtyStr);
    if (!(qOut > 0) || !(qIn > 0)) continue;
    if (decimalsOf(out.qtyStr) !== SHARE_DP || decimalsOf(inLeg.qtyStr) !== SHARE_DP) continue;
    const ratio = qIn / qOut;
    if (!(ratio >= 0.02 && ratio <= 200)) continue; // sanity bound on split factors
    // "-" carries no price column; "+" carries an explicit 0 — that exact shape is what
    // importTxCSV pairs into splitHistory without touching buyHistory (cost stays intact).
    rows.push(splitRow(out.symbol, out.iso, out.qtyStr, "-"));
    rows.push(splitRow(inLeg.symbol, inLeg.iso, inLeg.qtyStr, "+"));
  }

  // Oldest first; a split's "-" leg must land before its "+" leg (the importer buffers
  // the deduct, then pairs it), which matters when both legs share a timestamp.
  rows.sort((a, b) => (new Date(a.iso).getTime() - new Date(b.iso).getTime())
    || (a.side === "-" ? -1 : b.side === "-" ? 1 : 0));
  return { rows, incomplete, partials };
}

// ── Ensemble merge ─────────────────────────────────────────────────────────────
// The same image is OCR'd twice (2x and 3x upscale) — the two passes fail on
// different rows, and the broker always prints Shares with 7 decimals, so:
// prefer the reading with 7 decimals; flag when passes disagree or neither has 7.

export type MergedRow = OcrTxRow & { flags: string[] };
export type MergeResult = { rows: MergedRow[]; incomplete: number; partials?: PartialBlock[] };

// A row only ONE pass managed to parse can still be confirmed against the OTHER
// pass's raw text: if that text has a line carrying the row's price AND its hh:mm
// (the executed-price line — a misassociated price would sit next to a different
// time), with the share count on a nearby line, then all three numbers existed in
// the other pass's view too and its parse merely tripped on layout noise.
function confirmedInText(r: OcrTxRow, text?: string): boolean {
  if (!text) return false;
  const hhmm = r.csv.slice(11, 16);
  const priceKey = r.priceStr.replace(/\./g, "");
  const qtyKey = r.qtyStr.replace(/\./g, "");
  const lines = text.split("\n").map(l => l.replace(/[Oo]/g, "0").replace(/[lI|]/g, "1").replace(/[,\s]/g, ""));
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes(hhmm) || !lines[i].replace(/\./g, "").includes(priceKey)) continue;
    for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j++)
      if (lines[j].replace(/\./g, "").includes(qtyKey)) return true;
  }
  // Second path: the header line carries symbol + share count together (a sell
  // header) with the price on one of the next lines — covers a pass whose date/time
  // collapsed entirely while the header itself stayed readable.
  const symKey = r.symbol.replace(/[Oo]/g, "0").replace(/[lI|]/g, "1");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes(symKey) || !lines[i].replace(/\./g, "").includes(qtyKey)) continue;
    for (let j = i; j <= Math.min(lines.length - 1, i + 2); j++)
      if (lines[j].replace(/\./g, "").includes(priceKey)) return true;
  }
  return false;
}


// The one-letter "O" fix is a guess from a glyph; `r` is a shadow of `o` when it is that
// guess and `o` is a real reading at the same minute and price whose share count ends in
// r's digits — the same block read with its ticker and leading digit lost.
const qtySig = (q: string) => q.replace(/\D/g, "").replace(/^0+/, "");
function isShadowOf(r: OcrTxRow, o: OcrTxRow): boolean {
  return r !== o && r.symbolCorrected === "๐" && o.symbolCorrected !== "๐"
    && o.iso === r.iso && o.priceStr === r.priceStr
    && qtySig(r.qtyStr).length > 0 && qtySig(o.qtyStr).endsWith(qtySig(r.qtyStr));
}

export function mergeParses(a: OcrParseResult, b: OcrParseResult, texts?: { a?: string; b?: string; extra?: string[] }): MergeResult {
  // A row seen in only ONE main pass is flagged unless its time+price+qty can be
  // corroborated somewhere else. "Somewhere else" is the OTHER main pass's raw text
  // plus any `extra` texts the caller supplies (the eng-only / tha-only specialist
  // reads) — an independent OCR of the same pixels finding the same three numbers is
  // strong evidence the value is right, so the flag is dropped. This never changes a
  // value; it only clears a review flag when a second reader agrees.
  // Every row on one screenshot was funded at the same USD/THB rate, so a baht total and
  // a share count imply that rate. When the two passes disagree on a price and the row has
  // no USD total to settle it arithmetically (baht rows never do — the rate isn't printed),
  // the reading whose implied rate matches the rest of the batch is the real one:
  // MRK at 11.03 implies 327 THB/USD, at 111.03 it implies 32.55, and its neighbours sit
  // at 32.55-32.73.
  const impliedFx = (r: OcrTxRow) =>
    r.currency === "THB" && r.total && r.qty > 0 && r.price > 0 ? r.total / (r.price * r.qty) : null;
  const fxSamples = [...a.rows, ...b.rows].map(impliedFx)
    .filter((x): x is number => x !== null && x > 5 && x < 200).sort((x, y) => x - y);
  // median over at least a few rows, so one misread price can't define the reference
  const medianFx = fxSamples.length >= 3 ? fxSamples[fxSamples.length >> 1] : null;

  const extra = texts?.extra || [];
  const confirmedBy = (r: OcrTxRow, primary?: string) =>
    r.isSplit || confirmedInText(r, primary) || extra.some(t => confirmedInText(r, t));
  // Key on date+symbol (NOT side): the Thai side word is noisy, so two passes can
  // disagree on Buy/Sell for the same transaction — we reconcile side here rather than
  // emit two rows. A single symbol won't have two transactions at the same minute.
  const key = (r: OcrTxRow) => r.isSplit ? `${r.iso}|${r.symbol}|${r.side}` : `${r.iso}|${r.symbol}`;
  const bMap = new Map(b.rows.map(r => [key(r), r]));
  const seen = new Set<string>();
  const rows: MergedRow[] = [];

  const finalize = (best: OcrTxRow, side: OcrTxRow["side"], flags: string[], valuesOk = false) => {
    if (best.monthInferred && !best.monthBracketed) flags.push(`OCR อ่านเดือนได้ "${best.monthReadAs}" — เดาเป็นเดือน ${best.csv.slice(3, 5)} จากรายการข้างเคียง ตรวจกับรูป`);
    if (best.qtyDotRestored) flags.push(`OCR อ่านจำนวนหุ้นไม่เจอจุดทศนิยม — เติมเป็น ${best.qtyStr} ตามรูปแบบ 7 หลัก ตรวจกับรูป`);
    if (best.symbolFromHint) flags.push("ชื่อหุ้นอ่านจากรอบภาษาอังกฤษ — ตรวจกับรูป");
    if (best.symbolHintMismatch) flags.push(`รอบภาษาอังกฤษอ่านชื่อหุ้นเป็น ${best.symbolHintMismatch} — ตรวจกับรูป`);
    if (best.symbolCorrected) flags.push(`OCR อ่านได้ "${best.symbolCorrected}" — แก้เป็น ${best.symbol} ตามหุ้นในพอร์ต ตรวจกับรูป`);
    if (!best.isGold && decimalsOf(best.qtyStr) !== SHARE_DP) flags.push(`ทศนิยมจำนวนหุ้นได้ ${decimalsOf(best.qtyStr)} หลัก (ปกติ 7) — อาจอ่านตกหลัก`);
    // A price×qty≠total mismatch only matters if it means the IMPORTED qty or price is
    // wrong — the total itself is never imported (CSV is date,side,symbol,qty,price). When
    // qty and price are corroborated (both passes agree, or confirmed in another read) the
    // odd one out is the misread total, so don't flag: e.g. HEI 340.75×0.0348936=11.89 with
    // the total OCR'd as "1.91" (leading digit dropped) is a fine row, not a review item.
    if (best.check === "mismatch" && !valuesOk)
      flags.push(`ราคา×จำนวน = ${(best.price * best.qty).toFixed(2)} ไม่ตรงกับยอดรวมในรูป ${best.total?.toFixed(2)} — ตรวจกับรูป`);
    const parts = best.csv.split(","); parts[1] = side; // csv was built with best.side; apply the resolved one
    rows.push({ ...best, side, csv: parts.join(","), flags });
  };

  for (const ra of a.rows) {
    const k = key(ra);
    seen.add(k);
    const rb = bMap.get(k);
    const flags: string[] = [];

    // Resolve side: prefer the pass that read ซื้อ/ขาย confidently; flag any disagreement.
    let side = ra.side;
    if (!rb) {
      if (ra.sideUncertain) flags.push("อ่านชนิด ซื้อ/ขาย ไม่ชัด — ตรวจกับรูป");
    } else {
      if (ra.side !== rb.side) {
        side = (ra.sideUncertain && !rb.sideUncertain) ? rb.side : ra.side;
        flags.push("อ่านชนิด ซื้อ/ขาย ไม่ชัด — ตรวจกับรูป");
      } else if (ra.sideUncertain && rb.sideUncertain) {
        flags.push("อ่านชนิด ซื้อ/ขาย ไม่ชัด — ตรวจกับรูป");
      }
    }

    if (!rb) {
      const conf = confirmedBy(ra, texts?.b);
      if (!conf) flags.push("เห็นในรอบ OCR เดียว — ตรวจกับรูป");
      finalize(ra, side, flags, conf); continue;
    }

    // Resolve qty/price: the reading whose price×qty matches the printed USD total wins
    // (arithmetic can't lie); else prefer the 7-decimal Shares read.
    let best = ra;
    // Two independent passes agreeing on both qty AND price corroborates the imported
    // values — a total mismatch then implicates only the (non-imported) total.
    const valuesOk = ra.qtyStr === rb.qtyStr && ra.priceStr === rb.priceStr;
    if (ra.qtyStr === rb.qtyStr && ra.priceStr === rb.priceStr) {
      // Same numbers in both passes, but one pass misread the printed TOTAL (a leading
      // digit drops easily: "11.92" → "1.92") — trust the pass where arithmetic agrees
      // rather than flagging a row that is actually consistent.
      if (ra.check !== "ok" && rb.check === "ok") best = rb;
    } else {
      const aUsd = ra.check === "ok", bUsd = rb.check === "ok";
      if (aUsd !== bUsd) {
        best = aUsd ? ra : rb;
      } else {
        if (ra.qtyStr !== rb.qtyStr) {
          const aOk = decimalsOf(ra.qtyStr) === SHARE_DP;
          const bOk = decimalsOf(rb.qtyStr) === SHARE_DP;
          if (aOk && !bOk) best = ra;
          else if (bOk && !aOk) best = rb;
          else {
            // Both readings have the expected decimals, so decimal count can't choose. The
            // batch FX rate can: a share count is only right if total/(price×qty) lands on
            // the rate the rest of the screenshot implies (HPQ 0.1480446 → 31.4, the
            // 0.4480446 misread → 10.4). Same evidence and same strict thresholds as the
            // price tiebreak, so it only fires when one reading is plainly impossible.
            const bahtQ = [ra, rb].find(r => r.currency === "THB" && r.total)?.total;
            let qtyPick: OcrTxRow | null = null;
            if (medianFx && bahtQ && ra.price > 0) {
              const off = (q: number) => q > 0 ? Math.abs(bahtQ / (ra.price * q) - medianFx) / medianFx : Infinity;
              const oa = off(ra.qty), ob = off(rb.qty);
              if (oa <= 0.15 && ob > 0.5) qtyPick = ra;
              else if (ob <= 0.15 && oa > 0.5) qtyPick = rb;
            }
            if (qtyPick) best = qtyPick;
            else { best = aOk ? ra : rb; if (!ra.isGold && !rb.isGold) flags.push(`จำนวนหุ้นสองรอบไม่ตรงกัน (${ra.qtyStr} / ${rb.qtyStr})`); }
          }
        }
        if (ra.priceStr !== rb.priceStr) {
          // Arithmetic cross-tiebreak: a USD total from EITHER pass settles which price
          // is right — even when the pass that read the price correctly misread its own
          // total. (Real case: "5,189.88" kept but "31.13 USD" mangled to THB in one
          // pass, while the other pass dropped the price's leading digit → "189.88" but
          // kept the USD total.) Applied only when qty agrees, so `best` already carries
          // the right quantity; picks a price only when exactly one satisfies the total.
          const usd = [ra, rb].find(r => r.currency === "USD" && r.total);
          let picked: OcrTxRow | null = null;
          if (usd && usd.total && ra.qtyStr === rb.qtyStr && best.qty) {
            const tol = Math.max(0.6, usd.total * 0.03);
            const okA = Math.abs(ra.price * best.qty - usd.total) <= tol;
            const okB = Math.abs(rb.price * best.qty - usd.total) <= tol;
            if (okA && !okB) picked = ra;
            else if (okB && !okA) picked = rb;
          }
          // Baht fallback: no USD total, but the batch's implied FX rate settles it. The
          // thresholds are deliberately far apart — one reading within 15% of the batch
          // rate AND the other off by more than 50% — so this only fires on an unmistakable
          // misread (MRK implied 327 vs 32.55), never on two plausible readings.
          let fxPick: OcrTxRow | null = null;
          const baht = [ra, rb].find(r => r.currency === "THB" && r.total)?.total;
          if (!picked && medianFx && baht && best.qty > 0) {
            const off = (p: number) => p > 0 ? Math.abs(baht / (p * best.qty) - medianFx) / medianFx : Infinity;
            const oa = off(ra.price), ob = off(rb.price);
            if (oa <= 0.15 && ob > 0.5) fxPick = ra;
            else if (ob <= 0.15 && oa > 0.5) fxPick = rb;
          }
          // The total itself is never imported, so it is never worth a review flag — it is
          // only evidence about the price, which IS imported. When that evidence is
          // decisive (one reading matches the batch rate, the other is off by more than
          // half) the answer is settled and there is nothing for a human to adjudicate, so
          // the row goes through clean, exactly like the USD arithmetic tiebreak above.
          if (picked) best = picked;
          else if (fxPick) best = fxPick;
          else flags.push(`ราคาสองรอบไม่ตรงกัน (${ra.priceStr} / ${rb.priceStr})`);
        }
      }
    }
    finalize(best, side, flags, valuesOk);
  }
  // rows the 2nd pass found that the 1st missed entirely
  for (const rb of b.rows) {
    if (seen.has(key(rb))) continue;
    const flags: string[] = [];
    const conf = confirmedBy(rb, texts?.a);
    if (!conf) flags.push("เห็นในรอบ OCR เดียว — ตรวจกับรูป");
    if (rb.sideUncertain) flags.push("อ่านชนิด ซื้อ/ขาย ไม่ชัด — ตรวจกับรูป");
    finalize(rb, rb.side, flags, conf);
  }

  // Same symbol, share count, price AND minute on two different DAYS is one transaction
  // whose day a pass misread ("1 พ.ค." → "11"), not two — a broker never prints the same
  // 7-decimal share count for a symbol twice in the same minute. Both rows survived
  // unflagged because confirmedInText corroborates on time+price+qty and never looks at
  // the date, so each was "confirmed" by the other pass's text. Collapse the group and
  // flag it: which day is right is exactly what a human has to check.
  const byTx = new Map<string, MergedRow[]>();
  for (const r of rows) {
    const k = `${r.symbol}|${r.qtyStr}|${r.priceStr}|${r.csv.slice(11, 16)}`;
    const g = byTx.get(k); if (g) g.push(r); else byTx.set(k, [r]);
  }
  if (byTx.size !== rows.length) {
    // Snapshot the groups first: the window a disputed row is checked against has to be
    // every OTHER row on the page, so it cannot be read out of a list still being rebuilt.
    const groups = [...byTx.values()];
    const collapsed: MergedRow[] = [];
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi];
      if (g.length === 1) { collapsed.push(g[0]); continue; }
      g.sort((x, y) => new Date(x.iso).getTime() - new Date(y.iso).getTime());
      // One screenshot shows a contiguous slice of history, so a row printed among the
      // others has to fall inside the window they span. ELF read as 11/05 sat outside a
      // page running 26/04-01/05 while its other reading, 01/05, sat inside — decisive.
      // If the disputed row is the newest or oldest on the page both readings can be
      // outside, and then the flag stays rather than a coin flip.
      const others = groups.filter((_, i) => i !== gi).flatMap(x => x.map(r => new Date(r.iso).getTime()));
      let pick: MergedRow | null = null;
      if (others.length >= 2) {
        const lo = Math.min(...others), hi = Math.max(...others);
        const inside = g.filter(r => { const t = new Date(r.iso).getTime(); return t >= lo && t <= hi; });
        if (inside.length === 1) pick = inside[0];
      }
      if (pick) collapsed.push(pick);
      else {
        const days = g.map(r => r.csv.slice(0, 10));
        collapsed.push({ ...g[0], flags: [...g[0].flags, `วันที่สองรอบไม่ตรงกัน (${days.join(" / ")}) — ตรวจกับรูป`] });
      }
    }
    rows.length = 0;
    rows.push(...collapsed);
  }

  // The one-letter "O" fix is a guess from a glyph, made only because no pass read a
  // ticker for that block. When the same minute also has a row at the SAME price whose
  // share count ends in this row's digits, the guess is that row read a second time with
  // its ticker AND its leading digit lost ("CELH 0.1036287" → "๐ 0.036287") — a shadow of
  // a real row, not a second trade, and importing it would buy O that was never bought.
  const shadows = rows.filter(r => rows.some(o => isShadowOf(r, o)));
  if (shadows.length) { const keep = rows.filter(r => !shadows.includes(r)); rows.length = 0; rows.push(...keep); }

  rows.sort((x, y) => new Date(x.iso).getTime() - new Date(y.iso).getTime());
  // "incomplete" must count transactions MISSING FROM THE FINAL output, not per-pass
  // parse failures: a block one pass couldn't finish is often recovered by the other,
  // and must not be reported as unread. Each pass detected (rows + incomplete) record
  // starts; the pass that saw the most is the best estimate of the true transaction
  // count, and anything beyond the merged rows is what genuinely didn't come through.
  const starts = Math.max(a.rows.length + a.incomplete, b.rows.length + b.incomplete);
  return { rows, incomplete: Math.max(0, starts - rows.length), partials: [
    ...(a.partials ?? []).map(x => ({ ...x, pass: "a" as const })),
    ...(b.partials ?? []).map(x => ({ ...x, pass: "b" as const })),
  ] };
}

// ── Multi-image merge ──────────────────────────────────────────────────────────
// Several screenshots must be parsed ONE IMAGE AT A TIME and merged afterwards, never
// glued into one text first. The parser is a single linear scan, and consecutive
// screenshots of a scrolled list overlap and cut a row at the seam: glued together, the
// block left open at the bottom of image 1 ran straight into the top of image 2 — which
// is NOT its continuation, the screens overlap — and absorbed another row's numbers into
// an unflagged wrong row. The overlap also read every shared row twice, and since
// mergeParses counts unread as (blocks seen − rows emitted), each duplicate was reported
// as "อ่านไม่ครบ". mergeParses' own "one screenshot is a contiguous slice" window check
// assumes a single image too. Per image, every one of those assumptions holds again.
export type ImageText = { t2: string; t3: string; extra?: string[] };

export function parseImages(
  imgs: ImageText[], hints?: Record<string, string>, known?: string[],
  monthHints?: Record<string, { mon: string; year: string }>,
): MergeResult & { source: number[]; incompleteBy: number[] } {
  const parts = imgs.map(p => mergeParses(
    parseActivityText(p.t2, hints, known, monthHints),
    parseActivityText(p.t3, hints, known, monthHints),
    { a: p.t2, b: p.t3, extra: p.extra }));
  return mergeImages(parts);
}

// Union of per-image results. Only readings from DIFFERENT screenshots are ever merged:
// two rows from the same image are mergeParses' business, and the same image is the one
// place where two distinct trades can legitimately share a minute. Across images, the same
// transaction on two overlapping screenshots is ONE row — identical readings collapse (the
// cleaner copy wins); differing readings defer to a clean one if there is one, otherwise
// all are kept and flagged, since two images disagreeing is what a human has to look at.
export function mergeImages(parts: MergeResult[]): MergeResult & { source: number[]; incompleteBy: number[] } {
  type Tagged = { r: MergedRow; i: number };
  const all: Tagged[] = parts.flatMap((p, i) => p.rows.map(r => ({ r, i })));
  const txKey = (r: MergedRow) => r.isSplit ? `${r.iso}|${r.symbol}|${r.side}` : `${r.iso}|${r.symbol}`;
  const groups = new Map<string, Tagged[]>();
  for (const x of all) { const k = txKey(x.r); const g = groups.get(k); if (g) g.push(x); else groups.set(k, [x]); }
  let out: Tagged[] = [];
  for (const g of groups.values()) {
    if (new Set(g.map(x => x.i)).size === 1) { out.push(...g); continue; }
    const byCsv = new Map<string, Tagged>();
    for (const x of g) { const y = byCsv.get(x.r.csv); if (!y || x.r.flags.length < y.r.flags.length) byCsv.set(x.r.csv, x); }
    const uniq = [...byCsv.values()];
    if (uniq.length === 1) { out.push(uniq[0]); continue; }
    const clean = uniq.filter(x => !x.r.flags.length);
    if (clean.length === 1) {
      // the clean reading covers the other screenshots' versions; rows from its OWN
      // screenshot are separate trades and stay
      out.push(clean[0], ...uniq.filter(x => x !== clean[0] && x.i === clean[0].i));
      continue;
    }
    const vals = uniq.map(x => x.r.csv.split(",").slice(3).join(" @ ")).join(" / ");
    for (const x of uniq) out.push({ ...x, r: { ...x.r, flags: [...x.r.flags, `รูปที่ซ้อนกันอ่านได้ไม่ตรงกัน (${vals}) — ตรวจกับรูป`] } });
  }

  // Same symbol, share count, price and minute on two different DAYS from two different
  // screenshots is one trade whose day one of them misread ("1 พ.ค." → "11") — the check
  // mergeParses runs within an image, which per-image parsing no longer gives a chance to
  // see across images. Collapse to one row and flag: which day is right needs a human.
  const byTx = new Map<string, Tagged[]>();
  for (const x of out) {
    if (x.r.isSplit) continue;
    const k = `${x.r.symbol}|${x.r.qtyStr}|${x.r.priceStr}|${x.r.csv.slice(11, 16)}`;
    const g = byTx.get(k); if (g) g.push(x); else byTx.set(k, [x]);
  }
  for (const g of byTx.values()) {
    if (new Set(g.map(x => x.r.iso)).size < 2 || new Set(g.map(x => x.i)).size < 2) continue;
    g.sort((x, y) => x.r.flags.length - y.r.flags.length);
    const days = [...new Set(g.map(x => x.r.csv.slice(0, 10)))];
    const keep = { ...g[0], r: { ...g[0].r, flags: [...g[0].r.flags, `วันที่ไม่ตรงกันระหว่างรูป (${days.join(" / ")}) — ตรวจกับรูป`] } };
    out = out.filter(x => !g.includes(x)); out.push(keep);
  }

  // An "O" guess whose real reading came through on another screenshot
  out = out.filter(x => !out.some(o => isShadowOf(x.r, o.r)));
  out.sort((x, y) => new Date(x.r.iso).getTime() - new Date(y.r.iso).getTime());

  // ── unread ──
  // A row cut at the edge of one screenshot is unfinished THERE but read whole on the
  // overlapping next one, and must not be reported as unread. An unfinished block is
  // explained by a final row with the same share count — or, lacking one, price — compared
  // as bare digits (a damaged read: "0 0870467" for 0.0870467), and agreeing on side and
  // symbol wherever the block read them.
  const digits = (v?: string) => (v ?? "").replace(/\D/g, "");
  // A split leg's side is "-"/"+", and a block cut mid-way through a corporate action
  // reads its "หัก"/"รับ" label as a buy/sell unreliably (one cut CRWD block read "S" with
  // the "+" leg's count) — so a split row's side is not evidence either way.
  const sameSide = (p: PartialBlock, r: MergedRow) => r.isSplit || !p.side || !r.side || p.side === r.side;
  const matches = (p: PartialBlock, r: MergedRow) =>
    (p.qtyStr ? digits(p.qtyStr) === digits(r.qtyStr) : !!p.priceStr && digits(p.priceStr) === digits(r.priceStr))
    && sameSide(p, r) && (!p.symbol || p.symbol === r.symbol);
  // A header cut by the screen edge reads no number at all. It is a seam cut only if
  // another screenshot provably continues PAST that edge: it shares a complete row with
  // this one (so they overlap) and holds rows beyond this one's last row on the cut side.
  // The list is newest-first, so past the bottom edge is older and past the top is newer.
  const t = (r: MergedRow) => new Date(r.iso).getTime();
  const imgRows = parts.map((_, i) => all.filter(x => x.i === i).map(x => x.r));
  const shares = (i: number, j: number) => imgRows[i].some(r => imgRows[j].some(o => txKey(o) === txKey(r)));
  const continuesPast = (i: number, edge: "top" | "bottom") => {
    if (!imgRows[i].length) return false;
    const lo = Math.min(...imgRows[i].map(t)), hi = Math.max(...imgRows[i].map(t));
    return imgRows.some((rows, j) => j !== i && shares(i, j)
      && rows.some(r => edge === "bottom" ? t(r) < lo : t(r) > hi));
  };
  // A cut header that DID read its ticker is checked more tightly: the row it was cut from
  // is the very next one past this screenshot's edge in the merged list, so that row must
  // come from another screenshot and carry the same ticker and side. Not merely "some row
  // of that ticker" — repeat buys of one name are the norm, and a lost one must not be
  // explained away by a different day's purchase.
  // Times only have minute resolution, so the cut row can share its minute with this
  // screenshot's edge row (AXON and FSLR both at 08:28): the candidates are every row from
  // another screenshot at or past the edge minute that this screenshot did not itself read,
  // and of those, the ones nearest the edge.
  const nextPast = (i: number, edge: "top" | "bottom"): MergedRow[] => {
    if (!imgRows[i].length) return [];
    const lo = Math.min(...imgRows[i].map(t)), hi = Math.max(...imgRows[i].map(t));
    const own = new Set(imgRows[i].map(txKey));
    const beyond = out.filter(x => x.i !== i && !own.has(txKey(x.r))
      && (edge === "bottom" ? t(x.r) <= lo : t(x.r) >= hi)).map(x => x.r);
    if (!beyond.length) return [];
    const near = edge === "bottom" ? Math.max(...beyond.map(t)) : Math.min(...beyond.map(t));
    return beyond.filter(r => t(r) === near);
  };
  const explained = (p: PartialBlock, i: number) => {
    if (p.qtyStr || p.priceStr) return out.some(x => matches(p, x.r));
    if (!p.edge) return false;
    if (p.symbol) return nextPast(i, p.edge).some(n => n.symbol === p.symbol && sameSide(p, n));
    return continuesPast(i, p.edge);
  };
  const incompleteBy = parts.map((p, i) => {
    if (!p.incomplete || parts.length < 2 || !p.partials?.length) return p.incomplete;
    const left = (pass: "a" | "b") => p.partials!.filter(x => (x.pass ?? "a") === pass && !explained(x, i)).length;
    return Math.min(p.incomplete, Math.max(left("a"), left("b")));
  });
  return {
    rows: out.map(x => x.r),
    source: out.map(x => x.i),
    incomplete: incompleteBy.reduce((s, n) => s + n, 0),
    incompleteBy,
  };
}
