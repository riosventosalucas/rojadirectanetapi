import { setupPush } from "./push.js";
import express from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { DatabaseSync } from "node:sqlite";
import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { seed } from "./seed.js";
process.chdir(process.env.DATA_DIR || import.meta.dirname);
const app = express(),
  db = new DatabaseSync(process.env.DB || "grupo.sqlite");
const token = () => randomBytes(24).toString("hex");
db.exec(`CREATE TABLE IF NOT EXISTS users(email TEXT PRIMARY KEY, pid TEXT UNIQUE, hash TEXT, admin INTEGER);
CREATE TABLE IF NOT EXISTS pending(pid TEXT PRIMARY KEY,team TEXT);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,email TEXT,expires INTEGER);
CREATE TABLE IF NOT EXISTS data(id INTEGER PRIMARY KEY,body TEXT,rev INTEGER)`);
const sql = (s) => db.prepare(s);
let row = sql("SELECT * FROM data").get(),
  data = row ? JSON.parse(row.body) : seed(),
  rev = row?.rev || 0;
function save() {
  sql("INSERT OR REPLACE INTO data VALUES(1,?,?)").run(
    JSON.stringify(data),
    ++rev,
  );
}
if (!row) {
  for (const p of data.players)
    sql("INSERT INTO users VALUES(?,?,NULL,0)").run(
      p.id + "@example.com",
      p.id,
    );
  save();
}
const setup = () => !sql("SELECT email FROM users WHERE admin=1").get();
if (setup() && !fs.existsSync("setup.secret"))
  fs.writeFileSync("setup.secret", token(), { mode: 0o600 });
function check(ok, msg = "Datos inválidos", status = 400) {
  if (!ok) throw Object.assign(new Error(msg), { status });
}
app.use(
  helmet(),
  express.json({ limit: "1mb" }),
  rateLimit({ windowMs: 60000, limit: 240 }),
);
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (req.method !== "GET" && !req.is("application/json"))
    return res.sendStatus(415);
  req.sid = req.headers.cookie?.match(/(?:^|; *)rd=([a-f0-9]+)/)?.[1] || "";
  req.user = sql(
    "SELECT users.* FROM sessions JOIN users USING(email) WHERE id=? AND expires>?",
  ).get(req.sid, Date.now());
  next();
});
const notify = setupPush(app, db);
const pending = (pid) => sql("SELECT team FROM pending WHERE pid=?").get(pid);
const admin = (req) =>
  check(
    req.user?.admin && !pending(req.user.pid),
    "Ingresá como administrador",
    403,
  );
const user = (email) => sql("SELECT * FROM users WHERE email=?").get(email);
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
function session(res, email) {
  const sid = token(),
    age = 7 * 86400000;
  sql("DELETE FROM sessions WHERE expires<=?").run(Date.now());
  sql("INSERT INTO sessions VALUES(?,?,?)").run(sid, email, Date.now() + age);
  res.cookie("rd", sid, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: age,
  });
}
app.get("/api/state", (req, res) => {
  const u = req.user;
  res.json({
    ...data,
    rev,
    setup: setup(),
    me: u
      ? { needsProfile: !!pending(u.pid), pid: u.pid, admin: !!u.admin }
      : null,
    users:
      u?.admin && !pending(u.pid)
        ? sql("SELECT pid,admin,hash IS NOT NULL AS active FROM users").all()
        : [],
  });
});
app.post("/api/logout", (req, res) => {
  sql("DELETE FROM sessions WHERE id=?").run(req.sid);
  res.clearCookie("rd").json({});
});
app.post("/api/auth", rateLimit({ windowMs: 60000, limit: 15 }), (req, res) => {
  const { mode, password, code, team = "", role } = req.body,
    email = mail(req.body.email),
    u = user(email);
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
        setup() && code === fs.readFileSync("setup.secret", "utf8").trim(),
        "Código de configuración inválido",
      );
    if (mode === "create") admin(req);
    check(!u, "Ese email ya está registrado");

    check(
      !team || (mode === "create" && data.teams.some((t) => t.id === team)),
    );
    const salt = token(),
      pid = token();
    const isAdmin = mode === "setup" || (mode === "create" && role === "admin");
    sql("INSERT INTO users VALUES(?,?,?,?)").run(
      email,
      pid,
      salt + ":" + scryptSync(password, salt, 64).toString("hex"),
      Number(isAdmin),
    );
    sql("INSERT INTO pending VALUES(?,?)").run(pid, team);
    if (mode === "setup") fs.unlinkSync("setup.secret");
  }
  if (mode !== "create") session(res, email);
  res.json({});
});
app.post("/api/profile", (req, res) => {
  check(req.user, "Ingresá para completar tu perfil", 401);
  const id = req.user.pid,
    profile = pending(id);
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
  db.exec("BEGIN");
  try {
    data.players.push({ id, name, team });
    sql("DELETE FROM pending WHERE pid=?").run(id);
    save();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    data.players.pop();
    throw e;
  }
  res.json({});
});
app.post("/api/attendance", (req, res) => {
  const { id, email, going } = req.body,
    m = data.matches.find((m) => m.id === id),
    u = req.user || user(mail(email));
  check(m && !m.score, "Partido cerrado o inexistente");
  check(u, "Email sin registrar. Creá tu cuenta primero.");
  check(
    !pending(u.pid),
    "Ingresá y completá tu nombre y apellido antes de confirmar.",
  );
  check(typeof going === "boolean");
  const set = new Set(m.attendees);
  if (going) set.add(u.pid);
  else set.delete(u.pid);
  check(set.size <= m.limit, "Ya se completó el cupo");
  m.attendees = [...set];
  save();
  res.json({});
});
function validate(d) {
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
app.put("/api/state", (req, res) => {
  admin(req);
  check(
    req.body.rev === rev,
    "El grupo cambió. Volvé a abrir el formulario.",
    409,
  );
  const { teams, players, cups, matches } = req.body;
  const next = { teams, players, cups, matches, demo: data.demo };
  validate(next);
  const existing = new Set(data.matches.map((m) => m.id));
  const added = matches.filter((m) => !m.score && !existing.has(m.id));
  data = next;
  save();
  for (const match of added)
    notify(match).catch(() => console.warn("Error en el envío de avisos"));
  res.json({});
});
app.post("/api/reset", (req, res) => {
  admin(req);
  check(data.demo && req.body.rev === rev);
  sql("DELETE FROM users WHERE hash IS NULL").run();
  data = {
    teams: [],
    matches: [],
    cups: [],
    players: data.players
      .filter((p) => !p.photo)
      .map((p) => ({ ...p, team: "" })),
    demo: false,
  };
  save();
  res.json({});
});
app.use((err, req, res, next) =>
  res
    .status(err.status || 500)
    .json({ error: err.status ? err.message : "Error del servidor" }),
);
const server = app.listen(process.env.PORT || 3100, "127.0.0.1", () => {
  console.log("API lista", server.address().port);
  process.send?.(server.address().port);
});
