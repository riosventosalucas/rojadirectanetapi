import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import { generateVAPIDKeys } from "web-push";
import { seed } from "./seed.js";

const schema = {
  users:
    "email VARCHAR(254) PRIMARY KEY, pid VARCHAR(64) UNIQUE NOT NULL, hash VARCHAR(200), admin INTEGER NOT NULL",
  account_flags:
    "pid VARCHAR(64) PRIMARY KEY, disabled INTEGER NOT NULL, must_change INTEGER NOT NULL",
  pending: "pid VARCHAR(64) PRIMARY KEY, team VARCHAR(64)",
  sessions:
    "id VARCHAR(64) PRIMARY KEY, email VARCHAR(254) NOT NULL, expires BIGINT NOT NULL",
  data: "id INTEGER PRIMARY KEY, body JSON NOT NULL, rev INTEGER NOT NULL",
  push_keys:
    "id INTEGER PRIMARY KEY, publicKey VARCHAR(128), privateKey VARCHAR(128)",
  subscriptions:
    "endpoint TEXT NOT NULL, auth VARCHAR(64) NOT NULL, p256dh VARCHAR(128) NOT NULL",
};
export const tables = Object.keys(schema);

function queries(execute, isMysql) {
  return {
    isMysql,
    all: (sql, ...params) => execute(sql, params, true),
    async get(sql, ...params) {
      return (await execute(sql, params, true))[0];
    },
    run: (sql, ...params) => execute(sql, params, false),
    insertIgnore: isMysql ? "INSERT IGNORE" : "INSERT OR IGNORE",
    async state(lock = false) {
      const row = await this.get(
        "SELECT body,rev FROM data WHERE id=1" +
          (lock && isMysql ? " FOR UPDATE" : ""),
      );
      const data = JSON.parse(row.body);
      // Una afiliación de perfil anterior no prueba quién jugó para cada lado.
      for (const p of data.players) delete p.team;
      for (const m of data.matches) m.lineup ??= {};
      return { data, rev: row.rev };
    },
    async save(data) {
      await this.run(
        "UPDATE data SET body=?, rev=rev+1 WHERE id=1",
        JSON.stringify(data),
      );
    },
  };
}
function mysqlQueries(client) {
  return queries(
    async (sql, params) => (await client.execute(sql, params))[0],
    true,
  );
}

export async function connect(
  driver = process.env.DB_DRIVER || "sqlite",
  filename = process.env.DB || "grupo.sqlite",
) {
  if (driver === "mysql") {
    for (const name of [
      "MYSQL_HOST",
      "MYSQL_DATABASE",
      "MYSQL_USER",
      "MYSQL_PASSWORD",
    ]) {
      if (!process.env[name]) throw Error("Falta configurar " + name);
    }
    const caFile = process.env.MYSQL_SSL_CA_FILE;
    const keyFile = process.env.MYSQL_SERVER_PUBLIC_KEY_FILE;
    const pool = mysql.createPool({
      ...(caFile
        ? {
            ssl: {
              ca: readFileSync(caFile),
              rejectUnauthorized: true,
              verifyIdentity: true,
            },
          }
        : keyFile
          ? { serverPublicKey: readFileSync(keyFile, "utf8") }
          : {}),
      allowPublicKeyRetrieval: false,
      host: process.env.MYSQL_HOST,
      port: Number(process.env.MYSQL_PORT || 3306),
      user: process.env.MYSQL_USER,
      password: process.env.MYSQL_PASSWORD,
      database: process.env.MYSQL_DATABASE,
      charset: "utf8mb4",
      jsonStrings: true,
      connectionLimit: 8,
    });
    return {
      ...mysqlQueries(pool),
      close: () => pool.end(),
      async transaction(fn) {
        const c = await pool.getConnection();
        try {
          await c.beginTransaction();
          const result = await fn(mysqlQueries(c));
          await c.commit();
          return result;
        } catch (e) {
          await c.rollback();
          throw e;
        } finally {
          c.release();
        }
      },
    };
  }
  if (driver !== "sqlite") throw Error("DB_DRIVER debe ser mysql o sqlite");
  const { DatabaseSync } = await import("node:sqlite");
  const conn = new DatabaseSync(filename);
  const tx = queries(
    (sql, params, read) => conn.prepare(sql)[read ? "all" : "run"](...params),
    false,
  );
  // Do not interleave operations on the single local SQLite connection.
  let queue = Promise.resolve();
  function enqueue(fn) {
    const result = queue.then(fn);
    queue = result.catch(() => {});
    return result;
  }
  return {
    ...queries(
      (sql, params, read) =>
        enqueue(() => tx[read ? "all" : "run"](sql, ...params)),
      false,
    ),
    close: () => enqueue(() => conn.close()),
    transaction: (fn) =>
      enqueue(async () => {
        conn.exec("BEGIN IMMEDIATE");
        try {
          const result = await fn(tx);
          conn.exec("COMMIT");
          return result;
        } catch (e) {
          conn.exec("ROLLBACK");
          throw e;
        }
      }),
  };
}
export async function createSchema(db) {
  for (const [name, fields] of Object.entries(schema)) {
    let columns = fields;
    if (name === "subscriptions")
      columns += db.isMysql
        ? ", endpoint_hash BINARY(32) GENERATED ALWAYS AS (UNHEX(SHA2(endpoint,256))) STORED UNIQUE"
        : ", PRIMARY KEY(endpoint)";
    const options = db.isMysql
      ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"
      : "";
    await db.run(
      "CREATE TABLE IF NOT EXISTS " + name + " (" + columns + ")" + options,
    );
  }
}
export async function initialize(db) {
  await createSchema(db);
  await db.transaction(async (tx) => {
    if (!(await tx.get("SELECT id FROM data WHERE id=1"))) {
      const initial =
        process.env.SEED_DEMO === "false"
          ? { teams: [], players: [], matches: [], cups: [], demo: false }
          : seed();
      await tx.run(
        "INSERT INTO data (id,body,rev) VALUES(1,?,1)",
        JSON.stringify(initial),
      );
      for (const p of initial.players)
        await tx.run(
          "INSERT INTO users VALUES(?,?,NULL,0)",
          p.id + "@example.com",
          p.id,
        );
    }
    if (!(await tx.get("SELECT id FROM push_keys WHERE id=1"))) {
      const keys = generateVAPIDKeys();
      await tx.run(
        "INSERT INTO push_keys VALUES (1,?,?)",
        keys.publicKey,
        keys.privateKey,
      );
    }
  });
}
