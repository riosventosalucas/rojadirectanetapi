import { setupPush } from "./push.js";
import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { connect, initialize } from "./database.js";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";

process.chdir(process.env.DATA_DIR || import.meta.dirname);
const app = express();
const db = await connect();
await initialize(db);
const token = () => randomBytes(24).toString("hex");
const setup = async (tx) =>
  !(await tx.get("SELECT pid FROM users WHERE admin=1 LIMIT 1"));
if ((await setup(db)) && !fs.existsSync("setup.secret"))
  fs.writeFileSync("setup.secret", token(), { mode: 0o600, flag: "wx" });
if (process.env.TRUST_PROXY)
  app.set("trust proxy", Number(process.env.TRUST_PROXY));
// La PWA de Pages usa una sesión por pestaña para evitar depender de cookies de terceros.
const pagesOrigins = new Set([
  "https://riosventosalucas.github.io",
  "https://rojadirectanet.github.io",
]);
app.use("/api", (req, res, next) => {
  res.vary("Origin");
  const pagesOrigin = req.get("Origin");
  req.fromPages = pagesOrigins.has(pagesOrigin);
  if (req.fromPages) {
    res.set({
      "Access-Control-Allow-Origin": pagesOrigin,
      "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "600",
      "Cache-Control": "no-store",
    });
    if (req.method === "OPTIONS") return res.sendStatus(204);
  }
  next();
});
app.get("/api/health", async (req, res) => {
  await db.get("SELECT 1");
  res.json({ ok: true });
});
function check(ok, msg = "Datos inválidos", status = 400) {
  if (!ok) throw Object.assign(new Error(msg), { status });
}
app.use(
  helmet(),
  express.json({ limit: "1mb" }),
  rateLimit({ windowMs: 60000, limit: 240 }),
);
app.use(async (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (req.method !== "GET" && !req.is("application/json"))
    return res.sendStatus(415);
  req.sid = req.fromPages
    ? req.get("Authorization")?.match(/^Bearer ([a-f0-9]{48})$/)?.[1] || ""
    : req.headers.cookie?.match(/(?:^|; *)rd=([a-f0-9]+)/)?.[1] || "";
  req.user = req.sid
    ? await db.get(
        "SELECT u.*, p.pid AS needsProfile FROM sessions s JOIN users u ON s.email=u.email LEFT JOIN pending p ON u.pid=p.pid WHERE s.id=? AND s.expires>?",
        req.sid,
        Date.now(),
      )
    : null;
  next();
});
const notify = await setupPush(app, db);
const admin = (req) =>
  check(
    req.user?.admin && !req.user.needsProfile,
    "Ingresá como administrador",
    403,
  );
const user = (tx, email) => tx.get("SELECT * FROM users WHERE email=?", email);
const mail = (v) => {
  const e = String(v || "")
    .trim()
    .toLowerCase();
  check(
    e.length <= 254 && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e),
    "Email inválido",
  );
  return e;
};
const validName = (n) =>
  typeof n === "string" && n.trim() && !n.includes("@") && n.length <= 70;
async function session(tx, res, email, fromPages) {
  const sid = token(),
    age = 7 * 86400000;
  await tx.run("DELETE FROM sessions WHERE expires<=?", Date.now());
  await tx.run(
    "INSERT INTO sessions VALUES(?,?,?)",
    sid,
    email,
    Date.now() + age,
  );
  if (fromPages) return sid;
  res.cookie("rd", sid, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: age,
  });
}
app.get("/api/state", async (req, res) => {
  const { data, rev } = await db.state();
  const u = req.user;
  res.json({
    ...data,
    rev,
    setup: await setup(db),
    me: u
      ? { needsProfile: !!u.needsProfile, pid: u.pid, admin: !!u.admin }
      : null,
    users:
      u?.admin && !u.needsProfile
        ? await db.all("SELECT pid,admin,hash IS NOT NULL AS active FROM users")
        : [],
  });
});
app.post("/api/logout", async (req, res) => {
  await db.run("DELETE FROM sessions WHERE id=?", req.sid);
  if (!req.fromPages) res.clearCookie("rd");
  res.json({});
});
app.post(
  "/api/auth",
  rateLimit({ windowMs: 60000, limit: 15 }),
  async (req, res) => {
    const { mode, password, code, team = "", role } = req.body,
      email = mail(req.body.email);
    const sessionToken = await db.transaction(async (tx) => {
      const { data } = await tx.state(true);
      const u = await user(tx, email);
      check(
        typeof password === "string" &&
          password.length >= 8 &&
          password.length <= 128,
        "Usá entre 8 y 128 caracteres",
      );
      if (mode === "login") {
        const [salt, hash] = (u?.hash || "x:").split(":");
        const result = scryptSync(password, salt, 64);
        check(
          hash && timingSafeEqual(result, Buffer.from(hash, "hex")),
          "Email o contraseña incorrectos",
          401,
        );
      } else {
        check(["setup", "create", "register"].includes(mode));
        if (mode === "setup")
          check(
            (await setup(tx)) &&
              code === fs.readFileSync("setup.secret", "utf8").trim(),
            "Código de configuración inválido",
          );
        if (mode === "create") admin(req);
        check(!u, "Ese email ya está registrado");

        check(
          !team || (mode === "create" && data.teams.some((t) => t.id === team)),
        );
        const salt = token(),
          pid = token();
        const isAdmin =
          mode === "setup" || (mode === "create" && role === "admin");
        await tx.run(
          "INSERT INTO users VALUES(?,?,?,?)",
          email,
          pid,
          salt + ":" + scryptSync(password, salt, 64).toString("hex"),
          Number(isAdmin),
        );
        await tx.run("INSERT INTO pending VALUES(?,?)", pid, team);
      }
      if (mode !== "create") return session(tx, res, email, req.fromPages);
    });
    if (mode === "setup") fs.rmSync("setup.secret", { force: true });
    res.json(sessionToken ? { token: sessionToken } : {});
  },
);
app.post("/api/profile", async (req, res) => {
  check(req.user, "Ingresá para completar tu perfil", 401);
  await db.transaction(async (tx) => {
    const { data } = await tx.state(true);
    const id = req.user.pid,
      profile = await tx.get("SELECT team FROM pending WHERE pid=?", id);
    check(profile, "El perfil ya está completo", 409);
    const { firstName, lastName } = req.body;
    check(
      [firstName, lastName].every((n) => validName(n) && /\p{L}/u.test(n)),
      "Ingresá nombre y apellido sin direcciones de correo.",
    );
    const name = firstName.trim() + " " + lastName.trim();
    check(validName(name), "El nombre completo admite hasta 70 caracteres.");
    const team = data.teams.some((t) => t.id === profile.team)
      ? profile.team
      : "";
    data.players.push({ id, name, team });
    await tx.run("DELETE FROM pending WHERE pid=?", id);
    await tx.save(data);
  });
  res.json({});
});
app.post("/api/attendance", async (req, res) => {
  await db.transaction(async (tx) => {
    const { data } = await tx.state(true);
    const { id, email, going } = req.body,
      m = data.matches.find((m) => m.id === id),
      u = req.user || (await user(tx, mail(email)));
    check(m && !m.score, "Partido cerrado o inexistente");
    check(u, "Email sin registrar. Creá tu cuenta primero.");
    check(
      !(await tx.get("SELECT pid FROM pending WHERE pid=?", u.pid)),
      "Ingresá y completá tu nombre y apellido antes de confirmar.",
    );
    check(typeof going === "boolean");
    const set = new Set(m.attendees);
    if (going) set.add(u.pid);
    else set.delete(u.pid);
    check(set.size <= m.limit, "Ya se completó el cupo");
    m.attendees = [...set];
    await tx.save(data);
  });
  res.json({});
});
function validate(d, data) {
  const ids = (arr) => new Set(arr.map((o) => o.id));
  const { teams, players, cups, matches } = d,
    T = ids(teams),
    C = ids(cups),
    P = ids(players);
  for (const arr of [teams, players, cups, matches]) {
    check(ids(arr).size === arr.length);
    for (const o of arr)
      check(
        typeof o.id === "string" &&
          /^[a-zA-Z0-9-]{1,64}$/.test(o.id) &&
          (arr === matches || validName(o.name)),
      );
  }
  check(
    players.length === data.players.length &&
      data.players.every((p) => P.has(p.id)),
  );
  for (const p of players) {
    check(
      /^\S+\s+.+/u.test(p.name.trim()) ||
        data.players.some((old) => old.id === p.id && old.name === p.name),
      "Ingresá nombre y apellido",
    );
    check(!p.team || T.has(p.team), "Hay jugadores en ese equipo");
  }
  for (const t of teams)
    check(/^#[0-9a-f]{6}$/i.test(t.color) && [0, 1, 2, 3].includes(t.style));
  for (const c of cups)
    check(
      ["Liga", "Torneo"].includes(c.type) &&
        c.teams.length >= 2 &&
        c.teams.every((t) => T.has(t)),
      "Elegí al menos dos equipos válidos",
    );
  const num = (n) => Number.isSafeInteger(n) && n >= 0 && n <= 1e9;
  for (const m of matches) {
    check(
      T.has(m.home) && T.has(m.away) && m.home !== m.away,
      "Elegí dos equipos diferentes",
    );
    check(
      !m.cup ||
        (C.has(m.cup) &&
          [m.home, m.away].every((t) =>
            cups.find((c) => c.id === m.cup).teams.includes(t),
          )),
      "Revisá los equipos de la competencia",
    );
    check(!m.round || validName(m.round));
    check(
      validName(m.place) &&
        /^\d{4}-\d\d-\d\d$/.test(m.date) &&
        /^([01]\d|2[0-3]):[0-5]\d$/.test(m.time) &&
        Number.isFinite(Date.parse(m.date)) &&
        num(m.cost) &&
        num(m.limit) &&
        m.limit >= 2,
    );
    check(
      new Set(m.attendees).size === m.attendees.length &&
        m.attendees.every((p) => P.has(p)) &&
        m.attendees.length <= m.limit,
      "Revisá el cupo y los participantes",
    );
    if (m.score) {
      check(m.score.length === 2 && m.score.every(num));
      let g = 0,
        a = 0;
      for (const [id, s] of Object.entries(m.stats)) {
        check(m.attendees.includes(id) && s.length === 2 && s.every(num));
        g += s[0];
        a += s[1];
      }
      check(
        Math.max(g, a) <= m.score[0] + m.score[1],
        "Los goles o asistencias superan el marcador",
      );
    } else check(!Object.keys(m.stats).length);
  }
}
app.put("/api/state", async (req, res) => {
  admin(req);
  const added = await db.transaction(async (tx) => {
    const { data, rev } = await tx.state(true);
    check(
      req.body.rev === rev,
      "El grupo cambió. Volvé a abrir el formulario.",
      409,
    );
    const { teams, players, cups, matches } = req.body;
    const next = { teams, players, cups, matches, demo: data.demo };
    validate(next, data);
    const existing = new Set(data.matches.map((m) => m.id));
    await tx.save(next);
    return matches.filter((m) => !m.score && !existing.has(m.id));
  });
  for (const match of added)
    notify(match).catch(() => console.warn("Error en el envío de avisos"));
  res.json({});
});
app.post("/api/reset", async (req, res) => {
  admin(req);
  await db.transaction(async (tx) => {
    const { data, rev } = await tx.state(true);
    check(data.demo && req.body.rev === rev);
    await tx.run("DELETE FROM users WHERE hash IS NULL");
    await tx.save({
      teams: [],
      matches: [],
      cups: [],
      players: data.players
        .filter((p) => !p.photo)
        .map((p) => ({ ...p, team: "" })),
      demo: false,
    });
  });
  res.json({});
});
app.use((err, req, res, next) =>
  res
    .status(err.status || 500)
    .json({ error: err.status ? err.message : "Error del servidor" }),
);
const server = app.listen(
  process.env.PORT || 3100,
  process.env.HOST || "127.0.0.1",
  () => {
    console.log("API lista", server.address().port);
    process.send?.(server.address().port);
  },
);

function shutdown() {
  server.close(async () => {
    await db.close();
    process.exit(0);
  });
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
