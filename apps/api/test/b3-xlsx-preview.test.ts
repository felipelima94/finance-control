import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDb, openReadOnlyDb, type Db } from "../src/db/client";
import { assets, institutions, trades } from "../src/db/schema";
import { previewB3Xlsx } from "../src/integrations/b3/xlsx-preview";

const labels = ["Entrada/Saída", "Data", "Movimentação", "Produto", "Instituição", "Quantidade", "Preço unitário", "Valor da Operação"];
const liquidation = ["Credito", "18/11/2026", "Transferência - Liquidação", "ABCD3 - EXEMPLO ON", "CORRETORA TESTE", 10, "R$ 20,50", 205];

describe("prévia do extrato XLSX da B3", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "b3-xlsx-"));
    file = join(dir, "portfolio.sqlite");
    const { db, close } = createDb(file);
    db.insert(institutions).values({ id: 1, name: "Corretora Teste" }).run();
    db.insert(assets).values({ id: 1, ticker: "ABCD3", assetClass: "stock_br" }).run();
    db.insert(trades).values({
      id: 1, assetId: 1, institutionId: 1, tradeDate: "2026-11-16", type: "buy",
      quantity: "10.0", unitPrice: "20.500", source: "myprofit", externalId: "source1",
    }).run();
    close();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function preview(rows: ExcelJS.CellValue[][]) {
    const book = new ExcelJS.Workbook();
    book.addWorksheet("Resumo").addRow(["Extrato do investidor"]);
    const data = book.addWorksheet("Movimentação");
    data.addRow(["Cabeçalho opcional"]);
    data.addRow(labels);
    data.addRows(rows);
    const xlsx = join(dir, "movimentacao.xlsx");
    await book.xlsx.writeFile(xlsx);
    const { db, close } = openReadOnlyDb(file);
    try {
      return await previewB3Xlsx(db, xlsx);
    } finally {
      close();
    }
  }

  const counts = (db: Db) => [db.select().from(trades).all(), db.select().from(assets).all(), db.select().from(institutions).all()];
  function snapshot() {
    const { db, close } = openReadOnlyDb(file);
    try { return counts(db); } finally { close(); }
  }

  it("classifica cada linha sem mudar operações, ativos ou instituições", async () => {
    const before = snapshot();
    const result = await preview([
      liquidation,
      ["Debito", new Date("2026-11-19T00:00:00Z"), "Venda", "WXYZ11 - TESTE", "Outra", "1.200,50", null, "2.401,00"],
      ["Credito", "20/11/2026", "Dividendo", "ABCD3 - EXEMPLO ON", "CORRETORA TESTE", 10, 1, 10],
      ["Credito", "31/11/2026", "Compra", "ABCD3", "CORRETORA TESTE", 1, 2, 2],
      ["Credito", "22/11/2026", "Compra", "WXYZ11", "Outra", 1, "1.234", null],
      ["Credito", "23/11/2026", "Compra", "CDB - BANCO", "Outra", 1, 10, 10],
      ["Saída", "24/11/2026", "Compra", "ABCD3", "CORRETORA TESTE", 10, 20, 200],
    ]);
    expect(result.previewOnly).toBe(true);
    expect(result.summary).toEqual({ rowsRead: 7, wouldImport: 1, possibleMyProfitDuplicates: 1, needsReview: 5 });
    expect(result.rows[0]).toMatchObject({ sheet: "Movimentação", row: 3, myProfitId: 1 });
    expect(result.rows[1]).toMatchObject({ ticker: "WXYZ11", quantity: "1200.5", unitPrice: "2", date: "2026-11-19" });
    expect(result.rows[3]).toMatchObject({ reason: "Data da movimentação inválida." });
    expect(snapshot()).toEqual(before);
  });

  it("não deixa uma linha da myProfit marcar duas movimentações como duplicadas", async () => {
    const result = await preview([liquidation, [...liquidation.slice(0, 4), "Outra", ...liquidation.slice(5)]]);
    expect(result.rows).toHaveLength(2);
    for (const row of result.rows) expect(row).toMatchObject({ status: "needs_review", possibleMyProfitIds: [1] });
  });

  it("sinaliza divergência de corretora ou preço e não compara fora da janela", async () => {
    const changedPrice = [...liquidation.slice(0, 6), 21, 210];
    const changedDate = [liquidation[0], "24/11/2026", ...liquidation.slice(2)];
    const result = await preview([changedPrice, changedDate]);
    expect(result.rows[0]).toMatchObject({ status: "needs_review", possibleMyProfitIds: [1] });
    expect(result.rows[1]).toMatchObject({ status: "would_import" });
  });

  it("distingue planilha vazia de um layout que não reconhece", async () => {
    const empty = await preview([]);
    expect(empty.summary.rowsRead).toBe(0);
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Posição").addRow(["Produto", "Saldo"]);
    const xlsx = join(dir, "posicao.xlsx");
    await workbook.xlsx.writeFile(xlsx);
    const { db, close } = openReadOnlyDb(file);
    try {
      await expect(previewB3Xlsx(db, xlsx)).rejects.toThrow("Cabeçalho não reconhecido");
    } finally {
      close();
    }
  });
});
