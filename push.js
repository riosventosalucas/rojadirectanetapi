import * as webpush from "web-push";
import { rateLimit } from "express-rate-limit";

function validSubscription(sub) {
  try {
    const url = new URL(sub.endpoint);
    const providers = [
      "fcm.googleapis.com",
      "updates.push.services.mozilla.com",
      "web.push.apple.com",
    ];
    const allowed =
      providers.includes(url.hostname) ||
      url.hostname.endsWith(".notify.windows.com") ||
      url.hostname.endsWith(".push.apple.com");
    return (
      allowed &&
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      sub.endpoint.length < 4096 &&
      /^[A-Za-z0-9_-]{87}$/.test(sub.keys.p256dh) &&
      /^[A-Za-z0-9_-]{22}$/.test(sub.keys.auth)
    );
  } catch {
    return false;
  }
}
export function setupPush(
  app,
  db,
  send = webpush.sendNotification.bind(webpush),
) {
  db.exec(`CREATE TABLE IF NOT EXISTS push_keys(id INTEGER PRIMARY KEY, publicKey TEXT, privateKey TEXT);
 CREATE TABLE IF NOT EXISTS subscriptions(endpoint TEXT PRIMARY KEY, auth TEXT, p256dh TEXT);`);
  let keys = db
    .prepare("SELECT publicKey,privateKey FROM push_keys WHERE id=1")
    .get();
  if (!keys) {
    keys = webpush.generateVAPIDKeys();
    db.prepare("INSERT INTO push_keys VALUES (1,?,?)").run(
      keys.publicKey,
      keys.privateKey,
    );
  }
  const vapidDetails = {
    ...keys,
    subject:
      process.env.VAPID_SUBJECT ||
      "https://github.com/riosventosalucas/rojadirectanetapi",
  };
  const remove = db.prepare(
    "DELETE FROM subscriptions WHERE endpoint=? AND auth=?",
  );
  app.get("/api/push/key", (_, res) => res.json({ key: keys.publicKey }));
  app.post(
    "/api/push",
    rateLimit({ windowMs: 60000, limit: 30 }),
    (req, res) => {
      const { subscription: sub, enabled } = req.body;
      if (!validSubscription(sub) || typeof enabled !== "boolean")
        return res
          .status(400)
          .json({ error: "Suscripción no válida para este navegador." });
      if (enabled) {
        db.prepare("INSERT OR IGNORE INTO subscriptions VALUES(?,?,?)").run(
          sub.endpoint,
          sub.keys.auth,
          sub.keys.p256dh,
        );
      } else remove.run(sub.endpoint, sub.keys.auth);
      res.json({});
    },
  );
  return async function notify(match) {
    const payload = JSON.stringify({
      id: match.id,
      body: "Hay un nuevo partido en Roja Directa NET.",
    });
    const list = db.prepare("SELECT * FROM subscriptions").all();
    for (let i = 0; i < list.length; i += 10) {
      await Promise.all(
        list.slice(i, i + 10).map(async ({ endpoint, auth, p256dh }) => {
          try {
            await send({ endpoint, keys: { auth, p256dh } }, payload, {
              vapidDetails,
              TTL: 86400,
              timeout: 10000,
            });
          } catch (err) {
            if ([404, 410].includes(err.statusCode)) remove.run(endpoint, auth);
            else
              console.warn(
                "No se entregó un aviso push",
                err.statusCode || "sin conexión",
              );
          }
        }),
      );
    }
  };
}
