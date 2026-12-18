import test from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";

test("Permisos, suspensión y recuperación de cuentas sin exponer correos", async (t) => {
  const dir = fs.mkdtempSync(os.tmpdir() + "/roja-users-");
  const env = {
    ...process.env,
    DATA_DIR: dir,
    DB: "test.sqlite",
    DB_DRIVER: "sqlite",
    SEED_DEMO: "true",
    PORT: "0",
    NODE_ENV: "test",
  };
  if (process.env.TEST_MYSQL_PORT) {
    Object.assign(env, {
      DB_DRIVER: "mysql",
      MYSQL_DATABASE: "roja_test",
      MYSQL_HOST: "127.0.0.1",
      MYSQL_PORT: process.env.TEST_MYSQL_PORT,
      MYSQL_USER: "roja",
      MYSQL_PASSWORD: process.env.TEST_MYSQL_PASSWORD,
      MYSQL_SERVER_PUBLIC_KEY_FILE: process.env.TEST_MYSQL_KEY,
    });
  }
  const child = fork("./server.js", [], { env });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await once(child, "exit");
    }
    fs.rmSync(dir, { recursive: true });
  });
  const [port] = await Promise.race([
    once(child, "message"),
    once(child, "exit").then(() => {
      throw Error("API detenida");
    }),
  ]);
  const client = () => {
    let token = "";
    return async (
      path,
      body,
      expected = 200,
      method = body ? "POST" : "GET",
    ) => {
      const r = await fetch("http://127.0.0.1:" + port + "/api/" + path, {
        method,
        headers: {
          Origin: "https://rojadirectanet.github.io",
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: body ? JSON.stringify(body) : undefined,
      });
      const result = await r.json();
      assert.equal(r.status, expected, path + " " + (result.error || ""));
      if (result.token) token = result.token;
      if (path === "state")
        assert.doesNotMatch(
          JSON.stringify(result),
          /@|"email"|"hash"|"password"/,
        );
      return result;
    };
  };
  const admin = client(),
    player = client(),
    visitor = client();
  const email = "test@example.invalid",
    password = "Temp12345";
  await admin("auth", {
    mode: "setup",
    email: "admin@example.invalid",
    password,
    code: fs.readFileSync(dir + "/setup.secret", "utf8"),
  });
  await admin("profile", { firstName: "Luz", lastName: "Ríos" });
  await player("auth", { mode: "register", email, password });
  await player("profile", { firstName: "Juan", lastName: "Paz" });
  let state = await player("state");
  const pid = state.me.pid;
  const actor = (await admin("state")).me.pid;
  const edit = {
    firstName: "Ana María",
    lastName: "De la Paz",
    team: "t1",
    role: "admin",
    disabled: false,
  };
  const put = async (c, id, body, status = 200) =>
    c(
      "users/" + id,
      { rev: (await admin("state")).rev, ...body },
      status,
      "PUT",
    );
  await put(player, pid, edit, 403);
  await put(admin, actor, { ...edit, role: "player" }, 403);
  await put(admin, actor, { ...edit, disabled: true }, 403);
  await player("profile", { ...edit, pid: actor, rev: state.rev }, 200, "PUT");
  state = await player("state");
  assert.equal(state.me.admin, false);
  assert.equal(state.players.find((p) => p.id === pid).team, undefined);
  assert.equal(state.players.find((p) => p.id === actor).name, "Luz Ríos");
  await put(admin, pid, edit);
  assert.equal((await player("state")).me, null);
  const login = (pass) =>
    player("auth", { mode: "login", email, password: pass });
  await login(password);
  assert.equal((await player("state")).me.admin, true);
  await put(admin, pid, { ...edit, role: "player", disabled: true });
  assert.equal((await player("state")).me, null);
  await player("auth", { mode: "login", email, password }, 401);
  await visitor("attendance", { id: "m0", email, going: true }, 403);
  await put(admin, pid, { ...edit, role: "player" });
  await login(password);
  const temporary = "NewPass123",
    finalPass = "FinalPass123";
  await put(admin, pid, { password: temporary });
  assert.equal((await player("state")).me, null);
  await player("auth", { mode: "login", email, password }, 401);
  await login(temporary);
  assert((await player("state")).me.mustChange);
  await player(
    "password",
    { currentPassword: "incorrecta", password: finalPass },
    403,
    "PUT",
  );
  await player(
    "password",
    { currentPassword: temporary, password: finalPass },
    200,
    "PUT",
  );
  assert.equal((await player("state")).me.mustChange, false);
  await player("logout", {});
  await login(finalPass);
  assert.equal((await player("state")).me.admin, false);
  await visitor("attendance", { id: "m0", email, going: true });
});
