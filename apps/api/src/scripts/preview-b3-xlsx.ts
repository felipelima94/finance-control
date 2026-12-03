import { extname, resolve } from "node:path";
import { config } from "../config";
import { openReadOnlyDb } from "../db/client";
import { previewB3Xlsx } from "../integrations/b3/xlsx-preview";

const [input, ...extra] = process.argv.slice(2);
if (!input || extra.length || extname(input).toLowerCase() !== ".xlsx") {
  console.error("Uso: pnpm preview:b3-xlsx caminho/para/movimentacao.xlsx");
  process.exitCode = 1;
} else {
  try {
    const cwd = process.env.INIT_CWD ?? process.cwd();
    const file = resolve(cwd, input);
    const database = process.env.DATABASE_FILE ? resolve(cwd, process.env.DATABASE_FILE) : config.databaseFile;
    const { db, close } = openReadOnlyDb(database);
    try {
      console.log(JSON.stringify(await previewB3Xlsx(db, file), null, 2));
    } finally {
      close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Não foi possível gerar a prévia.");
    process.exitCode = 1;
  }
}
