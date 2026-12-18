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
  req.user = await readSession(db, req.sid);
  next();
});
const notify = await setupPush(app, db);
const readSession = (tx, sid) =>
  sid
    ? tx.get(
        "SELECT u.*, p.pid AS needsProfile, f.must_change FROM sessions s JOIN users u ON s.email=u.email LEFT JOIN pending p ON u.pid=p.pid LEFT JOIN account_flags f ON u.pid=f.pid WHERE s.id=? AND s.expires>? AND COALESCE(f.disabled,0)=0",
        sid,
        Date.now(),
      )
    : null;
async function requireAdmin(tx, req) {
  const actor = await readSession(tx, req.sid);
  check(
    actor?.admin && !actor.needsProfile && !actor.must_change,
    "Ingresá como administrador",
    403,
  );
  return actor;
}
const user = (tx, email) =>
  tx.get(
    "SELECT u.*,f.disabled,f.must_change FROM users u LEFT JOIN account_flags f ON u.pid=f.pid WHERE u.email=?",
    email,
  );
function validatePassword(password) {
  check(
    typeof password === "string" &&
      password.length >= 8 &&
      password.length <= 128,
    "Usá entre 8 y 128 caracteres",
  );
}
function matchesPassword(password, stored) {
  const [salt, hash] = (stored || "x:").split(":");
  const result = scryptSync(password, salt, 64);
  return !!hash && timingSafeEqual(result, Buffer.from(hash, "hex"));
}
function hashPassword(password) {
  const salt = token();
  return salt + ":" + scryptSync(password, salt, 64).toString("hex");
}
function fullName({ firstName, lastName }) {
  check(
    [firstName, lastName].every((n) => validName(n) && /\p{L}/u.test(n)),
    "Ingresá nombre y apellido sin direcciones de correo.",
  );
  const name = firstName.trim() + " " + lastName.trim();
  check(validName(name), "El nombre completo admite hasta 70 caracteres.");
  return name;
}
function checkRevision(req, rev) {
  check(
    req.body.rev === rev,
    "El grupo cambió. Volvé a abrir el formulario.",
    409,
  );
}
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
    accountManagement: true,
    matchLineups: true,
    me: u
      ? {
          needsProfile: !!u.needsProfile,
          mustChange: !!u.must_change,
          pid: u.pid,
          admin: !!u.admin && !u.must_change,
        }
      : null,
    users:
      u?.admin && !u.needsProfile && !u.must_change
        ? await db.all(
            "SELECT u.pid,u.admin,u.hash IS NOT NULL AS active,COALESCE(f.disabled,0) AS disabled FROM users u LEFT JOIN account_flags f ON u.pid=f.pid",
          )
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
    const { mode, password, code, role } = req.body,
      email = mail(req.body.email);
    const sessionToken = await db.transaction(async (tx) => {
      await tx.state(true);
      const u = await user(tx, email);
      validatePassword(password);
      if (mode === "login") {
        check(
          matchesPassword(password, u?.hash) && !u.disabled,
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
        if (mode === "create") await requireAdmin(tx, req);
        check(!u, "Ese email ya está registrado");

        const pid = token();
        const isAdmin =
          mode === "setup" || (mode === "create" && role === "admin");
        await tx.run(
          "INSERT INTO users VALUES(?,?,?,?)",
          email,
          pid,
          hashPassword(password),
          Number(isAdmin),
        );
        await tx.run("INSERT INTO pending VALUES(?,?)", pid, "");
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
    const actor = await readSession(tx, req.sid);
    check(
      actor && !actor.must_change,
      "Ingresá y actualizá tu contraseña",
      403,
    );
    const id = actor.pid,
      profile = await tx.get("SELECT team FROM pending WHERE pid=?", id);
    check(profile, "El perfil ya está completo", 409);
    const name = fullName(req.body);
    data.players.push({
      id,
      name,
      firstName: req.body.firstName.trim(),
      lastName: req.body.lastName.trim(),
    });
    await tx.run("DELETE FROM pending WHERE pid=?", id);
    await tx.save(data);
  });
  res.json({});
});
app.put("/api/profile", async (req, res) => {
  await db.transaction(async (tx) => {
    const { data, rev } = await tx.state(true);
    const actor = await readSession(tx, req.sid);
    check(
      actor && !actor.needsProfile && !actor.must_change,
      "Ingresá para editar tu perfil",
      401,
    );
    checkRevision(req, rev);
    const p = data.players.find((p) => p.id === actor.pid);
    check(p, "Perfil inexistente", 404);
    p.name = fullName(req.body);
    p.firstName = req.body.firstName.trim();
    p.lastName = req.body.lastName.trim();
    await tx.save(data);
  });
  res.json({});
});

const passwordLimit = rateLimit({ windowMs: 60000, limit: 12 });
app.put("/api/password", passwordLimit, async (req, res) => {
  await db.transaction(async (tx) => {
    await tx.state(true);
    const actor = await readSession(tx, req.sid);
    check(actor, "Volvé a ingresar", 401);
    const { currentPassword, password } = req.body;
    validatePassword(password);
    check(
      typeof currentPassword === "string" &&
        currentPassword.length <= 128 &&
        matchesPassword(currentPassword, actor.hash),
      "La contraseña actual es incorrecta",
      403,
    );
    check(password !== currentPassword, "Elegí una contraseña distinta");
    await tx.run(
      "UPDATE users SET hash=? WHERE pid=?",
      hashPassword(password),
      actor.pid,
    );
    await tx.run(
      "UPDATE account_flags SET must_change=0 WHERE pid=?",
      actor.pid,
    );
    await tx.run(
      "DELETE FROM sessions WHERE email=? AND id<>?",
      actor.email,
      req.sid,
    );
  });
  res.json({});
});

app.put("/api/users/:pid", passwordLimit, async (req, res) => {
  await db.transaction(async (tx) => {
    const { data, rev } = await tx.state(true);
    const actor = await requireAdmin(tx, req);
    checkRevision(req, rev);
    const id = req.params.pid;
    const target = await tx.get(
      "SELECT u.*,f.disabled,f.must_change FROM users u LEFT JOIN account_flags f ON u.pid=f.pid WHERE u.pid=? AND u.hash IS NOT NULL",
      id,
    );
    check(target, "Cuenta inexistente", 404);
    const { role, disabled, password } = req.body;
    let mustChange = Number(target.must_change || 0);
    if (password !== undefined) {
      check(id !== actor.pid, "Cambiá tu contraseña desde Mi cuenta");
      validatePassword(password);
      check(
        !matchesPassword(password, target.hash),
        "Elegí una contraseña temporal distinta",
      );
      await tx.run(
        "UPDATE users SET hash=? WHERE pid=?",
        hashPassword(password),
        id,
      );
      mustChange = 1;
    } else {
      check(
        ["player", "admin"].includes(role) && typeof disabled === "boolean",
      );
      const isAdmin = role === "admin";
      check(
        actor.pid !== id || (isAdmin && !disabled),
        "No podés quitarte el rol de administrador ni deshabilitar tu cuenta",
        403,
      );
      const p = data.players.find((p) => p.id === id);
      if (p) {
        p.name = fullName(req.body);
        p.firstName = req.body.firstName.trim();
        p.lastName = req.body.lastName.trim();
      }
      await tx.run("UPDATE users SET admin=? WHERE pid=?", Number(isAdmin), id);
      if (disabled || isAdmin !== !!target.admin)
        await tx.run("DELETE FROM sessions WHERE email=?", target.email);
    }
    if (password !== undefined)
      await tx.run("DELETE FROM sessions WHERE email=?", target.email);
    await tx.run("DELETE FROM account_flags WHERE pid=?", id);
    await tx.run(
      "INSERT INTO account_flags (pid,disabled,must_change) VALUES (?,?,?)",
      id,
      password !== undefined ? Number(target.disabled || 0) : Number(disabled),
      mustChange,
    );
    await tx.save(data);
  });
  res.json({});
});

app.post("/api/attendance", async (req, res) => {
  await db.transaction(async (tx) => {
    const { data } = await tx.state(true);
    const { id, email, going } = req.body,
      m = data.matches.find((m) => m.id === id),
      u = req.user
        ? await readSession(tx, req.sid)
        : await user(tx, mail(email));
    check(m && !m.score, "Partido cerrado o inexistente");
    check(u, "Email sin registrar. Creá tu cuenta primero.");
    check(
      !u.disabled && !u.must_change,
      "Cuenta inactiva o con cambio de contraseña pendiente",
      403,
    );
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
    if (!going && m.lineup?.[u.pid]) {
      delete m.lineup[u.pid];
      m.lineupVersion = (m.lineupVersion || 0) + 1;
    }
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
    delete p.team;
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
    const openSides = m.home === "sideA" && m.away === "sideB";
    if (openSides) {
      m.homeName = m.homeName || "Equipo 1";
      m.awayName = m.awayName || "Equipo 2";
      check(
        [m.homeName, m.awayName].every(
          (name) => validName(name) && name.length <= 32,
        ),
        "Revisá los nombres de los equipos",
      );
      m.homeName = m.homeName.trim();
      m.awayName = m.awayName.trim();
      check(
        m.homeName.toLowerCase() !== m.awayName.toLowerCase(),
        "Usá nombres distintos para los equipos",
      );
    }
    m.lineup ??= {};
    check(
      typeof m.lineup === "object" &&
        !Array.isArray(m.lineup) &&
        Object.entries(m.lineup).every(
          ([pid, side]) =>
            m.attendees.includes(pid) && ["home", "away"].includes(side),
        ),
      "Solo podés asignar jugadores confirmados a uno de los dos equipos.",
    );
    check(
      openSides || (T.has(m.home) && T.has(m.away) && m.home !== m.away),
      "Elegí dos equipos diferentes",
    );
    check(
      !m.cup ||
        (C.has(m.cup) &&
          ((openSides && !m.score) ||
            [m.home, m.away].every((t) =>
              cups.find((c) => c.id === m.cup).teams.includes(t),
            ))),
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
// Las inscripciones en otras canchas no deben invalidar un reparto en curso.
app.put("/api/matches/:id/lineup", async (req, res) => {
  await db.transaction(async (tx) => {
    const { data } = await tx.state(true);
    await requireAdmin(tx, req);
    const m = data.matches.find((x) => x.id === req.params.id);
    check(m, "Partido inexistente", 404);
    const { home, away, homeName, awayName, lineup, version } = req.body;
    check(
      (m.lineupVersion || 0) === version,
      "Los equipos cambiaron. Volvé a abrir el partido.",
      409,
    );
    check(lineup && typeof lineup === "object" && !Array.isArray(lineup));
    Object.assign(m, {
      home,
      away,
      homeName,
      awayName,
      lineup,
      lineupVersion: version + 1,
    });
    validate(data, data);
    await tx.save(data);
  });
  res.json({});
});
app.put("/api/state", async (req, res) => {
  const added = await db.transaction(async (tx) => {
    const { data, rev } = await tx.state(true);
    await requireAdmin(tx, req);
    checkRevision(req, rev);
    const { teams, players, cups, matches } = req.body;
    const next = { teams, players, cups, matches, demo: data.demo };
    for (const m of matches) {
      const prev = data.matches.find((x) => x.id === m.id);
      const changed =
        prev &&
        ["home", "away", "homeName", "awayName", "cup", "score", "lineup"].some(
          (k) => JSON.stringify(prev[k]) !== JSON.stringify(m[k]),
        );
      m.lineupVersion = (prev?.lineupVersion || 0) + (changed ? 1 : 0);
    }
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
  await db.transaction(async (tx) => {
    const { data, rev } = await tx.state(true);
    await requireAdmin(tx, req);
    check(data.demo && req.body.rev === rev);
    await tx.run("DELETE FROM users WHERE hash IS NULL");
    await tx.save({
      teams: [],
      matches: [],
      cups: [],
      players: data.players.filter((p) => !p.photo),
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
