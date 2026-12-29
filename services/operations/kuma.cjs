/* eslint-disable @typescript-eslint/no-require-imports -- Kuma 1.x ejecuta CommonJS desde /app. */
// Administrative provisioning for an existing, single-owner Uptime Kuma 1.x instance.
// Run from /app via node on stdin, after a SQLite backup. Never changes users.
const Database = require("./server/database");
const { R } = require("redbean-node");
const crypto = require("node:crypto");
const fs = require("node:fs");
async function provision() {
  Database.init({});
  await Database.connect(false, true, true);
  const users = await R.getAll("SELECT id FROM user WHERE active=1");
  if (users.length !== 1)
    throw Error("Se requiere un único propietario activo");
  const userID = users[0].id;
  const endpoints = {
    Web: "https://sentrycore.voxtilabs.cl/",
    Landing: "https://sentry.voxtilabs.cl/",
    "API + PostgreSQL + Redis":
      "http://compose-bypass-virtual-monitor-vg5ssj-api-1:3001/ready",
    CPU: null,
    RAM: null,
    Disco: null,
    "Respaldo local": null,
    "Copia en Drive": null,
  };
  const monitors = [];
  const tokens = {};
  for (const [label, url] of Object.entries(endpoints)) {
    const name = "SentryCore · " + label;
    let bean = await R.findOne("monitor", "name = ? AND user_id = ?", [
      name,
      userID,
    ]);
    if (!bean) {
      bean = R.dispense("monitor");
      bean.import({
        name,
        type: url ? "http" : "push",
        url: url || "https://",
        user_id: userID,
        active: 1,
        interval: url ? 60 : 180,
        timeout: 12,
        retry_interval: 30,
        maxretries: url ? 2 : 0,
        accepted_statuscodes_json: '["200-299"]',
        method: "GET",
      });
      if (!url) bean.pushToken = crypto.randomBytes(24).toString("hex");
      bean.validate();
      await R.store(bean);
    }
    if (!url) {
      if (!bean.pushToken) throw Error("Falta el token");
      tokens[label] = bean.pushToken;
    }
    monitors.push(bean.id);
  }
  fs.writeFileSync("/tmp/sc-push.json", JSON.stringify(tokens), {
    mode: 0o600,
  });
  if (fs.existsSync("/tmp/sc-telegram.json")) {
    const { token, chat } = JSON.parse(
      fs.readFileSync("/tmp/sc-telegram.json", "utf8"),
    );
    if (!/^[0-9]+:[A-Za-z0-9_-]{30,}$/.test(token) || !/^-[0-9]+$/.test(chat))
      throw Error("Revisa el bot y el grupo");
    const name = "SentryCore · Operaciones";
    let n = await R.findOne("notification", "name = ? AND user_id = ?", [
      name,
      userID,
    ]);
    if (!n) n = R.dispense("notification");
    n.name = name;
    n.user_id = userID;
    n.active = true;
    n.config = JSON.stringify({
      name,
      type: "telegram",
      telegramBotToken: token,
      telegramChatID: chat,
      telegramProtectContent: true,
    });
    await R.store(n);
    // Los avisos push se consolidan en el asistente. Kuma respalda las comprobaciones HTTP.
    for (const id of monitors.slice(0, 3)) {
      if (
        !(await R.findOne(
          "monitor_notification",
          "monitor_id=? AND notification_id=?",
          [id, n.id],
        ))
      ) {
        const link = R.dispense("monitor_notification");
        link.monitor_id = id;
        link.notification_id = n.id;
        await R.store(link);
      }
    }
  }
  console.log("Monitores configurados", monitors.length);
  const channel = await R.findOne("notification", "name = ? AND user_id = ?", [
    "SentryCore · Operaciones",
    userID,
  ]);
  if (channel) {
    for (const id of monitors.slice(3)) {
      await R.exec(
        "DELETE FROM monitor_notification WHERE monitor_id=? AND notification_id=?",
        [id, channel.id],
      );
    }
  }
  await R.close();
}
provision().catch((e) => {
  console.error(e.name, e.code || "Error al configurar Kuma");
  process.exitCode = 1;
  R.close();
});
