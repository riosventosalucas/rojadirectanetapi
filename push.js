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
export async function setupPush(
  app,
  db,
  send = webpush.sendNotification.bind(webpush),
) {
  const keys = await db.get(
    "SELECT publicKey,privateKey FROM push_keys WHERE id=1",
  );
  const vapidDetails = {
    ...keys,
    subject:
      process.env.VAPID_SUBJECT ||
      "https://github.com/riosventosalucas/rojadirectanetapi",
  };
  const remove = (endpoint, auth) =>
    db.run(
      "DELETE FROM subscriptions WHERE endpoint=? AND auth=?",
      endpoint,
      auth,
    );
  app.get("/api/push/key", (_, res) => res.json({ key: keys.publicKey }));
  app.post(
    "/api/push",
    rateLimit({ windowMs: 60000, limit: 30 }),
    async (req, res) => {
      const { subscription: sub, enabled } = req.body;
      if (!validSubscription(sub) || typeof enabled !== "boolean")
        return res
          .status(400)
          .json({ error: "Suscripción no válida para este navegador." });
      if (enabled) {
        await db.run(
          db.insertIgnore +
            " INTO subscriptions (endpoint,auth,p256dh) VALUES(?,?,?)",
          sub.endpoint,
          sub.keys.auth,
          sub.keys.p256dh,
        );
      } else await remove(sub.endpoint, sub.keys.auth);
      res.json({});
    },
  );
  return async function notify(match) {
    const payload = JSON.stringify({
      id: match.id,
      body:
        "Hay un nuevo partido en Roja Directa NET." +
        (match.place
          ? " " +
            match.place +
            " · " +
            match.date.split("-").reverse().join("/") +
            " · " +
            match.time
          : ""),
    });
    const list = await db.all("SELECT endpoint,auth,p256dh FROM subscriptions");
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
            if ([404, 410].includes(err.statusCode))
              await remove(endpoint, auth);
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
