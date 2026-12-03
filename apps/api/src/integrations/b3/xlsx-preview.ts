import ExcelJS from "exceljs";
import Decimal from "decimal.js";
import { and, eq, gte, lte } from "drizzle-orm";
import type { Db } from "../../db/client";
import { assets, institutions, trades } from "../../db/schema";

const normalize = (value: string) => value
  .normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim();

const columns = {
  direction: ["entrada/saida", "entrada / saida"],
  date: ["data", "data da movimentacao"],
  movement: ["movimentacao", "movimento"],
  product: ["produto"],
  institution: ["instituicao"],
  quantity: ["quantidade"],
  unitPrice: ["preco unitario", "preco un.", "preco un"],
  total: ["valor da operacao", "valor operacao"],
} as const;
type Field = keyof typeof columns;
const required = ["direction", "date", "movement", "product", "institution", "quantity"] as const;

function asText(value: ExcelJS.CellValue): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && "richText" in value) {
    return value.richText.map((item) => item.text).join("").trim();
  }
  return "";
}

function header(row: ExcelJS.Row): Partial<Record<Field, number>> | undefined {
  const found: Partial<Record<Field, number>> = {};
  const duplicated = new Set<Field>();
  row.eachCell((cell, column) => {
    const key = normalize(asText(cell.value)).replace(/\s*\/\s*/g, "/");
    for (const [field, labels] of Object.entries(columns) as [Field, readonly string[]][]) {
      if (!labels.includes(key)) continue;
      if (found[field]) duplicated.add(field);
      found[field] = column;
    }
  });
  if (!required.every((field) => found[field]) || !(found.unitPrice || found.total)) return;
  if (duplicated.size) throw new Error("O cabeçalho do extrato tem colunas duplicadas.");
  return found;
}

function isoDate(value: ExcelJS.CellValue, date1904: boolean): string | undefined {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    // ExcelJS applies the workbook epoch when returning Date objects.
    return asIso(value);
  }
  if (typeof value === "number" && Number.isInteger(value) && value > 0 && value < 2_958_466) {
    if (!date1904 && value === 60) return; // fictitious 29/02/1900 in Excel
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, value < 60 ? 31 : 30);
    return asIso(new Date(epoch + value * 86_400_000));
  }
  const text = asText(value);
  const br = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
  const iso = br ? `${br[3]}-${br[2]}-${br[1]}` : text;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return;
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isFinite(parsed.getTime()) && asIso(parsed) === iso) return iso;
}

const asIso = (date: Date) => {
  const iso = date.toISOString();
  return /^\d{4}-/.test(iso) ? iso.slice(0, 10) : undefined;
};

function decimal(value: ExcelJS.CellValue): Decimal | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? new Decimal(value) : undefined;
  const text = asText(value).replace(/^R\$\s*/, "");
  if (/^[+-]?(?:\d{1,3}(?:\.\d{3})+|\d+),\d+$/.test(text)) {
    return new Decimal(text.replace(/\./g, "").replace(",", "."));
  }
  if (/^[+-]?\d+$/.test(text)) return new Decimal(text);
  // The B3 export uses Brazilian text formatting; a lone dot with three trailing
  // digits could be a thousands separator, so do not guess what it means.
  if (/^[+-]?\d+\.\d+$/.test(text) && !/^[+-]?\d{1,3}\.\d{3}$/.test(text)) return new Decimal(text);
}

type RowRef = { sheet: string; row: number; product: string; movement: string };
type Operation = RowRef & {
  ticker: string; institution: string; date: string; type: "buy" | "sell"; quantity: string; unitPrice: string;
};
type Review = RowRef & { status: "needs_review"; reason: string; possibleMyProfitIds?: number[] };
type ResultRow = Review | (Operation & (
  { status: "would_import" } | { status: "possible_myprofit_duplicate"; myProfitId: number }
));
type ParsedRow = Review | Operation;

function parseMovement(row: ExcelJS.Row, sheet: string, map: Partial<Record<Field, number>>, date1904: boolean): ParsedRow | undefined {
  const cell = (field: Field) => map[field] == null ? null : row.getCell(map[field]!).value;
  if (required.every((key) => cell(key) == null || cell(key) === "")) return;
  const ref = { sheet, row: row.number, product: asText(cell("product")), movement: asText(cell("movement")) };
  const review = (reason: string): Review => ({ ...ref, status: "needs_review", reason });

  const movement = normalize(ref.movement).replace(/\s*[-–—]\s*/g, "-");
  const direction = normalize(asText(cell("direction")));
  const inflow = direction === "credito" || direction === "entrada";
  const outflow = direction === "debito" || direction === "saida";
  if (!inflow && !outflow) return review("Entrada/Saída ausente ou não reconhecida.");
  let type: Operation["type"];
  if (movement === "transferencia-liquidacao") type = inflow ? "buy" : "sell";
  else if (movement === "compra" && inflow) type = "buy";
  else if (movement === "venda" && outflow) type = "sell";
  else return review("Movimentação fora da prévia de compra e venda ou com sentido incompatível.");

  const date = isoDate(cell("date"), date1904);
  if (!date) return review("Data da movimentação inválida.");

  // Never infer a ticker or a product identifier from a fixed-income description.
  // Listed products in the report use a ticker alone or "TICKER - descrição".
  const ticker = /^([A-Z]{4}\d{1,2}F?)(?:\s+[-–—]\s+.+)?$/i.exec(ref.product)?.[1]?.toUpperCase();
  if (!ticker) return review("Produto sem ticker de renda variável reconhecido.");
  const institution = asText(cell("institution"));
  if (!institution) return review("Instituição não informada.");
  const quantity = decimal(cell("quantity"))?.abs();
  if (!quantity || quantity.isZero()) return review("Quantidade ausente, zero ou inválida.");
  const rawPrice = cell("unitPrice");
  let price = decimal(rawPrice);
  if (!price && rawPrice != null && !["", "-", "—"].includes(asText(rawPrice))) {
    return review("Preço unitário inválido ou ambíguo.");
  }
  if (!price || price.isZero()) {
    const total = decimal(cell("total"))?.abs();
    if (total) price = total.div(quantity);
  }
  if (!price || !price.gt(0)) return review("Preço unitário positivo não encontrado.");

  return { ...ref, type, ticker, institution, date, quantity: quantity.toString(), unitPrice: price.toString() };
}

function parseWorkbook(workbook: ExcelJS.Workbook): ParsedRow[] {
  const rows: ParsedRow[] = [];
  let recognized = false;
  for (const sheet of workbook.worksheets) {
    let labels: Partial<Record<Field, number>> | undefined;
    sheet.eachRow((row) => {
      const nextHeader = header(row);
      if (nextHeader) {
        labels = nextHeader;
        recognized = true;
      } else if (labels) {
        const parsed = parseMovement(row, sheet.name, labels, !!workbook.properties.date1904);
        if (parsed) rows.push(parsed);
      }
    });
  }
  if (!recognized) {
    throw new Error("Cabeçalho não reconhecido. Use o Excel (.xlsx) de Extratos > Movimentação da Área do Investidor da B3.");
  }
  return rows;
}

const MATCH_WINDOW_DAYS = 7;
function subtractDays(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - MATCH_WINDOW_DAYS);
  return date.toISOString().slice(0, 10);
}

function sameDecimal(text: string | null, expected: string) {
  if (text == null) return false;
  try { return new Decimal(text).eq(expected); } catch { return false; }
}

const institutionKey = (name: string) => normalize(name).replace(/[^a-z0-9]/g, "");

/** Classifies workbook rows with SELECT queries only; never calls the B3 API or a writer. */
export async function previewB3Xlsx(db: Db, file: string) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.readFile(file);
  } catch {
    throw new Error("Não foi possível ler o arquivo. Confirme se ele é um .xlsx válido e acessível.");
  }
  const parsed = parseWorkbook(workbook);
  const usage = new Map<number, number>();
  const matches = parsed.map((line) => {
    if ("status" in line) return [];
    const candidates = db.select({
      id: trades.id, quantity: trades.quantity, unitPrice: trades.unitPrice, institution: institutions.name,
    }).from(trades)
      .innerJoin(assets, eq(assets.id, trades.assetId))
      .leftJoin(institutions, eq(institutions.id, trades.institutionId))
      .where(and(
        eq(assets.ticker, line.ticker), eq(trades.type, line.type),
        eq(trades.source, "myprofit"), eq(trades.currency, "BRL"),
        gte(trades.tradeDate, subtractDays(line.date)), lte(trades.tradeDate, line.date),
      ))
      .all()
      .filter((trade) => sameDecimal(trade.quantity, line.quantity));
    for (const candidate of candidates) usage.set(candidate.id, (usage.get(candidate.id) ?? 0) + 1);
    return candidates;
  });
  const rows: ResultRow[] = parsed.map((line, index) => {
    if ("status" in line) return line;
    const candidates = matches[index] ?? [];
    if (!candidates.length) return { ...line, status: "would_import" };
    const candidate = candidates[0];
    if (candidate && candidates.length === 1 && usage.get(candidate.id) === 1 &&
      candidate.institution && institutionKey(line.institution) &&
      institutionKey(candidate.institution) === institutionKey(line.institution) &&
      sameDecimal(candidate.unitPrice, line.unitPrice)) {
      return { ...line, status: "possible_myprofit_duplicate", myProfitId: candidate.id };
    }
    return {
      ...line, status: "needs_review",
      reason: "Possível sobreposição com a myProfit: há mais de uma combinação ou o preço/a instituição não confere.",
      possibleMyProfitIds: candidates.map(({ id }) => id).sort((a, b) => a - b),
    };
  });

  const summary = { rowsRead: rows.length, wouldImport: 0, possibleMyProfitDuplicates: 0, needsReview: 0 };
  for (const row of rows) {
    if (row.status === "would_import") summary.wouldImport++;
    else if (row.status === "possible_myprofit_duplicate") summary.possibleMyProfitDuplicates++;
    else summary.needsReview++;
  }
  return { previewOnly: true as const, summary, rows };
}
