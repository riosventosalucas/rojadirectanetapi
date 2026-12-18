import { DatabaseSync } from "node:sqlite";
import { connect, createSchema, tables } from "./database.js";

const file = process.argv[2];
if (!file) throw Error("Indicá la ruta del archivo SQLite");
const source = new DatabaseSync(file, { readOnly: true });
const target = await connect("mysql");
try {
  await createSchema(target);
  source.exec("BEGIN");
  const state = source.prepare("SELECT body FROM data WHERE id=1").get();
  if (!state || !Array.isArray(JSON.parse(state.body).matches))
    throw Error("Archivo de grupo inválido");
  await target.transaction(async (tx) => {
    for (const table of tables) {
      if (await tx.get("SELECT 1 FROM " + table + " LIMIT 1"))
        throw Error("Destino con datos. Usá una base vacía.");
      const exists = source
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
        .get(table);
      if (!exists) {
        if (table === "pending" || table === "account_flags") continue;
        throw Error("Falta la tabla " + table);
      }
      const rows = source.prepare("SELECT * FROM " + table).all();
      for (const row of rows) {
        const keys = Object.keys(row);
        if (!keys.every((key) => /^[a-zA-Z_]+$/.test(key)))
          throw Error("Columna inesperada");
        await tx.run(
          "INSERT INTO " +
            table +
            " (" +
            keys.join(",") +
            ") VALUES (" +
            keys.map(() => "?").join(",") +
            ")",
          ...Object.values(row),
        );
      }
      const { total } = await tx.get("SELECT COUNT(*) AS total FROM " + table);
      if (total !== rows.length) throw Error("Error al copiar " + table);
      console.log(table, total);
    }
  });
  console.log("Migración completada");
} finally {
  source.close();
  await target.close();
}
