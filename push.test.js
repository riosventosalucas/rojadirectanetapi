import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { connect, initialize } from "./database.js";
import { randomBytes } from "node:crypto";
import { generateVAPIDKeys, generateRequestDetails } from "web-push";
import { setupPush } from "./push.js";
test("Suscripciones, cifrado, bajas y limpieza de avisos vencidos", async (t) => {
  const app = express();
  app.use(express.json());
  const db = await connect("sqlite", ":memory:");
  await initialize(db);
  const sent = [];
  const notify = await setupPush(app, db, async (sub, body, opts) => {
    const request = await generateRequestDetails(sub, body, opts);
    sent.push({
      endpoint: sub.endpoint,
      body: JSON.parse(body),
      encrypted: request.body,
    });
    if (sub.endpoint.endsWith("expired")) throw { statusCode: 410 };
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.close();
    db.close();
  });
  const sub = (id) => ({
    endpoint: "https://fcm.googleapis.com/fcm/send/" + id,
    keys: {
      p256dh: generateVAPIDKeys().publicKey,
      auth: randomBytes(16).toString("base64url"),
    },
  });
  const active = sub("active"),
    inactive = sub("inactive"),
    expired = sub("expired");
  const post = async (subscription, enabled = true) =>
    (
      await fetch("http://127.0.0.1:" + server.address().port + "/api/push", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ subscription, enabled }),
      })
    ).status;
  assert.equal(
    await post({ ...active, endpoint: "https://example.org/" }),
    400,
  );
  for (const s of [active, active, inactive, expired])
    assert.equal(await post(s), 200);
  assert.equal(await post(inactive, false), 200);
  await notify({ id: "m1" });
  await notify({ id: "m2" });
  assert.deepEqual(
    sent.map((s) => s.endpoint),
    [active.endpoint, expired.endpoint, active.endpoint],
  );
  assert.equal(sent[0].body.body, "Hay un nuevo partido en Roja Directa NET.");
  assert.equal(sent[2].body.id, "m2");
  assert(sent[0].encrypted.length > 0);
});
