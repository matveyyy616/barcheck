import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import crypto from "node:crypto";
import {
  createAdvance,
  createShift,
  deleteAdvance,
  deleteShift,
  getStatsByRange,
  isUserBlocked,
  setCrazyWeekPaid,
  updateShift,
  updateUserHourlyRate,
  upsertUserProfile,
} from "../services/shiftService.js";

export const app = new Hono();

function verifyTelegramInitData(initData: string, botToken: string): bigint | null {
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get("hash");
    if (!hash) return null;
    params.delete("hash");

    const dataCheckString = Array.from(params.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("\n");

    const secretKey = crypto
      .createHmac("sha256", "WebAppData")
      .update(botToken)
      .digest();
    const calculatedHash = crypto
      .createHmac("sha256", secretKey)
      .update(dataCheckString)
      .digest("hex");

    if (calculatedHash !== hash) return null;

    const userRaw = params.get("user");
    if (!userRaw) return null;
    const user = JSON.parse(userRaw);
    const uid = BigInt(user.id);
    upsertUserProfile(uid, user.first_name, user.last_name, user.username);
    return uid;
  } catch {
    return null;
  }
}

function getUserIdFromRequest(c: any): bigint {
  const initData = c.req.header("x-telegram-init-data");
  const botToken = process.env.BOT_TOKEN || "";
  if (initData && botToken) {
    const verified = verifyTelegramInitData(initData, botToken);
    if (verified) return verified;
  }
  // Фолбэк для локального теста в браузере
  return BigInt(1);
}

function isAdminId(userId: bigint): boolean {
  const raw = (process.env.ADMIN_ID || "").trim();
  if (!raw) return false;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .includes(userId.toString());
}

app.use("/api/*", async (c, next) => {
  const userId = getUserIdFromRequest(c);
  if (!isAdminId(userId) && (await isUserBlocked(userId))) {
    return c.json({ error: "Доступ ограничен", blocked: true }, 403);
  }
  await next();
});

app.get("/", (c) => {
  const html = readFileSync(join(process.cwd(), "public", "index.html"), "utf-8");
  return c.html(html);
});

app.get("/api/stats", async (c) => {
  const userId = getUserIdFromRequest(c);
  const from = c.req.query("from");
  const to = c.req.query("to");
  const data = await getStatsByRange(userId, from, to);
  return c.json(data);
});

app.post("/api/shifts", async (c) => {
  const userId = getUserIdFromRequest(c);
  const body = await c.req.json();
  const created = await createShift(userId, body);
  return c.json({ ...created, userId: created.userId.toString() }, 201);
});

app.put("/api/shifts/:id", async (c) => {
  const userId = getUserIdFromRequest(c);
  const id = c.req.param("id");
  const body = await c.req.json();
  const updated = await updateShift(userId, id, body);
  if (!updated) return c.json({ error: "Смена не найдена" }, 404);
  return c.json({ ...updated, userId: updated.userId.toString() });
});

app.delete("/api/shifts/:id", async (c) => {
  const userId = getUserIdFromRequest(c);
  const id = c.req.param("id");
  await deleteShift(userId, id);
  return c.json({ ok: true });
});

app.post("/api/advances", async (c) => {
  const userId = getUserIdFromRequest(c);
  const body = await c.req.json();
  const amount = Math.round(Number(body.amount) || 0);
  if (amount <= 0 || !body.advanceDate) {
    return c.json({ error: "Укажи сумму и дату аванса" }, 400);
  }
  const created = await createAdvance(userId, {
    advanceDate: String(body.advanceDate),
    forMonth: body.forMonth ? String(body.forMonth) : null,
    amount,
    note: body.note ? String(body.note) : null,
  });
  return c.json(created, 201);
});

app.delete("/api/advances/:id", async (c) => {
  const userId = getUserIdFromRequest(c);
  const id = c.req.param("id");
  await deleteAdvance(userId, id);
  return c.json({ ok: true });
});

app.put("/api/settings", async (c) => {
  const userId = getUserIdFromRequest(c);
  const body = await c.req.json();
  const rate = Number(body.hourlyRate) === 350 ? 350 : 300;
  const scope =
    body.scope === "month" || body.scope === "all" ? body.scope : "new";
  const month = typeof body.month === "string" ? body.month : null;
  const result = await updateUserHourlyRate(userId, rate, scope, month);
  return c.json(result);
});

app.post("/api/crazy-paid", async (c) => {
  const userId = getUserIdFromRequest(c);
  const body = await c.req.json();
  const weekStart = String(body.weekStart || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
    return c.json({ error: "Неверная дата недели" }, 400);
  }
  const paid = Boolean(body.paid);
  await setCrazyWeekPaid(userId, weekStart, paid);
  return c.json({ ok: true, weekStart, paid });
});
