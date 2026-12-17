// Regression tests for the OCR screenshot-import pipeline (app/lib/ocr.ts).
// Runs the REAL pipeline — the SAME shared preprocessing the browser runs
// (lib/preprocess; jimp only decodes/encodes) → tesseract.js OCR →
// parseActivityText → mergeParses — against real broker screenshots in
// tests/fixtures/ with hand-verified ground truth.
//
// Run: npm run test:ocr   (no network needed — language data comes from
// node_modules/@tesseract.js-data/eng, a devDependency)
//
// The hard invariant is SILENT WRONG === 0: a row may be wrong only if it
// carries a review flag. Exact-match counts are baselines from the tesseract
// version pinned in package-lock — if an upgrade drops them, investigate.

import { Jimp, JimpMime } from "jimp";
import fs from "fs";
import { createWorker } from "tesseract.js";
import { execSync } from "child_process";
import { fileURLToPath } from "url";
import path from "path";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = (f) => path.join(ROOT, "tests", "fixtures", f);

// compile the TS modules on the fly so the test always runs the current source
const src = execSync("npx esbuild app/lib/ocr.ts --format=esm", { cwd: ROOT }).toString();
const { parseActivityText, mergeParses, extractTickerHints, mergeTickerHints, extractMonthHints, parseImages, mergeImages, extractTickerHintsByImage } = await import("data:text/javascript;base64," + Buffer.from(src).toString("base64"));
const preSrc = execSync("npx esbuild app/lib/preprocess.ts --format=esm", { cwd: ROOT }).toString();
const { grayscaleNormalize, resizeBilinear } = await import("data:text/javascript;base64," + Buffer.from(preSrc).toString("base64"));
// --bundle inlines jpeg-js so this is byte-for-byte the decoder the browser bundle runs
const dfSrc = execSync("npx esbuild app/lib/digitfix.ts --format=esm", { cwd: ROOT }).toString();
const { repairCounts, wordsOf, isDamagedCount, DIGIT_PARAMS } = await import("data:text/javascript;base64," + Buffer.from(dfSrc).toString("base64"));
const decSrc = execSync("npx esbuild app/lib/decode.ts --format=esm --bundle", { cwd: ROOT }).toString();
const { decodeImage } = await import("data:text/javascript;base64," + Buffer.from(decSrc).toString("base64"));

let pass = 0, fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass++; console.log("✓ " + name); }
  else { fail++; console.log("✗ FAIL " + name + (detail ? " — " + detail : "")); }
};

// ── Unit tests (no OCR, synthetic text) ───────────────────────────────────────

{
  // mergeImages — the rules for combining per-screenshot results
  const row = (csv, flags = [], extra = {}) => {
    const [d, t] = csv.split(",")[0].split(" "); const [dd, mm, yy] = d.split("/");
    const [, side, symbol, qtyStr, priceStr] = csv.split(",");
    return { csv, iso: `${yy}-${mm}-${dd}T${t}:00`, side, symbol, qtyStr, priceStr, qty: +qtyStr, price: +priceStr, check: "unverified", flags, ...extra };
  };
  const A = "23/07/2026 08:29,B,LMT,0.0053551,549.00", B = "23/07/2026 08:30,B,RXRX,1.0034129,2.93";
  let m = mergeImages([{ rows: [row(A), row(B)], incomplete: 0 }, { rows: [row(B)], incomplete: 0 }]);
  check("mergeImages: a row on two overlapping screenshots is ONE row", m.rows.length === 2 && m.incomplete === 0, m.rows.map(r => r.csv).join("|"));
  m = mergeImages([{ rows: [row(B, ["เห็นในรอบ OCR เดียว — ตรวจกับรูป"])], incomplete: 0 }, { rows: [row(B)], incomplete: 0 }]);
  check("mergeImages: the cleaner copy of a duplicate wins", m.rows.length === 1 && m.rows[0].flags.length === 0);
  m = mergeImages([{ rows: [row(B)], incomplete: 0 }, { rows: [row("23/07/2026 08:30,B,RXRX,1.0034129,2.98", ["x"])], incomplete: 0 }]);
  check("mergeImages: a flagged misread defers to a clean reading of the same tx", m.rows.length === 1 && m.rows[0].csv === B);
  m = mergeImages([{ rows: [row(B)], incomplete: 0 }, { rows: [row("23/07/2026 08:30,B,RXRX,1.0034129,2.98")], incomplete: 0 }]);
  check("mergeImages: two clean readings that disagree are both kept and flagged",
    m.rows.length === 2 && m.rows.every(r => r.flags.some(f => f.includes("ไม่ตรงกัน"))));
  // seam cuts
  const cutQty = { rows: [row(A)], incomplete: 1, partials: [{ qtyStr: "1.0034129", priceStr: undefined }] };
  m = mergeImages([cutQty, { rows: [row(B)], incomplete: 0 }]);
  check("mergeImages: an unfinished block another screenshot read whole is not unread", m.incomplete === 0, `got ${m.incomplete}`);
  m = mergeImages([{ rows: [row(A)], incomplete: 1, partials: [{ qtyStr: "9.9999999" }] }, { rows: [row(B)], incomplete: 0 }]);
  check("mergeImages: an unfinished block nobody read stays unread", m.incomplete === 1, `got ${m.incomplete}`);
  // B (08:30) is newer than A (08:29); the list is newest-first, so B sits ABOVE A
  const stub = { rows: [row(A)], incomplete: 1, partials: [{ edge: "top" }] };
  m = mergeImages([stub, { rows: [row(A), row(B)], incomplete: 0 }]);
  check("mergeImages: an edge-cut header is cleared when the screenshots provably overlap", m.incomplete === 0, `got ${m.incomplete}`);
  m = mergeImages([stub, { rows: [row(B)], incomplete: 0 }]);
  check("mergeImages: ...but kept when they share no row (may not meet at all)", m.incomplete === 1, `got ${m.incomplete}`);
  // review: overlap on ONE side says nothing about the other edge — a header cut at the
  // BOTTOM of the last screenshot is lost even though that screenshot overlaps the one
  // above it
  m = mergeImages([{ rows: [row(A)], incomplete: 1, partials: [{ edge: "bottom" }] }, { rows: [row(A), row(B)], incomplete: 0 }]);
  check("mergeImages: a bottom-edge stub is NOT cleared by a neighbour that only continues upward", m.incomplete === 1, `got ${m.incomplete}`);
  // a cut header that read its ticker: the row it came from is the NEXT one past the
  // edge, even at the same minute as the edge row (AXON and FSLR both 08:28)
  const FSLR = "23/07/2026 08:28,B,FSLR,0.0141652,207.55", AXON = "23/07/2026 08:28,B,AXON,0.0058848,499.59";
  m = mergeImages([{ rows: [row(FSLR), row(A)], incomplete: 1, partials: [{ side: "B", symbol: "AXON", edge: "bottom" }] },
                   { rows: [row(FSLR), row(AXON)], incomplete: 0 }]);
  check("mergeImages: a cut ticker matched by the next row past the edge, same minute", m.incomplete === 0, `got ${m.incomplete}`);
  // ...but an AXON bought on another day is not that row (repeat buys of one name)
  m = mergeImages([{ rows: [row(FSLR), row(A)], incomplete: 1, partials: [{ side: "B", symbol: "AXON", edge: "bottom" }] },
                   { rows: [row(FSLR), row("20/07/2026 09:00,B,ISRG,0.0086930,338.20"), row("10/07/2026 09:00,B,AXON,0.0060000,480.00")], incomplete: 0 }]);
  check("mergeImages: a different day's buy of the same ticker does not explain a cut row", m.incomplete === 1, `got ${m.incomplete}`);
  // a corporate-action leg cut mid-read reads its side unreliably — the count decides
  m = mergeImages([{ rows: [row(A)], incomplete: 1, partials: [{ qtyStr: "00870467", side: "S", symbol: "CRWD", edge: "bottom" }] },
                   { rows: [row("02/07/2026 15:05,+,CRWD,0.0870467,0", [], { isSplit: true })], incomplete: 0 }]);
  check("mergeImages: a cut split leg is matched by its count whatever side it read", m.incomplete === 0, `got ${m.incomplete}`);
  m = mergeImages([stub]);
  check("mergeImages: a single cut screenshot keeps its warning", m.incomplete === 1, `got ${m.incomplete}`);
  m = mergeImages([{ rows: [row(A)], incomplete: 1, partials: [{ qtyStr: "1 0034129", edge: true }] }, { rows: [row(B)], incomplete: 0 }]);
  check("mergeImages: a seam partial matches on digits, not formatting (\"1 0034129\")", m.incomplete === 0, `got ${m.incomplete}`);
  // review: two rows of the SAME screenshot are never merged as if they were overlap
  const R2 = "23/07/2026 08:30,B,RXRX,0.5000000,2.93";
  m = mergeImages([{ rows: [row(B), row(R2, ["x"])], incomplete: 0 }, { rows: [row(A)], incomplete: 0 }]);
  check("mergeImages: same-image rows at one minute both survive", m.rows.length === 3, m.rows.map(r => r.csv).join("|"));
  // review: a lost SELL is not explained by a BUY of the same share count
  const buy = "20/07/2026 09:00,B,RXRX,0.5000000,2.10";
  m = mergeImages([{ rows: [row(buy)], incomplete: 1, partials: [{ qtyStr: "0.5000000", side: "S", symbol: "RXRX" }] }, { rows: [row(A)], incomplete: 0 }]);
  check("mergeImages: a lost sell is not 'explained' by a buy of the same count", m.incomplete === 1, `got ${m.incomplete}`);
  // review: two different lost blocks that read nothing are two, not one
  m = mergeImages([{ rows: [row(A)], incomplete: 2, partials: [{ pass: "a" }, { pass: "a" }] }, { rows: [row(B)], incomplete: 0 }]);
  check("mergeImages: two number-less lost blocks count as two", m.incomplete === 2, `got ${m.incomplete}`);
  // review: a day misread on one screenshot is one trade, not two clean ones
  m = mergeImages([{ rows: [row("01/05/2026 08:30,B,ELF,0.1234567,80.00")], incomplete: 0 },
                   { rows: [row("11/05/2026 08:30,B,ELF,0.1234567,80.00")], incomplete: 0 }]);
  check("mergeImages: same trade with a misread day on another screenshot → one flagged row",
    m.rows.length === 1 && m.rows[0].flags.some(f => f.includes("วันที่ไม่ตรงกัน")), m.rows.map(r => r.csv + " " + r.flags.join(";")).join("|"));
  // review: an O guess whose real reading is on ANOTHER screenshot is still a shadow
  m = mergeImages([{ rows: [row("21/07/2026 11:57,B,CELH,0.1036287,28.66")], incomplete: 0 },
                   { rows: [row("21/07/2026 11:57,B,O,0.036287,28.66", ["x"], { symbolCorrected: "๐" })], incomplete: 0 }]);
  check("mergeImages: an O shadow across screenshots is dropped", m.rows.length === 1 && m.rows[0].symbol === "CELH", m.rows.map(r => r.csv).join("|"));
  m = mergeImages([{ rows: [row(A)], incomplete: 0 }, { rows: [row(B)], incomplete: 0 }]);
  check("mergeImages: rows are attributed to their screenshot", m.source.join() === "0,1", m.source.join());
}

{
  // digitfix — which tokens are damaged counts, and what a re-read may change
  check("digitfix: ']' for 1 is damaged", isDamagedCount("0.066800]"));
  check("digitfix: a dropped digit (6 decimals) is damaged", isDamagedCount("0.208761"));
  check("digitfix: a 4-decimal price is NOT a damaged count", !isDamagedCount("185.1640") && !isDamagedCount("45.9580"));
  check("digitfix: a well-formed count is left alone", !isDamagedCount("0.1036287"));
  check("digitfix: a baht total is left alone", !isDamagedCount("99.80"));
  const w = (text) => ({ text, bbox: { x0: 10, y0: 10, x1: 90, y1: 30 } });
  let r = await repairCounts("จำนวนหุ้น 0.066800]\nราคา 45.9580", [w("0.066800]"), w("45.9580")], 200, 100, async () => "0.0668001");
  check("digitfix: a 7-decimal re-read replaces the damaged token", r.text === "จำนวนหุ้น 0.0668001\nราคา 45.9580" && r.repairs.length === 1, JSON.stringify(r));
  r = await repairCounts("จำนวนหุ้น 0.208761", [w("0.208761")], 200, 100, async () => "0.20876");
  check("digitfix: a re-read that is not 7 decimals changes nothing", r.text === "จำนวนหุ้น 0.208761" && r.repairs.length === 0);
  r = await repairCounts("x 10.2087611 y 0.208761", [w("0.208761")], 200, 100, async () => "0.2087611");
  check("digitfix: only the whole token is replaced, never inside another number", r.text === "x 10.2087611 y 0.2087611", r.text);
  // review: two rows read the same damaged count; the first re-read is rejected — the
  // second's value must land on the SECOND row, not overwrite the first
  let n = 0;
  r = await repairCounts("row1 0.208761\nrow2 0.208761", [w("0.208761"), w("0.208761")], 200, 100, async () => (n++ === 0 ? "garbage" : "0.2087615"));
  check("digitfix: a repair lands on its own occurrence", r.text === "row1 0.208761\nrow2 0.2087615", JSON.stringify(r.text));
}

{
  // The "O" whitelist guess must not survive as a shadow of a real row read in the same
  // minute at the same price with its leading digit dropped (CELH 0.1036287 → ๐ 0.036287)
  const mk = (csv, extra = {}) => {
    const [dt, side, symbol, qtyStr, priceStr] = csv.split(","); const [d, t] = dt.split(" "); const [dd, mm, yy] = d.split("/");
    return { csv, iso: `${yy}-${mm}-${dd}T${t}:00`, side, symbol, qtyStr, priceStr, qty: +qtyStr, price: +priceStr, check: "unverified", ...extra };
  };
  const real = mk("21/07/2026 11:57,B,CELH,0.1036287,28.66");
  const ghost = mk("21/07/2026 11:57,B,O,0.036287,28.66", { symbolCorrected: "๐" });
  let m = mergeParses({ rows: [real], incomplete: 0 }, { rows: [ghost], incomplete: 0 });
  check("O guess that shadows a real row is dropped", m.rows.length === 1 && m.rows[0].symbol === "CELH", m.rows.map(r => r.csv).join("|"));
  const ownO = mk("21/07/2026 11:57,B,O,0.0494613,61.26", { symbolCorrected: "๐" });
  m = mergeParses({ rows: [real], incomplete: 0 }, { rows: [ownO], incomplete: 0 });
  check("an O guess with its own price and count is kept (still flagged)", m.rows.length === 2 && m.rows.find(r => r.symbol === "O").flags.length > 0);
}

{
  // extractTickerHintsByImage — a header at the bottom of one image must not pair with a
  // share count at the top of the next (the glued-text failure that deleted a real hint)
  const img1 = "Buy CELH 99.80\n0.1036287\nBuy FSLR 99.80";
  const img2 = "0.0141652\nBuy AXON 99.80\n0.0058848";
  const glued = extractTickerHints(img1 + "\n" + img2);
  const each = extractTickerHintsByImage([{ e2: img1, e3: "" }, { e2: img2, e3: "" }]);
  check("ticker hints glued: bottom header steals the next image's count (the bug)", glued["0.0141652"] === "FSLR");
  check("ticker hints per image: no cross-image pairing", each["0.0141652"] === undefined && each["0.1036287"] === "CELH" && each["0.0058848"] === "AXON", JSON.stringify(each));
}

{
  // Shared preprocessing must be deterministic and match the documented math.
  // a mostly-white page keeps its polarity; a mostly-black one is flipped to match
  const px = new Uint8ClampedArray([255,255,255,255, 255,255,255,255, 255,255,255,255, 0,0,0,255]);
  grayscaleNormalize(px);
  check("preprocess: light page keeps white/black as-is", px[0] === 255 && px[12] === 0, `${px[0]},${px[12]}`);
  // Which way to normalise is decided from the image, not fixed: a light page must be
  // left alone (inverting it costs reads), a dark one flipped to dark-on-light.
  const page = (v) => { const a = new Uint8ClampedArray(16); for (let i = 0; i < 16; i += 4) { a[i] = a[i+1] = a[i+2] = v; a[i+3] = 255; } return a; };
  const lit = page(240), drk = page(20);
  check("preprocess: light page is not inverted", grayscaleNormalize(lit) === false && lit[0] === 240, String(lit[0]));
  check("preprocess: dark page is inverted", grayscaleNormalize(drk) === true && drk[0] > 200, String(drk[0]));
  const r = resizeBilinear(new Uint8ClampedArray([100, 100, 100, 255]), 1, 1, 2);
  check("preprocess: 1x1 → 2x2, value preserved", r.width === 2 && r.height === 2 && [0, 4, 8, 12].every(i => r.data[i] === 100), JSON.stringify([...r.data]));
  // two-pixel gradient upscaled 2x: center-aligned sampling gives 0,0,100,100 → interpolated midpoints
  const g = resizeBilinear(new Uint8ClampedArray([0, 0, 0, 255, 100, 100, 100, 255]), 2, 1, 2);
  check("preprocess: gradient interpolates deterministically", g.width === 4 && g.data[0] === 0 && g.data[4] === 25 && g.data[8] === 75 && g.data[12] === 100,
    [0, 4, 8, 12].map(i => g.data[i]).join(","));
}

// Reproduction of a real bug: OCR missed the "Buy ARM" header of the December
// block, which used to overwrite the still-open Sell record's qty/price.
const passA = `
Results
July 2026
Buy ARM 12.09 USD
Executed Price 325.00 3 Jul 2026 - 06:03:10 PM
Shares 0.0371384
June 2026
Sell ARM 259.56 USD
Executed Price 441.75 18 Jun 2026 - 07:22:56 AM
Shares 0.5885681
December 2025
Executed Price 110.7580 23 Dec 2025 - 10:25:20 PM
Shares 0.1155672
`;
const passB = passA.replace("December 2025\nExecuted Price", "December 2025\nBuy ARM 399.74 THB\nExecuted Price");

{
  const m = mergeParses(parseActivityText(passA), parseActivityText(passB));
  const sell = m.rows.find(r => r.side === "S");
  check("missed-header: sell row uncontaminated", sell?.qtyStr === "0.5885681" && sell?.priceStr === "441.75", sell?.csv);
  const dec = m.rows.find(r => r.iso?.startsWith("2025-12"));
  check("missed-header: dec buy recovered + flagged", dec?.qtyStr === "0.1155672" && dec.flags.length > 0, dec?.csv);
  check("missed-header: 3 rows total", m.rows.length === 3);
}

{
  // "incomplete" must reflect rows MISSING FROM THE MERGED output, not per-pass parse
  // failures. Here each pass fails a DIFFERENT row's date (mangled month) that the
  // other pass reads fine — both rows come through, so incomplete must be 0, not 2.
  const rowA = "ซื้อ MTS-GOLD 249.81 บาท\nราคาที่ได้จริง 3,349.08 14 ก.ค. 68 - 22:35:39 น.\nน้ำหนัก 0.0022 oz";
  const rowB = "ซื้อ MTS-GOLD 749.74 บาท\nราคาที่ได้จริง 3,286.86 9 ก.ค. 68 - 18:36:00 น.\nน้ำหนัก 0.0069 oz";
  const bad = (s) => s.replace(/ก\.ค\./, "n.n."); // month unreadable → that row drops in this pass
  const passX = `${bad(rowA)}\n${rowB}`;      // pass X fails rowA
  const passY = `${rowA}\n${bad(rowB)}`;      // pass Y fails rowB
  const pX = parseActivityText(passX), pY = parseActivityText(passY);
  check("incomplete-accounting setup: each pass drops one, counts 1", pX.rows.length === 1 && pX.incomplete === 1 && pY.rows.length === 1 && pY.incomplete === 1);
  const m = mergeParses(pX, pY, { a: passX, b: passY });
  check("incomplete-accounting: both rows recovered", m.rows.length === 2, JSON.stringify(m.rows.map(r => r.csv)));
  check("incomplete-accounting: merged incomplete is 0 (not 2)", m.incomplete === 0, `got ${m.incomplete}`);

  // A row NEITHER pass can finish is still correctly counted as incomplete.
  const orphan = "ซื้อ MTS-GOLD 100.00 บาท\nราคาที่ได้จริง 3,000.00 5 n.n. 68 - 10:00:00 น.\nน้ำหนัก 0.0030 oz";
  const m2 = mergeParses(parseActivityText(`${rowA}\n${orphan}`), parseActivityText(`${rowA}\n${orphan}`));
  check("incomplete-accounting: genuinely-unread row still counted", m2.rows.length === 1 && m2.incomplete === 1, `rows=${m2.rows.length} inc=${m2.incomplete}`);
}

{
  // Passes disagree on the sell price — the reading matching the printed USD total must win, silently
  const passC = passB.replace("Executed Price 441.75 18 Jun", "Executed Price 110.7580 18 Jun");
  const m = mergeParses(parseActivityText(passC), parseActivityText(passB));
  const sell = m.rows.find(r => r.side === "S");
  check("usd-tiebreak: arithmetic picks 441.75", sell?.priceStr === "441.75", sell?.csv);
  check("usd-tiebreak: no disagreement flag", !sell?.flags.some(f => f.includes("สองรอบ")), JSON.stringify(sell?.flags));
}

{
  // Both passes agree on qty/price but one misread the printed TOTAL ("11.92"→"1.92",
  // a real browser-run case) — the pass whose arithmetic agrees must win: no mismatch flag.
  const good = `Buy RKLB 11.92 USD
Executed Price 68.37 20 Jul 2026 - 09:41:42 AM
Shares 0.1740529`;
  const bad = good.replace("11.92 USD", "1.92 USD");
  for (const [a, b] of [[bad, good], [good, bad]]) {
    const m = mergeParses(parseActivityText(a), parseActivityText(b));
    check(`total-misread (${a === bad ? "A" : "B"} bad): check ok, no flag`,
      m.rows[0]?.check === "ok" && !m.rows[0]?.flags.some(f => f.includes("ยอดรวม")), JSON.stringify(m.rows[0]?.flags));
  }
  // When BOTH passes read the bad total but agree on qty AND price, the imported values
  // are corroborated and the odd one out is the total — which is never imported, so no flag.
  const mb = mergeParses(parseActivityText(bad), parseActivityText(bad), { a: bad, b: bad });
  check("total-misread (both bad, values agree): no flag", !mb.rows[0]?.flags.some(f => f.includes("ยอดรวม")), JSON.stringify(mb.rows[0]?.flags));
  // With nothing to corroborate the values (only one pass saw the row), the flag stays.
  const other = "ไม่มีอะไรเกี่ยวข้องเลย";
  const mo = mergeParses(parseActivityText(bad), parseActivityText(other), { a: bad, b: other });
  check("total-misread (uncorroborated): mismatch stays flagged", mo.rows[0]?.flags.some(f => f.includes("ยอดรวม")), JSON.stringify(mo.rows[0]?.flags));
}

{
  // Prices disagree across passes; a USD total from EITHER pass settles it. Real case:
  // one pass keeps "5,189.88" but its "31.13 USD" got mangled to THB ("บ"); the other
  // pass drops the leading digit → "189.88" but keeps the USD total. 5189.88×0.0060 ≈
  // 31.13 while 189.88×0.0060 ≈ 1.14, so the merge picks 5189.88 with no disagreement flag.
  const A = `ขาย MTS-GOLD 31.13 บ\nราคาที่ได้จริง 5,189.88 11 มี.ค. 69 - 16:55:45 น.\nน้ำหนัก 0.0060 oz`;
  const B = `ขาย MTS-GOLD 31.13 USD\nราคาที่ได้จริง 189.88 11 มี.ค. 69 - 16:55:45 น.\nน้ำหนัก 0.0060 oz`;
  const m = mergeParses(parseActivityText(A), parseActivityText(B), { a: A, b: B });
  check("price-tiebreak: cross-pass USD total picks right price", m.rows[0]?.priceStr === "5189.88", m.rows[0]?.csv);
  check("price-tiebreak: no disagreement flag when arithmetic settles it", !m.rows[0]?.flags.some(f => f.includes("ราคาสองรอบ")), JSON.stringify(m.rows[0]?.flags));
  // But when NEITHER candidate price satisfies the USD total, the flag must stay.
  const D = `ขาย MTS-GOLD 99.99 USD\nราคาที่ได้จริง 5,189.88 11 มี.ค. 69 - 16:55:45 น.\nน้ำหนัก 0.0060 oz`;
  const E = `ขาย MTS-GOLD 99.99 USD\nราคาที่ได้จริง 189.88 11 มี.ค. 69 - 16:55:45 น.\nน้ำหนัก 0.0060 oz`;
  const m2 = mergeParses(parseActivityText(D), parseActivityText(E), { a: D, b: E });
  check("price-tiebreak: neither matches → disagreement flag stays", m2.rows[0]?.flags.some(f => f.includes("ราคาสองรอบ")), JSON.stringify(m2.rows[0]?.flags));
}

{
  // Thousands separator read as a space ("3 130.88") must still yield the full price
  const t = `ซื้อ MTS-GOLD 249.90 บาท
ราคาที่ได้จริง 3 130.88 1 เม.ย. 68 - 22:12:59 น.
น้ำหนัก 0.0023 oz`;
  const m = mergeParses(parseActivityText(t), parseActivityText(t));
  check("space-thousands price joined", m.rows[0]?.priceStr === "3130.88", m.rows[0]?.csv);
}

{
  // A separator OCR swallowed outright — three shapes, all seen on th-stock-20/21.
  // The count: the broker always prints 7 decimals after a single digit, so one digit
  // too many can only be a lost point. It is rebuilt, and flagged because nothing on a
  // BAHT row can confirm it (the FX rate isn't printed).
  const baht = `ซื้อ RXRX 99.98 บาท
ราคาที่ได้จริง 2.56 25 พ.ย. 69 - 20:40:08 น.
จำนวนหุ้น 11367187`;
  let m = mergeParses(parseActivityText(baht), parseActivityText(baht));
  check("lost count point: rebuilt from the 7-decimal format",
    m.rows[0]?.csv === "25/11/2026 20:40,B,RXRX,1.1367187,2.56", m.rows[0]?.csv);
  check("lost count point: flagged when nothing confirms it",
    m.rows[0]?.flags.some(f => f.includes("จุดทศนิยม")), JSON.stringify(m.rows[0]?.flags));
  // Same row with a USD total: count x price lands on it, which IS the confirmation.
  const usd = baht.replace("99.98 บาท", "2.91 USD");
  m = mergeParses(parseActivityText(usd), parseActivityText(usd));
  check("lost count point: no flag once the total proves it",
    m.rows[0]?.csv === "25/11/2026 20:40,B,RXRX,1.1367187,2.56" && !m.rows[0]?.flags.length, JSON.stringify(m.rows[0]));
  // Two digits too many: a point misread AS a digit would land it in the wrong place,
  // so the token is left exactly as read — wrong-looking and flagged, never rewritten.
  const long = baht.replace("11367187", "011367187");
  m = mergeParses(parseActivityText(long), parseActivityText(long));
  check("overlong count is NOT rebuilt", m.rows[0]?.csv.split(",")[3] === "011367187", m.rows[0]?.csv);

  // The time: "1116:34" is HH:MM:SS with the first colon gone. Without it the date line
  // doesn't parse at all and the whole transaction is lost.
  const noColon = `ซื้อ NOW 3.00 USD
ราคาที่ได้จริง 100.55 10 พ.ย. 69 - 1116:34 น.
จำนวนหุ้น 0.0297364`;
  m = mergeParses(parseActivityText(noColon), parseActivityText(noColon));
  check("lost time colon: row still reads", m.rows[0]?.csv === "10/11/2026 11:16,B,NOW,0.0297364,100.55", m.rows[0]?.csv);
  const badTime = noColon.replace("1116:34", "9976:34");   // 99h / 76m — not a time
  m = mergeParses(parseActivityText(badTime), parseActivityText(badTime));
  check("out-of-range digits are not made into a time", m.rows.length === 0, JSON.stringify(m.rows[0]));

  // The price: "2115" is 21.15. Only the row's own USD total says where the point goes —
  // 2.115/211.5 are out by a factor of ten against what the screen says was paid.
  const px = `ซื้อ IONQ 2.94 USD
ราคาที่ได้จริง 2115 25 พ.ย. 69 - 20:38:43 น.
จำนวนหุ้น 0.1385342`;
  m = mergeParses(parseActivityText(px), parseActivityText(px));
  check("lost price point: settled by the row's total", m.rows[0]?.csv.split(",")[4] === "21.15", m.rows[0]?.csv);
  // A baht total can't settle it (unknown FX), so the row is left unread rather than guessed.
  const pxBaht = px.replace("2.94 USD", "99.95 บาท");
  m = mergeParses(parseActivityText(pxBaht), parseActivityText(pxBaht));
  check("lost price point: not guessed without a USD total", m.rows.length === 0, JSON.stringify(m.rows[0]));
}

{
  // Cross-text confirmation: pass B's parse tripped on the row (month mangled beyond
  // repair) but its raw text still carries the price+time line and the oz line — the
  // "seen in one pass" flag must clear. Without that evidence the flag stays.
  const goodText = `ซื้อ MTS-GOLD 249.85 บาท
ราคาที่ได้จริง 3,076.18 9 เม.ย. 68 - 21:00:59 น.
น้ำหนัก 0.0023 oz`;
  const brokenText = goodText.replace("9 เม.ย. 68", "9 ฌฆ.ฑ. 68"); // month unreadable → row drops
  const a = parseActivityText(goodText), b = parseActivityText(brokenText);
  check("cross-text setup: broken pass parses nothing", b.rows.length === 0);
  const m = mergeParses(a, b, { a: goodText, b: brokenText });
  check("cross-text: confirmed row not flagged seen-once", m.rows.length === 1 && !m.rows[0].flags.some(f => f.includes("รอบ OCR เดียว")), JSON.stringify(m.rows[0]?.flags));
  const m2 = mergeParses(a, b, { a: goodText, b: "ไม่มีอะไรเกี่ยวข้องเลย" });
  check("cross-text: unconfirmed row keeps the flag", m2.rows[0]?.flags.some(f => f.includes("รอบ OCR เดียว")), JSON.stringify(m2.rows[0]?.flags));
  // no texts passed (old callers) → behaves as before
  const m3 = mergeParses(a, b);
  check("cross-text: no texts → flag as before", m3.rows[0]?.flags.some(f => f.includes("รอบ OCR เดียว")));
}

{
  // Thai STOCK total-style header = structurally a BUY even in USD (sell headers
  // print "<qty> หุ้น", never a money total) — no side flag despite unreadable ซื้อ
  const t = `ขื้อ SNPS 3.00 USD
ราคาที่ได้จริง 438.8680 9 ก.ค. 69 - 22:34:42 น.
จำนวนหุ้น 0.0068129`;
  const m = mergeParses(parseActivityText(t), parseActivityText(t));
  check("thai-stock USD total: confident B, no side flag", m.rows[0]?.side === "B" && !m.rows[0]?.flags.some(f => f.includes("ซื้อ/ขาย")), JSON.stringify(m.rows[0]));

  // Nothing Thai left ON the header ("#9 IONQ 2.94 USD" — ซื้อ rendered as "#9"), but the
  // page around it is the Thai stock screen, which has no sell of that shape. Structural
  // B, no flag.
  const noThaiHdr = `#9 IONQ 2.94 USD
ราคาที่ได้จริง 21.15 25 พ.ย. 69 - 20:38:43 น.
จำนวนหุ้น 0.1385342`;
  const mNT = mergeParses(parseActivityText(noThaiHdr), parseActivityText(noThaiHdr));
  check("thai page, no Thai on the header: confident B, no side flag",
    mNT.rows[0]?.side === "B" && !mNT.rows[0]?.flags.some(f => f.includes("ซื้อ/ขาย")), JSON.stringify(mNT.rows[0]));
  // The same header on an ENGLISH page has no such guarantee — a sell prints a total too.
  const engPage = `#9 IONQ 2.94 USD
Executed Price 21.15
3 Jul 2026 - 06:03:10 PM
Shares 0.1385342`;
  const mEN = mergeParses(parseActivityText(engPage), parseActivityText(engPage));
  check("english page, no side word: still flagged",
    mEN.rows[0]?.flags.some(f => f.includes("ซื้อ/ขาย")), JSON.stringify(mEN.rows[0]));

  // ...but only for Thai lines: a mangled ENGLISH header (sells DO print USD totals) stays flagged
  const en = `8uy XYZ 12.09 USD
Executed Price 325.00 3 Jul 2026 - 06:03:10 PM
Shares 0.0371384`;
  const men = mergeParses(parseActivityText(en), parseActivityText(en));
  check("mangled EN header: side stays flagged", men.rows[0]?.flags.some(f => f.includes("ซื้อ/ขาย")), JSON.stringify(men.rows[0]?.flags));

  // ...and a block that turns out GOLD (oz line) with a USD total could be sale
  // proceeds — even with the product name mangled past recognition, flush downgrades
  const g = `ขอ M7S-G01D 31.69 USD
ราคาที่ได้จริง 4,527.64 26 พ.ค. 69 - 17:14:24 น.
น้ำหนัก 0.0070 oz`;
  const mg = mergeParses(parseActivityText(g), parseActivityText(g));
  check("mangled-gold USD total: downgraded to uncertain", mg.rows[0]?.symbol === "XAUUSD" && mg.rows[0]?.flags.some(f => f.includes("ซื้อ/ขาย")), JSON.stringify(mg.rows[0]));
}

{
  // eng-rescued name that the portfolio confirms (share count matched + user holds
  // it) has two independent confirmations → clean; not-held stays flagged (tested
  // in the rescue block above).
  const tha = `ยาย เง 0.0045730 หุ้น
ราคาที่ได้จริง 748.48 1 ก.ค. 69 - 20:20:39 น.`;
  const hints = { "0.0045730": "IVV" };
  const m = mergeParses(parseActivityText(tha, hints, ["IVV"]), parseActivityText(tha, hints, ["IVV"]));
  check("rescued name in portfolio: no flag", m.rows[0]?.symbol === "IVV" && !m.rows[0]?.flags.some(f => f.includes("อังกฤษ")), JSON.stringify(m.rows[0]?.flags));
}

{
  // Cross-text confirmation path 2: the other pass's date/time collapsed entirely but
  // its header (symbol + share count) and the price survived → seen-once flag clears.
  const good = `ยาย VIG 0.0140287 หุ้น
ราคาที่ได้จริง 236.09 1 ก.ค. 69 - 15:07:40 น.`;
  const broken = `ยาย VIG 0.0140287 หุ้น
ราคาที่ได้จริง 236.09 เววรงซอ`;
  const a = parseActivityText(good), b = parseActivityText(broken);
  check("cross-text-2 setup: broken pass drops the row", b.rows.length === 0);
  const m = mergeParses(a, b, { a: good, b: broken });
  check("cross-text-2: header+price confirms, no seen-once flag", m.rows.length === 1 && !m.rows[0].flags.some(f => f.includes("รอบ OCR เดียว")), JSON.stringify(m.rows[0]?.flags));
}

{
  // AM/PM edge cases + oldest-first ordering
  const t = `
Buy AAA 10.00 USD
Executed Price 10.00 5 Jan 2026 - 12:15:00 AM
Shares 1.0000000
Buy BBB 20.00 USD
Executed Price 20.00 4 Jan 2026 - 12:30:00 PM
Shares 1.0000000
`;
  const m = mergeParses(parseActivityText(t), parseActivityText(t));
  check("12 AM → 00:xx", m.rows.some(r => r.csv.startsWith("05/01/2026 00:15")));
  check("12 PM → 12:xx", m.rows.some(r => r.csv.startsWith("04/01/2026 12:30")));
  check("sorted oldest first", m.rows[0].symbol === "BBB");
}

{
  // Gold DCA layout: "Weight x oz" (4 decimals) instead of "Shares", THB total,
  // broker product name mapped to XAUUSD; the 7-decimal share flag must NOT fire.
  const t = `
November 2025
Buy MTS-GOLD 399.94 THB
Executed Price 4,127.68 25 Nov 2025 - 08:11:03 AM
Weight 0.0029 oz
`;
  const m = mergeParses(parseActivityText(t), parseActivityText(t));
  const g = m.rows[0];
  check("gold: mapped to XAUUSD", g?.symbol === "XAUUSD", g?.csv);
  check("gold: weight becomes qty", g?.qtyStr === "0.0029");
  check("gold: executed price kept", g?.priceStr === "4127.68");
  check("gold: no 7-decimal flag", !g?.flags.some(f => f.includes("ทศนิยม")), JSON.stringify(g?.flags));
  check("gold: isGold set", g?.isGold === true);
}

{
  // Real broker case: sell-BY-WEIGHT gold row — header shows the oz sold (not a
  // money total), followed by a separate "ยอดที่ได้รับคืน X USD" (refund) detail
  // line. That line must NOT be mistaken for a new header (it has a total-shaped
  // number but no ticker/side word/GOLD marker) — doing so would prematurely flush
  // the still-open block. It DOES still feed cur.total, enabling the USD check.
  const t = `ขาย MTS-GOLD 0.5449 oz
ราคาที่ได้จริง 4,014.74 22 ต.ค. 68 - 07:11:45 น.
ยอดที่ได้รับคืน 2,187.63 USD
ซื้อ MTS-GOLD 3,899.95 บาท
ราคาที่ได้จริง 4,251.51 20 ต.ค. 68 - 08:23:13 น.
น้ำหนัก 0.0278 oz`;
  const p = parseActivityText(t);
  check("refund-line: doesn't fragment the block", p.rows.length === 2 && p.incomplete === 0, JSON.stringify(p));
  const sell = p.rows.find(r => r.side === "S");
  check("refund-line: sell row complete", sell?.qtyStr === "0.5449" && sell?.priceStr === "4014.74", sell?.csv);
  check("refund-line: total captured off the refund line", sell?.total === 2187.63 && sell?.currency === "USD");
  check("refund-line: USD check now verifiable", sell?.check === "ok", sell?.check);
}

{
  // "oz" OCR'd as the Thai digit zero + a stray digit ("๐ 7", "๐ 2") — the ๐ glyph
  // resembles "o"; the accompanying digit is noise from "z". Seen on both a header
  // line (qty inline with the ticker) and a standalone weight line.
  const onHeader = `ขาย MTS-GOLD 0.5189 ๐ 2
ราคาที่ได้จริง 4,189.33 15 ต.ค. 68 - 20:48:00 น.`;
  check("oz-as-๐N on header line", parseActivityText(onHeader).rows[0]?.qtyStr === "0.5189", JSON.stringify(parseActivityText(onHeader).rows));
  const onOwnLine = `ซื้อ MTS-GOLD 70,172.96 บาท
ราคาที่ได้จริง 4,081.98 22 ต.ค. 68 - 07:46:08 น.
น้ำหนัก 0.5212 ๐ 7`;
  check("oz-as-๐N on its own line", parseActivityText(onOwnLine).rows[0]?.qtyStr === "0.5212", JSON.stringify(parseActivityText(onOwnLine).rows));
}

{
  // A stray dot on the WRONG side of a share count ("0.1.480446" → the FIRST dot is
  // the decimal): qtyFix must try both keep-first and keep-last dot and pick the
  // variant with the layout's 7 decimals.
  const t = `ซื้อ HPQ 99.88 บาท
ราคาที่ได้จริง 21.48 12 ม.ค. 69 - 14:59:24 น.
จำนวนหุ้น 0.1.480446`;
  const m = mergeParses(parseActivityText(t), parseActivityText(t));
  check("dot-variant qty: first-dot decimal recovered", m.rows[0]?.qtyStr === "0.1480446", m.rows[0]?.csv);
}

{
  // The ๐-digit oz variant must NEVER convert a known stock block into gold — junk
  // "๐" on a Thai stock line once invented a spurious XAUUSD row. Even a 4-decimal
  // number doesn't qualify when the block already has a non-gold ticker.
  const t = `ซื้อ EOSE 99.82 บาท
ราคาที่ได้จริง 12.9380 4 ก.พ. 69 - 22:02:21 น.
1.9380 ๐ 8
จำนวนหุ้น 0.2419230`;
  const m = mergeParses(parseActivityText(t), parseActivityText(t));
  check("๐-oz guard: stock block stays a stock", m.rows.length === 1 && m.rows[0]?.symbol === "EOSE" && m.rows[0]?.qtyStr === "0.2419230", JSON.stringify(m.rows.map(r => r.csv)));
}

{
  // Month-anchor inference: a row whose month is unreadable ("A.A.") is filled from
  // its neighbours ONLY when the nearest readable month before and after agree — the
  // broker's strict chronological order makes a same-month bracket safe. A bracket this
  // tight (the rows directly above and below) leaves no other month possible, so the row
  // is filled WITHOUT a flag — see the distant-anchor case below, which still flags.
  const bracketed = `ซื้อ MTS-GOLD 100.00 บาท
ราคาที่ได้จริง 4000.00 30 ต.ค. 68 - 10:00:00 น.
น้ำหนัก 0.0100 oz
ขาย MTS-GOLD 24.45 USD
ราคาที่ได้จริง 4076.61 27 A.A. 68 - 08:00:49 น.
น้ำหนัก 0.0060 oz
ซื้อ MTS-GOLD 100.00 บาท
ราคาที่ได้จริง 4081.98 22 ต.ค. 68 - 07:46:08 น.
น้ำหนัก 0.0050 oz`;
  const m = mergeParses(parseActivityText(bracketed), parseActivityText(bracketed), { a: bracketed, b: bracketed });
  const r = m.rows.find(x => x.csv.includes("08:00"));
  check("month-anchor: same-month bracket fills the month", r?.csv === "27/10/2025 08:00,S,XAUUSD,0.0060,4076.61", r?.csv);
  check("month-anchor: an adjacent bracket needs no flag", !r?.flags.length, JSON.stringify(r?.flags));
  // Push the anchors away with unrelated lines: the rows in between could have crossed a
  // month boundary unseen, so the fill becomes a guess again and must say what it read.
  const filler = Array.from({ length: 10 }, (_, i) => `รายการอื่น ${i}`).join("\n");
  const far = bracketed.split("\n").slice(0, 3).join("\n") + "\n" + filler + "\n"
            + bracketed.split("\n").slice(3, 6).join("\n") + "\n" + filler + "\n"
            + bracketed.split("\n").slice(6).join("\n");
  const mf = mergeParses(parseActivityText(far), parseActivityText(far), { a: far, b: far });
  const rf = mf.rows.find(x => x.csv.includes("08:00"));
  check("month-anchor: a distant bracket is still flagged", rf?.flags.some(f => f.includes("เดาเป็นเดือน")), JSON.stringify(rf?.flags));
  check("month-anchor: that flag records what OCR read", rf?.flags.some(f => f.includes('อ่านเดือนได้ "A.A."')), JSON.stringify(rf?.flags));
  check("month-anchor: all 3 rows present", m.rows.length === 3 && m.incomplete === 0, `rows=${m.rows.length} inc=${m.incomplete}`);

  // A month boundary between the neighbours (Oct above, Nov below) is NOT safe → drop.
  const boundary = bracketed.replace("22 ต.ค. 68", "22 พ.ย. 68");
  const mb = mergeParses(parseActivityText(boundary), parseActivityText(boundary));
  check("month-anchor: boundary bracket stays unread", !mb.rows.some(x => x.csv.includes("08:00")) && mb.incomplete === 1, `rows=${mb.rows.length} inc=${mb.incomplete}`);

  // No anchor on one side (row is the very first date, nothing before it) → drop.
  const oneSide = `ขาย MTS-GOLD 24.45 USD
ราคาที่ได้จริง 4076.61 27 A.A. 68 - 08:00:49 น.
น้ำหนัก 0.0060 oz
ซื้อ MTS-GOLD 100.00 บาท
ราคาที่ได้จริง 4081.98 22 ต.ค. 68 - 07:46:08 น.
น้ำหนัก 0.0050 oz`;
  const mo = mergeParses(parseActivityText(oneSide), parseActivityText(oneSide));
  check("month-anchor: single-sided bracket stays unread", !mo.rows.some(x => x.csv.includes("08:00")) && mo.incomplete === 1, `rows=${mo.rows.length} inc=${mo.incomplete}`);

  // A cut-off headerless date line still contributes its month as an anchor.
  const headerless = `ราคาที่ได้จริง 3934.68 30 ต.ค. 68 - 10:42:12 น.
น้ำหนัก 0.0623 oz
ขาย MTS-GOLD 24.45 USD
ราคาที่ได้จริง 4076.61 27 A.A. 68 - 08:00:49 น.
น้ำหนัก 0.0060 oz
ซื้อ MTS-GOLD 100.00 บาท
ราคาที่ได้จริง 4081.98 22 ต.ค. 68 - 07:46:08 น.
น้ำหนัก 0.0050 oz`;
  const mh = mergeParses(parseActivityText(headerless), parseActivityText(headerless), { a: headerless, b: headerless });
  check("month-anchor: headerless date line anchors too", mh.rows.some(x => x.csv === "27/10/2025 08:00,S,XAUUSD,0.0060,4076.61"), JSON.stringify(mh.rows.map(x => x.csv)));
}

{
  // tha-only month rescue: eng+tha rendered the month as Latin ("A.A."), but a tha-only
  // pass read it (keyed by day+time). The month is FILLED as a real read → clean, no flag.
  const main = `ขาย MTS-GOLD 24.45 USD
ราคาที่ได้จริง 4076.61 27 A.A. 68 - 08:00:49 น.
น้ำหนัก 0.0060 oz`;
  const monthHints = extractMonthHints("ราคาที่ได้จริง 4076.61 27 ต.ค. 68 - 08:00:49 น.");
  check("month-hints: extracts day+time → month", monthHints["27|08:00"]?.mon === "10", JSON.stringify(monthHints));
  const m = mergeParses(parseActivityText(main, undefined, undefined, monthHints), parseActivityText(main, undefined, undefined, monthHints), { a: main, b: main });
  check("tha-month: filled from tha-only read", m.rows[0]?.csv === "27/10/2025 08:00,S,XAUUSD,0.0060,4076.61", m.rows[0]?.csv);
  check("tha-month: clean, NOT flagged", m.rows[0]?.flags.length === 0, JSON.stringify(m.rows[0]?.flags));
  // No hint for that day+time → still deferred to neighbour inference (unchanged path).
  const m2 = mergeParses(parseActivityText(main, undefined, undefined, {}), parseActivityText(main, undefined, undefined, {}));
  check("tha-month: no hint → not filled (drops without anchors)", m2.rows.length === 0 && m2.incomplete === 1, `rows=${m2.rows.length} inc=${m2.incomplete}`);
}

{
  // Section header ("ตุลาคม 2568") supplies a month anchor for rows under it.
  const withHeader = `ตุลาคม 2568
ขาย MTS-GOLD 24.45 USD
ราคาที่ได้จริง 4076.61 27 A.A. 68 - 08:00:49 น.
น้ำหนัก 0.0060 oz
ซื้อ MTS-GOLD 100.00 บาท
ราคาที่ได้จริง 4081.98 22 ต.ค. 68 - 07:46:08 น.
น้ำหนัก 0.0050 oz`;
  const m = mergeParses(parseActivityText(withHeader), parseActivityText(withHeader), { a: withHeader, b: withHeader });
  check("month-anchor: section header anchors the month", m.rows.some(x => x.csv === "27/10/2025 08:00,S,XAUUSD,0.0060,4076.61"), JSON.stringify(m.rows.map(x => x.csv)));
}

{
  // "ต.ค." (October) misread as the Thai digit ๓ — either replacing ต entirely
  // ("๓ . ค .") or appearing alongside it ("ต ๓. ค.") — must still resolve to month 10.
  const replaced = `ซื้อ MTS-GOLD 70,172.96 บาท
ราคาที่ได้จริง 4,081.98 22 ๓ . ค . 68 - 07:46:08 น.
น้ำหนัก 0.5212 oz`;
  check("ต→๓ substitution: month resolves", parseActivityText(replaced).rows[0]?.csv.startsWith("22/10/2025"), JSON.stringify(parseActivityText(replaced).rows));
  const inserted = `ซื้อ MTS-GOLD 3,899.95 บาท
ราคาที่ได้จริง 4,251.51 20 ต ๓. ค. 68 - 08:23:13 น.
น้ำหนัก 0.0278 oz`;
  check("๓ insertion alongside ต: month resolves", parseActivityText(inserted).rows[0]?.csv.startsWith("20/10/2025"), JSON.stringify(parseActivityText(inserted).rows));
}

{
  // Thai gold layout (deterministic, no OCR): Thai side words, "ราคาที่ได้จริง" +
  // executed price on the date line, Buddhist year, Thai month, "น้ำหนัก x oz".
  const sell = `
ขาย MTS-GOLD 28.66 USD
ราคาที่ได้จริง 4,094.87 24 มิ.ย. 69 - 08:42:13 น.
น้ำหนัก 0.0070 oz
`;
  const m = mergeParses(parseActivityText(sell), parseActivityText(sell));
  const r = m.rows[0];
  check("thai: ขาย → Sell", r?.side === "S", r?.csv);
  check("thai: → XAUUSD", r?.symbol === "XAUUSD");
  check("thai: Buddhist 69 → 2026", r?.iso?.startsWith("2026-06-24"));
  check("thai: 24h time kept", r?.csv.startsWith("24/06/2026 08:42"));
  check("thai: exec price off date line", r?.priceStr === "4094.87");
  check("thai: weight → qty", r?.qtyStr === "0.0070");
  check("thai: USD cross-check ok", r?.check === "ok");

  const buy = `ซื้อ MTS-GOLD 14,000.96 บาท
ราคาที่ได้จริง 4,357.98 5 มิ.ย. 69 - 21:48:33 น.
น้ำหนัก 0.0976 oz`;
  const mb = mergeParses(parseActivityText(buy), parseActivityText(buy));
  check("thai: ซื้อ → Buy", mb.rows[0]?.side === "B", mb.rows[0]?.csv);
  check("thai: บาท total → THB (unverified)", mb.rows[0]?.currency === "THB" && mb.rows[0]?.check === "unverified");

  // A baht total is unambiguously a BUY, so a garbled side word need NOT flag there
  const bahtBuy = `MTS-GOLD 14,000.96 บาท
ราคาที่ได้จริง 4,357.98 5 มิ.ย. 69 - 21:48:33 น.
น้ำหนัก 0.0976 oz`;
  const mbb = mergeParses(parseActivityText(bahtBuy), parseActivityText(bahtBuy));
  check("thai: baht total → confident Buy (no side flag)", mbb.rows[0]?.side === "B" && !mbb.rows[0]?.flags.some(f => f.includes("ซื้อ/ขาย")), JSON.stringify(mbb.rows[0]));

  // A USD total is ambiguous (buy vs sale proceeds); with no readable side word it must flag
  const usdGarbled = `MTS-GOLD 28.66 USD
ราคาที่ได้จริง 4,094.87 24 มิ.ย. 69 - 08:42:13 น.
น้ำหนัก 0.0070 oz`;
  const mug = mergeParses(parseActivityText(usdGarbled), parseActivityText(usdGarbled));
  check("thai: USD total + unreadable side is flagged", mug.rows[0]?.flags.some(f => f.includes("ซื้อ/ขาย")), JSON.stringify(mug.rows[0]?.flags));

  // Thai stock: buy identified by baht total; sell by "ticker qty หุ้น"; ticker stays ASCII
  const stockBuy = `ซื้อ FSLR 99.80 บาท
ราคาที่ได้จริง 231.99 1 ก.ค. 69 - 17:06:48 น.
จำนวนหุ้น 0.0128022`;
  const msb = mergeParses(parseActivityText(stockBuy), parseActivityText(stockBuy));
  check("thai stock buy: FSLR B", msb.rows[0]?.csv === "01/07/2026 17:06,B,FSLR,0.0128022,231.99", msb.rows[0]?.csv);

  const stockSell = `ขาย OXY 0.1348522 หุ้น
ราคาที่ได้จริง 48.35 1 ก.ค. 69 - 20:21:02 น.`;
  const mss = mergeParses(parseActivityText(stockSell), parseActivityText(stockSell));
  check("thai stock sell: OXY S", mss.rows[0]?.csv === "01/07/2026 20:21,S,OXY,0.1348522,48.35", mss.rows[0]?.csv);

  // Corporate action (CA - แตกหรือรวมหุ้น) is dropped, not emitted as a bad row
  const ca = `รับ NFLX 0.0270022 หุ้น
CA - แตกหรือรวมหุ้น 17 พ.ย. 68 - 15:47:52 น.`;
  const mca = mergeParses(parseActivityText(ca), parseActivityText(ca));
  check("thai stock: corporate action dropped", mca.rows.length === 0, JSON.stringify(mca.rows.map(r => r.csv)));
}

{
  // eng-only rescue pass: the Thai model rendered the ticker as Thai glyphs ("เง"),
  // the eng-only text read it fine — the share count (7 decimals, unique) links them.
  const tha = `ยาย เง 0.0045730 หุ้น
ราคาที่ได้จริง 748.48 1 ก.ค. 69 - 20:20:39 น.`;
  const eng = `ug IVV 0.0045730 Ku
s1mnlaasY 748.48 1 A.A. 69 - 20:20:39 u.`;
  const hints = extractTickerHints(eng);
  check("hints: share count → IVV extracted", hints["0.0045730"] === "IVV", JSON.stringify(hints));
  const m = mergeParses(parseActivityText(tha, hints), parseActivityText(tha, hints));
  check("rescue: mangled ticker recovered", m.rows[0]?.csv === "01/07/2026 20:20,S,IVV,0.0045730,748.48", m.rows[0]?.csv);
  check("rescue: rescued row is flagged", m.rows[0]?.flags.some(f => f.includes("อังกฤษ")), JSON.stringify(m.rows[0]?.flags));
  check("rescue: no hint → still dropped", mergeParses(parseActivityText(tha), parseActivityText(tha)).rows.length === 0);

  // A ticker the Thai pass read cleanly is never overridden by the eng pass (which can
  // shed uppercase junk from mangled Thai labels) — the disagreement becomes a flag.
  const tha2 = `ซื้อ NUE 99.78 บาท
ราคาที่ได้จริง 175.32 26 ก.พ. 69 - 21:46:06 น.
จำนวนหุ้น 0.0181953`;
  const eng2 = `#0 GDS 99.78 un
s1AA 175.32 26 A.W. 69 - 21:46:06 u.
91UdUKU 0.0181953`;
  const h2 = extractTickerHints(eng2);
  const m2 = mergeParses(parseActivityText(tha2, h2), parseActivityText(tha2, h2));
  check("rescue: valid ticker not overridden", m2.rows[0]?.symbol === "NUE", m2.rows[0]?.csv);
  check("rescue: hint disagreement flagged", m2.rows[0]?.flags.some(f => f.includes("GDS")), JSON.stringify(m2.rows[0]?.flags));

  // Uppercase junk on a price/date line must not become a hint ticker
  check("hints: date-line junk ignored", extractTickerHints("s1AA GDS 175.32 26 A.W. 69 - 21:46:06 u.\n91UdUKU 0.0181953")["0.0181953"] === undefined);
}

{
  // Portfolio-whitelist fix: OCR read "IPR" but the user holds IIPR (1 edit away,
  // unique candidate) → corrected + flagged. Never silent, never on ambiguity.
  const tha = `ซื้อ IPR 99.82 บาท
ราคาที่ได้จริง 48.0720 30 ม.ค. 69 - 22:22:43 น.
จำนวนหุ้น 0.0655267`;
  const known = ["IIPR", "AAPL", "MSFT"];
  const m = mergeParses(parseActivityText(tha, undefined, known), parseActivityText(tha, undefined, known));
  check("whitelist: IPR corrected to IIPR", m.rows[0]?.csv === "30/01/2026 22:22,B,IIPR,0.0655267,48.0720", m.rows[0]?.csv);
  check("whitelist: correction is flagged", m.rows[0]?.flags.some(f => f.includes("IPR") && f.includes("พอร์ต")), JSON.stringify(m.rows[0]?.flags));
  // exact match in the portfolio → untouched, no flag
  const known2 = ["IPR", "IIPR"];
  const m2 = mergeParses(parseActivityText(tha, undefined, known2), parseActivityText(tha, undefined, known2));
  check("whitelist: held symbol never rewritten", m2.rows[0]?.symbol === "IPR" && !m2.rows[0]?.flags.some(f => f.includes("พอร์ต")), m2.rows[0]?.csv);
  // two 1-edit candidates → ambiguous, leave the OCR reading alone
  const known3 = ["IIPR", "IPRA"];
  const m3 = mergeParses(parseActivityText(tha, undefined, known3), parseActivityText(tha, undefined, known3));
  check("whitelist: ambiguous candidates → untouched", m3.rows[0]?.symbol === "IPR", m3.rows[0]?.csv);
  // unknown symbol with no near candidate (a first-time buy) → untouched
  const m4 = mergeParses(parseActivityText(tha, undefined, ["NVDA"]), parseActivityText(tha, undefined, ["NVDA"]));
  check("whitelist: distant symbols untouched", m4.rows[0]?.symbol === "IPR", m4.rows[0]?.csv);
}

{
  // English sell layout: the count sits on the header, the date on a status line, and the
  // executed price on a line of its own — none of which the buy layout does.
  const t = ["Sell ENPH 1.3241420 Shares",
             "@ Matched and Settling 3 Aug 2026 - 10:00:34 PM",
             "Executed Price 39.10"].join("\n");
  const m = mergeParses(parseActivityText(t, undefined, ["ENPH"]), parseActivityText(t, undefined, ["ENPH"]), { a: t, b: t });
  check("english sell-by-shares: header count is read", m.rows[0]?.csv === "03/08/2026 22:00,S,ENPH,1.3241420,39.10", m.rows[0]?.csv);
  check("english sell-by-shares: nothing left unread", m.incomplete === 0, `inc=${m.incomplete}`);
}

{
  // Thai sell whose date is on a status line, leaving the executed price alone on its own
  // row — the Thai counterpart of the English sell layout above.
  const t = ["ขาย ENPH 0.4383884 หุ้น",
             "@ จับคู่แล้ว และกำลังคืนเงิน 3 ส.ค. 69 - 22:00:26 น.",
             "ราคาที่ได้จริง 39.1060"].join("\n");
  const m = mergeParses(parseActivityText(t, undefined, ["ENPH"]), parseActivityText(t, undefined, ["ENPH"]), { a: t, b: t });
  check("thai sell, price on its own line", m.rows[0]?.csv === "03/08/2026 22:00,S,ENPH,0.4383884,39.1060", m.rows[0]?.csv);
  check("thai sell, price on its own line: nothing unread", m.incomplete === 0, `inc=${m.incomplete}`);
  // The combined layout must keep taking its price from the date line, not the tail number
  const c = ["ขาย HPQ 0.5745693 หุ้น",
             "ราคาที่ได้จริง 21.89 1 ก.ค. 69 - 20:21:36 น."].join("\n");
  const mc = mergeParses(parseActivityText(c, undefined, ["HPQ"]), parseActivityText(c, undefined, ["HPQ"]), { a: c, b: c });
  check("thai sell, combined price+date still reads the price", mc.rows[0]?.csv === "01/07/2026 20:21,S,HPQ,0.5745693,21.89", mc.rows[0]?.csv);
}

// ── End-to-end OCR tests on real screenshots ──────────────────────────────────

const TRUTH_ALL = [
  "25/04/2024 11:25,B,ARM,0.1117126,96.05", "07/08/2024 00:13,B,ARM,0.0978371,114.4760",
  "02/01/2025 21:46,B,ARM,0.0917583,126.7460", "10/03/2025 21:40,B,ARM,0.0985205,119.3660",
  "12/04/2025 02:30,B,ARM,0.1132871,104.7780", "02/08/2025 02:24,B,ARM,0.0891816,137.2480",
  "30/09/2025 00:23,B,ARM,0.0879153,140.4760", "12/11/2025 21:13,B,ARM,0.0810042,151.35",
  "23/12/2025 22:25,B,ARM,0.1155672,110.7580", "18/06/2026 07:22,S,ARM,0.5885681,441.75",
  "03/07/2026 18:03,B,ARM,0.0371384,325.00",
];
const TRUTH_SINGLE = TRUTH_ALL.slice(-3);

// English US-stock DCA screenshot (dark theme) — three same-day 11.92-USD DCA buys
// + one lump buy. The 11.92 totals are prone to leading-digit drops ("1.92"), which
// the cross-pass arithmetic tiebreak must absorb without flagging.
const TRUTH_DCA = [
  "16/07/2026 20:09,B,IONQ,10.7935135,37.00",
  "20/07/2026 09:41,B,ASTS,0.2052431,57.98",
  "20/07/2026 09:41,B,RKLB,0.1740529,68.37",
  "20/07/2026 09:42,B,SPCX,0.0949493,125.33",
];

// English US-stock DCA screenshot (dark theme), scrolled to the newest entries: two
// 11.91-USD buys on 21 Jul then three 11.92-USD buys on 20 Jul. The bottom IONQ row is
// cut off (header only) and excluded from truth — it must stay incomplete, never wrong.
const TRUTH_DCA2 = [
  "21/07/2026 11:40,B,HEI,0.0348936,340.75",
  "21/07/2026 11:40,B,CELH,0.4148639,28.66",
  "20/07/2026 09:42,B,SPCX,0.0949493,125.33",
  "20/07/2026 09:41,B,RKLB,0.1740529,68.37",
  "20/07/2026 09:41,B,ASTS,0.2052431,57.98",
];

// English US-stock page, DARK theme — so it exercises the other branch of the invert
// decision, alongside the light Thai pages. Also carries a status line the layout has not
// had before ("● Matched and Settling" between the sell header and its executed price),
// and a sell printed as "<qty> Shares" rather than a money total.
const TRUTH_DCA3 = [
  "03/08/2026 22:00,S,ENPH,1.3241420,39.10",
  "03/08/2026 09:15,B,PLTR,0.0948166,126.56",
  "03/08/2026 09:14,B,IIPR,0.2049096,58.66",
];

// Gold DCA screenshot (MTS-GOLD, English) — Weight/oz, THB totals, all map to XAUUSD
const TRUTH_GOLD = [
  "12/11/2024 21:57,B,XAUUSD,0.0043,2611.23", "08/07/2025 01:20,B,XAUUSD,0.0036,3329.87",
  "22/10/2025 07:42,B,XAUUSD,0.0007,4078.18", "07/11/2025 21:47,B,XAUUSD,0.0030,3990.78",
  "25/11/2025 08:11,B,XAUUSD,0.0029,4127.68",
];
// Thai gold screenshot — Thai side words, Buddhist year, Thai months. Thai OCR of
// ซื้อ/ขาย is noisy, so the guarantee here is SILENT-wrong===0 (any misread side is
// flagged); exact ≥4/5 is the measured baseline.
const TRUTH_GOLD_THAI = [
  "26/05/2026 17:14,S,XAUUSD,0.0070,4527.64", "26/05/2026 18:50,S,XAUUSD,0.0220,4512.44",
  "05/06/2026 21:48,B,XAUUSD,0.0976,4357.98", "08/06/2026 09:05,S,XAUUSD,0.0080,4320.64",
  "24/06/2026 08:42,S,XAUUSD,0.0070,4094.87",
];
// Thai gold, LIGHT theme — invert-preprocessing must handle both themes; the
// 3,130.88 price is prone to "3 130.88" (thousands separator read as a space).
const TRUTH_GOLD_THAI_LIGHT = [
  "13/03/2025 10:14,B,XAUUSD,0.0075,2944.63", "18/03/2025 22:19,B,XAUUSD,0.0024,3028.29",
  "24/03/2025 22:24,B,XAUUSD,0.0024,3012.06", "01/04/2025 22:12,B,XAUUSD,0.0023,3130.88",
  "09/04/2025 21:00,B,XAUUSD,0.0023,3076.18", "15/04/2025 20:56,B,XAUUSD,0.0023,3213.12",
];
// Thai gold, 2-image set with sell-BY-WEIGHT rows (header shows oz, not a money
// total, plus a separate "ยอดที่ได้รับคืน" refund line) and OCR misreads unique to
// this pair: "ต.ค." → "๓"-variants, "oz" → "๐+digit". The leading cut-off row in
// image 2a (header off-screen, from an earlier unprovided screenshot) is excluded
// from truth — expected to stay incomplete, never a wrong row.
const TRUTH_GOLD_THAI_2 = [
  "07/10/2025 11:34,B,XAUUSD,0.1630,3974.41", "07/10/2025 11:40,B,XAUUSD,0.1604,3975.18",
  "08/10/2025 10:46,B,XAUUSD,0.1223,4014.67", "15/10/2025 08:04,B,XAUUSD,0.0732,4170.38",
  "15/10/2025 20:48,S,XAUUSD,0.5189,4189.33", "15/10/2025 22:30,B,XAUUSD,0.5171,4200.33",
  "20/10/2025 08:23,B,XAUUSD,0.0278,4251.51", "22/10/2025 07:11,S,XAUUSD,0.5449,4014.74",
  "22/10/2025 07:46,B,XAUUSD,0.5212,4081.98", "27/10/2025 08:00,S,XAUUSD,0.0060,4076.61",
];
// Thai gold, all-buys — several rows' ก.ค. month OCR's to "n.n." in one pass but
// reads fine in the other, so every row is recovered by cross-pass merge. Regression
// guard for the incomplete-counter fix (per-pass failures must not be reported when
// the merged output is complete).
const TRUTH_GOLD_THAI_3 = [
  "27/05/2025 22:09,B,XAUUSD,0.0018,3302.22", "02/06/2025 16:37,B,XAUUSD,0.0022,3345.63",
  "09/06/2025 16:37,B,XAUUSD,0.0022,3321.33", "17/06/2025 22:22,B,XAUUSD,0.0022,3386.27",
  "09/07/2025 18:36,B,XAUUSD,0.0069,3286.86", "14/07/2025 22:35,B,XAUUSD,0.0022,3349.08",
];
// Thai gold, mixed buy + sells — one บาท-total BUY at top, five USD-total SELLS
// (ขาย + "<total> USD" header, weight on its own line). มี.ค. 69 → March 2026.
// Exercises confident-sell detection from a readable ขาย word on USD-total gold rows.
const TRUTH_GOLD_THAI_4 = [
  "11/03/2026 07:03,S,XAUUSD,0.0060,5190.78", "11/03/2026 16:55,S,XAUUSD,0.0060,5189.88",
  "11/03/2026 17:51,S,XAUUSD,0.0090,5188.52", "13/03/2026 07:05,S,XAUUSD,0.0060,5101.84",
  "13/03/2026 21:14,S,XAUUSD,0.0120,5093.40", "16/03/2026 21:59,B,XAUUSD,0.0616,4994.89",
];
// Thai STOCK screenshots (ซื้อ/ขาย + US tickers, จำนวนหุ้น). Thai OCR of symbols/side is
// noisy, so the guarantee is SILENT-wrong===0 (mangled rows drop or flag). CA (รับ/หัก)
// rows are skipped. exact baselines are the measured minimums.
const TRUTH_TH_SELLS = [
  "01/07/2026 20:21,S,OXY,0.1348522,48.35", "01/07/2026 20:20,S,IVV,0.0045730,748.48",
  "01/07/2026 17:06,B,FSLR,0.0128022,231.99", "01/07/2026 15:09,S,QQQM,0.0126133,300.06",
  "01/07/2026 15:08,S,SPHD,0.0612187,50.96", "01/07/2026 15:08,S,SPY,0.0045788,745.00",
  "01/07/2026 15:08,S,SPYD,0.0668001,47.68",
];
// Buys plus a corporate action. The NFLX 1:10 split prints its two legs at DIFFERENT
// minutes (หัก 15:41, รับ 15:47) and in reverse order on screen — they must still pair,
// and the "-" leg must be emitted before the "+" leg for importTxCSV to record a split.
{
  // Class shares print with a dot ("BRK.B") but the portfolio and importer use a dash.
  // Matching only [A-Z]{1,6} truncated it to "BRK" — a valid-LOOKING ticker, so the row
  // came out with the WRONG symbol and no flag at all. Both spellings must normalise.
  const hdr = (sym) => ["ซื ้ อ " + sym + " 99.92 บ า ท",
                        "ร า ค า ท ี ่ ได ้ จ ร ิ ง 469.60 26 เ ม . ย . 69 - 21:12:23 u.",
                        "จ ํ า น ว น ห ุ ้ น 0.0065374"].join("\n");
  for (const sym of ["BRK.B", "BRK-B"]) {
    const t = hdr(sym);
    const m = mergeParses(parseActivityText(t, undefined, ["BRK-B"]), parseActivityText(t, undefined, ["BRK-B"]), { a: t, b: t });
    check(`class-share ticker: ${sym} → BRK-B`, m.rows[0]?.symbol === "BRK-B", m.rows[0]?.csv);
  }
  // plain and single-letter tickers must be untouched by the widened pattern
  for (const sym of ["NVDA", "V"]) {
    const t = hdr(sym);
    const m = mergeParses(parseActivityText(t, undefined, [sym]), parseActivityText(t, undefined, [sym]), { a: t, b: t });
    check(`plain ticker unaffected: ${sym}`, m.rows[0]?.symbol === sym, m.rows[0]?.csv);
  }
}

{
  // The one-letter ticker "O" has no letter shape to survive Thai OCR — both passes render
  // it as a zero glyph. It may be adopted only from the portfolio whitelist, and flagged.
  const t = ["ซื ้ อ ๐ 99.99 บ า ท",
             "ร า ค า ท ี ่ ได ้ จ ร ิ ง 61.26 30 ม ี . ค . 69 - 20:23:17 u.",
             "จ ํ า น ว น ห ุ ้ น 0.0494613"].join("\n");
  const m = mergeParses(parseActivityText(t, undefined, ["O", "HIMS"]), parseActivityText(t, undefined, ["O", "HIMS"]), { a: t, b: t });
  check("zero-glyph ticker: recovered as O from the portfolio", m.rows[0]?.csv === "30/03/2026 20:23,B,O,0.0494613,61.26", m.rows[0]?.csv);
  check("zero-glyph ticker: flagged, never silent", !!m.rows[0]?.flags.length, JSON.stringify(m.rows[0]?.flags));
  // A ticker some pass actually READ beats the glyph-shape guess — seen on a real Thai
  // screenshot where a CRWD row was claimed as "O" until this precedence was fixed.
  const mh = mergeParses(parseActivityText(t, { "0.0494613": "CRWD" }, ["O", "CRWD"]), parseActivityText(t, { "0.0494613": "CRWD" }, ["O", "CRWD"]), { a: t, b: t });
  check("zero-glyph ticker: an eng-pass reading wins over the guess", mh.rows[0]?.symbol === "CRWD", mh.rows[0]?.csv);
  // Not in the portfolio → stays unread rather than guessing a symbol
  const m2 = mergeParses(parseActivityText(t, undefined, ["HIMS"]), parseActivityText(t, undefined, ["HIMS"]));
  check("zero-glyph ticker: not adopted when O isn't held", m2.rows.length === 0 && m2.incomplete === 1, `rows=${m2.rows.length} inc=${m2.incomplete}`);
}

const TRUTH_TH_CA = [
  "23/11/2025 14:40,B,ENPH,0.1143497,26.76", "19/11/2025 11:49,B,ALAB,0.0219307,139.53",
  "19/11/2025 11:48,B,MELI,0.0014788,2069.22", "17/11/2025 08:26,B,TEM,0.0450000,68.00",
  "17/11/2025 15:41,-,NFLX,0.0027002", "17/11/2025 15:47,+,NFLX,0.0270022,0",
];
// The remaining 9 Thai stock screenshots. Ground truth is every fully-visible row
// (partial/cut-off rows at a screen edge are expected to drop). minExact is the measured
// floor — Thai OCR recall is modest, but SILENT-wrong stays 0 and symbols stay valid.
const TH_STOCK_MORE = {
  "th-stock-3.jpg": ["12/12/2025 22:01,B,TMDX,0.0265417,128.10","12/12/2025 09:32,B,LLY,0.0031127,1008.76","12/12/2025 09:31,B,KO,0.0454348,69.11","05/12/2025 21:59,B,LMT,0.0069579,449.8440","26/11/2025 16:56,B,NVDA,0.0087506,181.70"],
  "th-stock-4.jpg": ["16/01/2026 12:49,B,NFLX,0.0358800,88.35","12/01/2026 14:59,B,TSLA,0.0072081,441.17","12/01/2026 14:59,B,HPQ,0.1480446,21.48","12/01/2026 14:59,B,CSCO,0.0437585,72.90","24/12/2025 21:49,B,EOSE,0.2676623,11.9180"],
  "th-stock-5.jpg": ["04/02/2026 22:02,B,IONQ,0.0875916,35.7340","04/02/2026 22:02,B,EOSE,0.2419230,12.9380","04/02/2026 22:02,B,ALAB,0.0202162,154.8260","04/02/2026 22:01,B,ACHR,0.4499856,6.9780","30/01/2026 22:22,B,IIPR,0.0655267,48.0720"],
  "th-stock-6.jpg": ["02/03/2026 21:15,B,LOW,0.0121538,260.00","26/02/2026 21:46,B,NUE,0.0181953,175.32","26/02/2026 21:45,B,HPQ,0.1683732,18.9460","19/02/2026 21:40,B,GOOGL,0.0105228,301.25","19/02/2026 21:39,B,MA,0.0060522,523.7680"],
  "th-stock-7.jpg": ["29/05/2026 11:21,B,NEE,0.0350494,87.02","29/05/2026 11:21,B,HCA,0.0079450,382.63","29/05/2026 11:20,B,APD,0.0108106,282.13","25/05/2026 13:22,B,LOW,0.0141679,215.98","19/05/2026 20:48,B,JPM,0.0101286,299.1520"],
  "th-stock-8.jpg": ["15/04/2026 21:51,B,CVX,0.0167419,185.1640","14/04/2026 16:43,B,TMUS,0.0162892,190.31","03/04/2026 14:12,B,CRCL,0.0327992,92.99","02/04/2026 13:17,B,ISRG,0.0066409,456.26","02/04/2026 13:16,B,ENPH,0.0820249,36.94"],
  "th-stock-9.jpg": ["01/07/2026 15:07,S,VIG,0.0140287,236.09","26/06/2026 14:16,B,ASTS,0.0458687,64.75","25/06/2026 14:20,B,PRCT,0.1446601,20.60","25/06/2026 14:20,B,CVX,0.0175479,169.82","24/06/2026 18:56,B,ELV,0.0074888,396.59"],
  "th-stock-10.jpg": ["14/07/2026 21:07,B,GRBK,0.0415577,71.9480","14/07/2026 21:07,B,DHI,0.0199570,149.8220","14/07/2026 21:06,B,AMPH,0.1589411,18.8120","09/07/2026 22:34,B,SNPS,0.0068129,438.8680"],
  "th-stock-11.jpg": ["17/06/2026 21:20,B,CRM,0.0190059,160.4760","17/06/2026 21:20,B,ADBE,0.0149609,203.8640","17/06/2026 21:19,B,NOW,0.0298329,102.2360","12/06/2026 20:16,B,META,0.0052834,573.49","12/06/2026 20:15,B,AMZN,0.0124522,243.33"],
  // Continuation of th-stock-10 scrolled further down (its SNPS row is the cut-off one at
  // the top here, excluded). Exercises: a sell header printed as "<qty> หุ้น" (not a money
  // total), two buys at the SAME minute with different symbols (ORCL/ARM 18:02), and CA
  // "หัก/รับ CRWD" rows (a 1:4 split) interleaved between real transactions — both legs
  // land on the same minute here, so the "-"-before-"+" ordering rule is what separates them.
  "th-stock-12.jpg": ["07/07/2026 13:14,B,EOSE,0.5772200,5.18","03/07/2026 18:02,B,ORCL,0.0207157,145.30","03/07/2026 18:02,B,ARM,0.0092615,325.00","02/07/2026 15:05,-,CRWD,0.0217616","02/07/2026 15:05,+,CRWD,0.0870467,0","01/07/2026 20:21,S,HPQ,0.5745693,21.89"],
  // Three ETF/stock DCA pages — the exact files the user uploads to the app, so these
  // double as the app-vs-CI parity check. Between them: several buys sharing one minute
  // (VIG/UPS/SPYD all 21:48; NU/ELF both 14:52), the single-letter ticker "O" that OCR
  // renders as a zero glyph, and month-section headers splitting a page across months.
  // The clipped rows at the top of 13 and 15 have no header on screen and are excluded.
  "th-stock-13.jpg": ["16/03/2026 21:49,B,VYM,0.0205697,149.2480","16/03/2026 21:49,B,VOO,0.0049951,614.5940","16/03/2026 21:48,B,VIG,0.0140287,218.8360","16/03/2026 21:48,B,UPS,0.0314536,97.6040","16/03/2026 21:48,B,SPYD,0.0668001,45.9580"],
  "th-stock-14.jpg": ["02/04/2026 13:16,B,ALAB,0.0297993,101.68","01/04/2026 15:18,B,RXRX,0.9776357,3.13","30/03/2026 20:23,B,O,0.0494613,61.26","30/03/2026 20:22,B,HIMS,0.1565891,19.35","27/03/2026 20:16,B,CRWD,0.0081351,370.00"],
  "th-stock-15.jpg": ["01/05/2026 14:53,B,NFLX,0.0322819,94.48","01/05/2026 14:52,B,NU,0.2087611,14.61","01/05/2026 14:52,B,ELF,0.0484944,63.10","26/04/2026 21:13,B,ASTS,0.0400365,76.68","26/04/2026 21:13,B,MRK,0.0276501,111.03"],
  // Two more pages of the same account. 16 carries a DOTTED ticker (BRK.B, which the
  // portfolio stores as BRK-B) and 17 the single-letter ticker V — both shapes the
  // "first uppercase run" ticker match handles badly. 17's last row (IONQ 17 มี.ค.) is the
  // clipped one at the top of th-stock-13, so the two pages join up.
  "th-stock-16.jpg": ["26/04/2026 21:12,B,HCA,0.0070009,438.51","26/04/2026 21:12,B,BRK-B,0.0065374,469.60","23/04/2026 21:08,B,LMT,0.0057109,535.8160","22/04/2026 19:42,B,WM,0.0137715,223.65","15/04/2026 21:51,B,OXY,0.0552328,56.1260"],
  "th-stock-17.jpg": ["19/03/2026 22:00,B,ABBV,0.0145783,207.1560","18/03/2026 21:28,B,V,0.0099667,304.0120","18/03/2026 21:27,B,TMDX,0.0255622,118.5340","18/03/2026 21:27,B,NUE,0.0186491,162.4740","17/03/2026 21:05,B,IONQ,0.0920374,33.3560"],
  // Thai page for the US-stock tab, so Thai labels around English tickers, plus a sell with
  // a status line ("จับคู่แล้ว และกำลังคืนเงิน") between its header and price — the Thai
  // counterpart of activity-7's layout. HIMS carries trailing zeros (0.1080000).
  "th-stock-18.jpg": ["03/08/2026 22:00,S,ENPH,0.4383884,39.1060","03/08/2026 19:44,B,PLTR,0.0234671,126.56","03/08/2026 19:44,B,IIPR,0.0508012,58.66","31/07/2026 10:01,B,HIMS,0.1080000,27.50"],
  // Six Thai-labelled US-stock buys. RXRX holds MORE than one share (1.0034129) where every
  // other fixture is a fraction, and CELH is priced in USD on a page whose other five rows
  // are baht — so the batch FX reference has to ignore it rather than average it in.
  "th-stock-19.jpg": ["23/07/2026 08:30,B,RXRX,1.0034129,2.93","23/07/2026 08:29,B,LMT,0.0053551,549.00","23/07/2026 08:29,B,ISRG,0.0086930,338.20","23/07/2026 08:28,B,FSLR,0.0141652,207.55","23/07/2026 08:28,B,AXON,0.0058848,499.59","21/07/2026 11:57,B,CELH,0.1036287,28.66"],
  // The first page where the per-row TOTAL switches currency MID-PAGE: RXRX and KTOS are
  // in baht, the three below them in USD. th-stock-19 had one odd row out of six; here it
  // is half the page, so a batch FX reference taken over the whole page is nonsense and
  // the baht/USD split has to be read per row. ACHR also holds more than one share.
  "th-stock-20.jpg": ["25/11/2026 20:40,B,RXRX,1.1367187,2.56","25/11/2026 20:39,B,KTOS,0.1066324,27.29","25/11/2026 20:38,B,IONQ,0.1385342,21.15","25/11/2026 20:38,B,ACHR,1.0654545,2.75","24/11/2026 21:55,B,NFLX,0.0499508,59.0580"],
  // Same account, all-USD totals. Carries the two-letter ticker ZS and NOW, which is an
  // ordinary English word the ticker match can swallow into the Thai label around it.
  // 08:29 holds TWO different transactions (PLTR and FTNT), as 20:38 does on page 20.
  "th-stock-21.jpg": ["13/11/2026 17:40,B,AXON,0.0096044,307.15","11/11/2026 08:30,B,ZS,0.0148396,200.14","11/11/2026 08:29,B,PLTR,0.0171319,173.36","11/11/2026 08:29,B,FTNT,0.0233307,127.30","10/11/2026 11:16,B,NOW,0.0297364,100.55"],
};
// Set only where a fixture genuinely can't be read whole. OXY and V used to land here;
// both read fine once the invert direction stopped being assumed, so the map is empty.
const TH_EXP_INC = {};
const TH_MIN_EXACT = { "th-stock-3.jpg":4, "th-stock-4.jpg":2, "th-stock-5.jpg":1, "th-stock-6.jpg":2, "th-stock-7.jpg":5, "th-stock-8.jpg":3, "th-stock-9.jpg":2, "th-stock-10.jpg":2, "th-stock-11.jpg":4, "th-stock-12.jpg":2, "th-stock-13.jpg":2, "th-stock-14.jpg":2, "th-stock-15.jpg":2, "th-stock-16.jpg":2, "th-stock-17.jpg":2, "th-stock-18.jpg":2, "th-stock-19.jpg":2, "th-stock-20.jpg":2, "th-stock-21.jpg":2 };

// eng+tha main passes + an eng-only rescue pass, using the exact self-hosted data
// the browser ships (public/tesseract) — mirrors OcrImport.tsx
// OCR_LANG_PATH points the suite at another set of traineddata (e.g. tessdata_best) so a
// model swap can be measured against the same ground truth before the app ships it.
const LANG_PATH = process.env.OCR_LANG_PATH || path.join(ROOT, "public", "tesseract");
if (process.env.OCR_LANG_PATH) console.log(`(traineddata from ${LANG_PATH})`);
const worker = await createWorker("eng+tha", 1, {
  langPath: LANG_PATH,
  gzip: true, cacheMethod: "none",
});
const engWorker = await createWorker("eng", 1, {
  langPath: LANG_PATH,
  gzip: true, cacheMethod: "none",
});
const thaWorker = await createWorker("tha", 1, {
  langPath: LANG_PATH,
  gzip: true, cacheMethod: "none",
});
const digitWorker = await createWorker("eng", 1, { langPath: LANG_PATH, gzip: true, cacheMethod: "none" });
await digitWorker.setParameters(DIGIT_PARAMS);
// One text PER IMAGE — the app parses each screenshot on its own and merges after
// (parseImages), so the harness must hand them over the same way.
// Results are cached per worker+file+scale for the run: the many-file cases below are
// built from fixtures the single-file cases already read, so they cost no extra OCR and
// can be as many and as large as needed. Same worker, same pixels → same text, so the
// cache changes nothing about what is tested.
const ocrCache = new WeakMap();
// `repair` mirrors the app's main passes: damaged share counts are re-read digit-only
// through lib/digitfix before the text reaches the parser.
let repairsMade = 0;
async function ocrText(w, imgs, scale, repair = false) {
  const texts = [];
  if (!ocrCache.has(w)) ocrCache.set(w, new Map());
  const cache = ocrCache.get(w);
  for (const p of imgs) {
    const ck = `${p}|${scale}`;
    if (cache.has(ck)) { texts.push(cache.get(ck)); continue; }
    // DECODE and preprocessing are both the shared browser code now (lib/decode +
    // lib/preprocess), so app and CI hand tesseract identical pixels for the same file.
    // jimp is left only to encode the result as PNG, which is lossless.
    const { data: view, width, height } = decodeImage(new Uint8Array(fs.readFileSync(p)));
    grayscaleNormalize(view);
    const r = resizeBilinear(view, width, height, scale);
    const out = Jimp.fromBitmap({ data: Buffer.from(r.data.buffer, r.data.byteOffset, r.data.length), width: r.width, height: r.height });
    const png = await out.getBuffer(JimpMime.png);
    const { data } = await w.recognize(png, {}, repair ? { blocks: true } : {});
    let text = data.text;
    if (repair && wordsOf(data).some(x => isDamagedCount(x.text))) {
      const fixed = await repairCounts(text, wordsOf(data), r.width, r.height,
        async rect => (await digitWorker.recognize(png, { rectangle: rect })).data.text);
      text = fixed.text; repairsMade += fixed.repairs.length;
    }
    cache.set(ck, text);
    texts.push(text);
  }
  return texts;
}

// Overlapping scroll screenshots, built at run time from committed fixtures (no new
// binaries): the top 62% and bottom 62% of one page share a band in the middle and cut
// a row at each seam — what a user gets scrolling a long Activity list. These are the
// fixtures where gluing the images into one text produced an unflagged wrong row, lost
// a row, or reported overlap as "อ่านไม่ครบ"; each must now read exactly like the page.
fs.mkdirSync(path.join(ROOT, ".ci"), { recursive: true });
// one page as three overlapping scrolls: top / middle / bottom, two seams
async function seamChain(f) {
  const img = await Jimp.read(FIX(f)); const H = img.bitmap.height, W = img.bitmap.width;
  const out = [];
  for (const [tag, a, b] of [["s1", 0, 0.45], ["s2", 0.30, 0.75], ["s3", 0.60, 1]]) {
    const p = path.join(ROOT, ".ci", f.replace(".jpg", `-${tag}.png`));
    const y0 = Math.round(H * a), y1 = Math.round(H * b);
    fs.writeFileSync(p, await img.clone().crop({ x: 0, y: y0, w: W, h: y1 - y0 }).getBuffer(JimpMime.png));
    out.push(p);
  }
  return out;
}
async function seamPair(f) {
  const img = await Jimp.read(FIX(f)); const H = img.bitmap.height, W = img.bitmap.width;
  const out = [];
  for (const [tag, y0, y1] of [["top", 0, Math.round(H * 0.62)], ["bot", Math.round(H * 0.38), H]]) {
    const p = path.join(ROOT, ".ci", f.replace(".jpg", `-${tag}.png`));
    fs.writeFileSync(p, await img.clone().crop({ x: 0, y: y0, w: W, h: y1 - y0 }).getBuffer(JimpMime.png));
    out.push(p);
  }
  return out;
}

const TH_FILES = Object.keys(TH_STOCK_MORE).sort((a, b) => parseInt(a.match(/\d+/)) - parseInt(b.match(/\d+/)));
const union = (fs_) => [...new Set(fs_.flatMap(f => TH_STOCK_MORE[f]))];
const CASES = [
  { name: "3-image set", imgs: ["activity-1.jpg", "activity-2.jpg", "activity-3.jpg"].map(FIX), truth: TRUTH_ALL, minExact: 10 },
  { name: "single image", imgs: [FIX("activity-4-single.jpg")], truth: TRUTH_SINGLE, minExact: 2 },
  { name: "US DCA (activity-5)", imgs: [FIX("activity-5-dca.jpg")], truth: TRUTH_DCA, minExact: 4 },
  // Bottom IONQ row is cut off by the nav bar — only its header is on screen, with no
  // price/share line, so no record is ever opened: it drops silently rather than counting
  // as unread. What matters is that it never becomes a row.
  { name: "US DCA (activity-6)", imgs: [FIX("activity-6-dca.jpg")], truth: TRUTH_DCA2, minExact: 4 },
  { name: "US DCA dark (activity-7)", imgs: [FIX("activity-7.jpg")], truth: TRUTH_DCA3, minExact: 2 },
  { name: "gold DCA (MTS-GOLD)", imgs: [FIX("gold-mts.jpg")], truth: TRUTH_GOLD, minExact: 5 },
  { name: "gold DCA Thai (MTS-GOLD)", imgs: [FIX("gold-mts-thai.jpg")], truth: TRUTH_GOLD_THAI, minExact: 4 },
  { name: "gold DCA Thai light theme", imgs: [FIX("gold-mts-thai-light.jpg")], truth: TRUTH_GOLD_THAI_LIGHT, minExact: 6 },
  // The 27/10 row's ต.ค. month OCRs as "A.A." in BOTH passes (ambiguous on its own),
  // but it's bracketed by readable ต.ค. anchors above and below in the chronological
  // list, so month-anchor inference recovers it (flagged). All 10 rows now parse.
  { name: "gold DCA Thai (refund-line, 2 images)", imgs: [FIX("gold-mts-thai-2a.jpg"), FIX("gold-mts-thai-2b.jpg")], truth: TRUTH_GOLD_THAI_2, minExact: 10 },
  { name: "gold DCA Thai (cross-pass month recovery)", imgs: [FIX("gold-mts-thai-3.jpg")], truth: TRUTH_GOLD_THAI_3, minExact: 6 },
  { name: "gold DCA Thai (USD-total sells)", imgs: [FIX("gold-mts-thai-4.jpg")], truth: TRUTH_GOLD_THAI_4, minExact: 6 },
  { name: "Thai stock sells", imgs: [FIX("th-stock-sells.jpg")], truth: TRUTH_TH_SELLS, minExact: 6 },
  { name: "Thai stock buys + CA split", imgs: [FIX("th-stock-ca.jpg")], truth: TRUTH_TH_CA, minExact: 3 },
  ...Object.entries(TH_STOCK_MORE).map(([f, truth]) => ({ name: f, imgs: [FIX(f)], truth, minExact: TH_MIN_EXACT[f], expIncomplete: TH_EXP_INC[f] ?? 0 })),
  // ── multi-image: overlap and seams ──
  ...await Promise.all(["th-stock-11.jpg", "th-stock-16.jpg", "th-stock-19.jpg"].map(async f =>
    ({ name: `${f} as 2 overlapping scrolls`, imgs: await seamPair(f), truth: TH_STOCK_MORE[f] }))),
  // the same screenshot picked twice: every row read twice must still be ONE row, and
  // none of them may be reported as unread
  { name: "th-stock-19.jpg picked twice", imgs: [FIX("th-stock-19.jpg"), FIX("th-stock-19.jpg")], truth: TH_STOCK_MORE["th-stock-19.jpg"] },
  // ── many files at once ──
  // Every Thai stock page in one pick (95 rows): the batch must read exactly like the
  // pages do one by one.
  { name: "all 19 Thai stock pages picked at once", imgs: TH_FILES.map(FIX), truth: union(TH_FILES) },
  // The picker's order is not the list's order — Android returns files in whatever
  // order it likes. Reversed and shuffled must give the same rows.
  { name: "6 pages picked in reverse order", imgs: TH_FILES.slice(0, 6).reverse().map(FIX), truth: union(TH_FILES.slice(0, 6)) },
  { name: "6 pages picked shuffled", imgs: ["th-stock-14.jpg", "th-stock-5.jpg", "th-stock-18.jpg", "th-stock-9.jpg", "th-stock-3.jpg", "th-stock-12.jpg"].map(FIX),
    truth: union(["th-stock-14.jpg", "th-stock-5.jpg", "th-stock-18.jpg", "th-stock-9.jpg", "th-stock-3.jpg", "th-stock-12.jpg"]) },
  // One long page scrolled as THREE overlapping screenshots (two seams)
  ...await Promise.all(["th-stock-12.jpg", "th-stock-19.jpg"].map(async f =>
    ({ name: `${f} as 3 overlapping scrolls`, imgs: await seamChain(f), truth: TH_STOCK_MORE[f] }))),
  // Everything a real pick can contain at once: two overlapping scrolls of one page,
  // unrelated pages, and the same file picked twice
  { name: "mixed: overlapping scrolls + other pages + a duplicate",
    imgs: [...await seamPair("th-stock-16.jpg"), FIX("th-stock-7.jpg"), FIX("th-stock-10.jpg"), FIX("th-stock-7.jpg")],
    truth: union(["th-stock-16.jpg", "th-stock-7.jpg", "th-stock-10.jpg"]) },
  // Different layouts in one batch: US stock (Thai UI) pages and MTS-GOLD pages together
  { name: "stock pages + gold pages together", imgs: [FIX("th-stock-4.jpg"), FIX("gold-mts-thai.jpg"), FIX("th-stock-8.jpg"), FIX("gold-mts-thai-4.jpg")],
    truth: [...union(["th-stock-4.jpg", "th-stock-8.jpg"]), ...TRUTH_GOLD_THAI, ...TRUTH_GOLD_THAI_4] },
  // a seam-cut screenshot WITHOUT its neighbour: the cut row really is missing, and the
  // warning must survive even when another, unrelated screenshot is in the same batch
  { name: "seam-cut page + unrelated page", imgs: [(await seamPair("th-stock-19.jpg"))[0], FIX("th-stock-3.jpg")],
    truth: [...TH_STOCK_MORE["th-stock-19.jpg"].filter(t => t.slice(0, 16) >= "23/07/2026 08:29"), ...TH_STOCK_MORE["th-stock-3.jpg"]],
    expIncomplete: 1 },
];
// Pass/fail is decided ONLY by the safety guarantees below — never by the exact-match
// count. Real-screenshot OCR can't hit 100% exact (even the English fixtures don't), so
// treating a low exact threshold as "passed" would be misleading. The exact recall is
// reported as a number for transparency, and an aggregate regression floor guards it.
let exactTotal = 0, truthTotal = 0, cleanTotal = 0, flagOkTotal = 0, flagWrongTotal = 0, missTotal = 0, incTotal = 0;
console.log("\n— OCR exact-match recall (reported, not a pass/fail) —");
for (const c of CASES) {
  // The app passes the portfolio's symbols in; screenshots ARE of the user's own
  // portfolio, so the truth symbols are exactly what the app would supply.
  const known = [...new Set(c.truth.map(t => t.split(",")[2]))];
  const textA = await ocrText(worker, c.imgs, 2, true), textB = await ocrText(worker, c.imgs, 3, true);
  // MIRROR OcrImport's lazy orchestration exactly: parse the two main passes first, and
  // run the eng/tha specialist passes only when there's something for them to fix.
  // Each image is parsed on its own and merged by parseImages, as the app does.
  const per = c.imgs.map((_, i) => ({ t2: textA[i], t3: textB[i] }));
  let m = parseImages(per, undefined, known);
  if (m.incomplete > 0 || m.rows.some(r => r.flags.some(f => f.includes("เดาเป็นเดือน") || f.includes("เห็นในรอบ OCR เดียว") || f.includes("ตามหุ้นในพอร์ต")))) {
    // MIRROR the app: eng at both scales, 2x taking precedence and 3x filling gaps only.
    const eng2 = await ocrText(engWorker, c.imgs, 2);
    const eng3 = await ocrText(engWorker, c.imgs, 3);
    const tha = await ocrText(thaWorker, c.imgs, 2);
    per.forEach((p, i) => { p.extra = [eng2[i] + "\n" + eng3[i], tha[i]]; });
    const hints = extractTickerHintsByImage(c.imgs.map((_, i) => ({ e2: eng2[i], e3: eng3[i] })), known);
    const monthHints = extractMonthHints(tha.join("\n"));
    m = parseImages(per, hints, known, monthHints);
  }
  const exact = c.truth.filter(t => m.rows.some(r => r.csv === t)).length;
  const silent = m.rows.filter(r => !c.truth.includes(r.csv) && r.flags.length === 0);
  // Honest per-case breakdown: clean pass / flagged (right vs off) / missing
  const clean = m.rows.filter(r => c.truth.includes(r.csv) && r.flags.length === 0).length;
  const flagOk = m.rows.filter(r => c.truth.includes(r.csv) && r.flags.length > 0).length;
  const flagWrong = m.rows.filter(r => !c.truth.includes(r.csv) && r.flags.length > 0).length;
  const miss = c.truth.length - exact;
  exactTotal += exact; truthTotal += c.truth.length;
  cleanTotal += clean; flagOkTotal += flagOk; flagWrongTotal += flagWrong; missTotal += miss; incTotal += m.incomplete;
  const fl = flagOk + flagWrong;
  console.log(`   ${c.name}: ผ่านสะอาด ${clean}/${c.truth.length} · ติดธง ${fl}${fl ? ` (ค่าถูก ${flagOk}${flagWrong ? `, ค่าคลาดเคลื่อน ${flagWrong}` : ""})` : ""} · หายไป ${miss} · อ่านไม่ครบ ${m.incomplete}`);
  // Per-row detail for anything not clean, so the CI comment shows exactly which row of
  // which fixture is flagged/missing, what OCR read, and (when wrong) what it SHOULD be
  // — no need to re-run to inspect. Value-wrong rows print the expected value inline.
  // Pair a wrong row with the truth row it corresponds to. SYMBOL first: several
  // transactions can share a minute (ASTS and MRK both at 21:13), and matching on
  // date+time first paired MRK's misread price against ASTS's row, reporting a correct
  // row as the expected value for a different one.
  const nearestTruth = (csv) =>
    c.truth.find(t => t.split(",")[2] === csv.split(",")[2]) ||    // same symbol
    c.truth.find(t => t.slice(0, 16) === csv.slice(0, 16));        // else same date+time
  for (const r of m.rows) {
    if (!r.flags.length) continue;
    if (c.truth.includes(r.csv)) {
      console.log(`      ⚠ [${c.name}] อ่านได้: ${r.csv} (ตรง expect) — ${r.flags.join(" ; ")}`);
    } else {
      const exp = nearestTruth(r.csv);
      console.log(`      ⚠ [${c.name}] อ่านได้: ${r.csv} (ไม่ตรง${exp ? ` — ที่ถูก: ${exp}` : ""}) — ${r.flags.join(" ; ")}`);
    }
  }
  for (const t of c.truth) {
    if (m.rows.some(r => r.csv === t)) continue;
    const near = m.rows.find(r => r.csv.split(",")[2] === t.split(",")[2])
              || m.rows.find(r => r.csv.slice(0, 16) === t.slice(0, 16) && !c.truth.includes(r.csv));
    // A row that came out wrong is already printed above as ⚠ with its expected value;
    // repeating it here as "missing" describes the same defect twice.
    if (near && !c.truth.includes(near.csv) && near.flags.length) continue;
    console.log(`      ✗ [${c.name}] ที่ถูก: ${t}${near ? `  (OCR อ่านได้: ${near.csv})` : "  (ไม่มีแถวออกมาเลย)"}`);
  }
  if (m.incomplete > 0) console.log(`      ⊘ [${c.name}] อ่านไม่ครบ ${m.incomplete} รายการ (ตรวจไม่ออกว่าแถวไหน — เทียบกับรูป)`);
  // ── hard guarantees (these decide pass/fail) ──
  check(`${c.name}: no row is silently wrong (matches expect or is flagged)`, silent.length === 0, silent.map(r => r.csv).join(" | "));
  check(`${c.name}: no spurious rows invented (<= ${c.truth.length})`, m.rows.length <= c.truth.length, `got ${m.rows.length}`);
  check(`${c.name}: every emitted symbol is a valid ticker`, m.rows.every(r => /^([A-Z]{1,6}(-[A-Z]{1,2})?|XAUUSD)$/.test(r.symbol)), m.rows.map(r => r.symbol).join(","));
  // The "อ่านไม่ครบ" count the user sees must match the rows genuinely missing from the
  // merged output — never inflated by per-pass failures that the other pass recovered.
  check(`${c.name}: incomplete count matches missing rows (expect ${c.expIncomplete ?? 0})`, m.incomplete === (c.expIncomplete ?? 0), `got ${m.incomplete}`);
}
await worker.terminate();
await engWorker.terminate();
await thaWorker.terminate();
await digitWorker.terminate();
console.log(`\ndigit-only re-reads applied: ${repairsMade}`);

// Aggregate regression floor (so a code change that tanks recall is caught), reported honestly
const pct = Math.round(exactTotal / truthTotal * 100);
console.log(`\nOCR exact recall overall: ${exactTotal}/${truthTotal} rows (${pct}%) — ผ่านสะอาด ${cleanTotal} · ติดธงให้ตรวจ ${flagOkTotal + flagWrongTotal} (ค่าถูก ${flagOkTotal}, ค่าคลาดเคลื่อน ${flagWrongTotal}) · หายไป ${missTotal} · อ่านไม่ครบ ${incTotal}`);
// 404/404 as this lands, with every fixture read whole. The floor leaves four rows of
// slack for tesseract-version drift — any bigger drop is a regression to investigate.
check(`recall did not regress (>= 400/${truthTotal})`, exactTotal >= 400, `got ${exactTotal}`);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
