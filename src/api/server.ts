import { Hono } from "hono";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import crypto from "node:crypto";
import {
  createAdvance,
  createShift,
  deleteAdvance,
  deleteShift,
  getAllUsersStatsByRange,
  getStatsByRange,
  isUserBlocked,
  setCrazyWeekPaid,
  setUserBlocked,
  updateShift,
  updateUserHourlyRate,
  updateUserMonthlyGoal,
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

function validateShiftBody(body: any): { error?: string; cleaned?: any } {
  const shiftDate = String(body?.shiftDate || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(shiftDate)) {
    return { error: "Неверная дата смены" };
  }
  const hours = Number(body?.hours ?? 0);
  const drinkCount = Number(body?.drinkCount ?? 0);
  const bodyTequilaCount = Number(body?.bodyTequilaCount ?? 0);
  const demoBuyoutCount = Number(body?.demoBuyoutCount ?? 0);
  const phoneCount = Number(body?.phoneCount ?? 0);
  const buyoutCount = Number(body?.buyoutCount ?? 0);
  const tips = Number(body?.tips ?? 0);
  const penalty = Number(body?.penalty ?? 0);

  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(drinkCount) ||
    !Number.isFinite(bodyTequilaCount) ||
    !Number.isFinite(demoBuyoutCount) ||
    !Number.isFinite(phoneCount) ||
    !Number.isFinite(buyoutCount) ||
    !Number.isFinite(tips) ||
    !Number.isFinite(penalty)
  ) {
    return { error: "Некорректные числовые значения" };
  }
  if (hours < 0 || hours > 24) {
    return { error: "Часы должны быть от 0 до 24" };
  }
  if (
    drinkCount < 0 ||
    bodyTequilaCount < 0 ||
    demoBuyoutCount < 0 ||
    phoneCount < 0 ||
    buyoutCount < 0 ||
    tips < 0 ||
    penalty < 0
  ) {
    return { error: "Суммы и количество не могут быть отрицательными" };
  }
  const hasCrazy =
    drinkCount > 0 ||
    bodyTequilaCount > 0 ||
    demoBuyoutCount > 0 ||
    phoneCount > 0 ||
    buyoutCount > 0;
  if (hours === 0 && !hasCrazy) {
    return { error: "Укажи часы или позиции крейзи-меню" };
  }

  return {
    cleaned: {
      ...body,
      shiftDate,
      hours: Math.round(hours * 100) / 100,
      drinkCount: Math.round(drinkCount),
      bodyTequilaCount: Math.round(bodyTequilaCount),
      demoBuyoutCount: Math.round(demoBuyoutCount),
      phoneCount: Math.round(phoneCount),
      buyoutCount: Math.round(buyoutCount),
      tips: Math.round(tips),
      penalty: Math.round(penalty),
    },
  };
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
  return c.json({ ...data, isAdmin: isAdminId(userId) });
});

app.post("/api/shifts", async (c) => {
  const userId = getUserIdFromRequest(c);
  const body = await c.req.json();
  const { error, cleaned } = validateShiftBody(body);
  if (error) return c.json({ error }, 400);
  const created = await createShift(userId, cleaned);
  return c.json({ ...created, userId: created.userId.toString() }, 201);
});

app.put("/api/shifts/:id", async (c) => {
  const userId = getUserIdFromRequest(c);
  const id = c.req.param("id");
  const body = await c.req.json();
  const { error, cleaned } = validateShiftBody(body);
  if (error) return c.json({ error }, 400);
  const updated = await updateShift(userId, id, cleaned);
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
  const advanceDate = String(body.advanceDate || "");
  if (amount <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(advanceDate)) {
    return c.json({ error: "Укажи корректную сумму и дату аванса" }, 400);
  }
  const forMonth =
    body.forMonth && /^\d{4}-\d{2}$/.test(String(body.forMonth))
      ? String(body.forMonth)
      : null;
  const created = await createAdvance(userId, {
    advanceDate,
    forMonth,
    amount,
    note: body.note ? String(body.note).trim() || null : null,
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

app.put("/api/goal", async (c) => {
  const userId = getUserIdFromRequest(c);
  const body = await c.req.json();
  const goal = Math.round(Number(body.monthlyGoal) || 0);
  if (goal < 1000 || goal > 10000000) {
    return c.json({ error: "Цель должна быть от 1 000 до 10 000 000 ₽" }, 400);
  }
  const saved = await updateUserMonthlyGoal(userId, goal);
  return c.json({ monthlyGoal: saved });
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

app.get("/api/admin/stats", async (c) => {
  const userId = getUserIdFromRequest(c);
  if (!isAdminId(userId)) {
    return c.json({ error: "Доступ только для администратора" }, 403);
  }
  const from = c.req.query("from") || "2000-01-01";
  const to = c.req.query("to") || "2099-12-31";
  const data = await getAllUsersStatsByRange(from, to);
  return c.json(data);
});

app.post("/api/admin/block", async (c) => {
  const userId = getUserIdFromRequest(c);
  if (!isAdminId(userId)) {
    return c.json({ error: "Доступ только для администратора" }, 403);
  }
  const body = await c.req.json();
  const rawTarget = String(body.userId || "").trim();
  if (!/^\d+$/.test(rawTarget)) {
    return c.json({ error: "Некорректный ID пользователя" }, 400);
  }
  const targetId = BigInt(rawTarget);
  if (targetId === userId) {
    return c.json({ error: "Нельзя заблокировать самого себя" }, 400);
  }
  const blocked = Boolean(body.blocked);
  await setUserBlocked(targetId, blocked);
  return c.json({ ok: true, userId: rawTarget, blocked });
});
