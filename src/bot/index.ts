import { Bot, InlineKeyboard } from "grammy";
import { parseUserMessage, type ChatTurn } from "../ai/parser.js";
import {
  appendToShiftByDate,
  calculateShiftMoney,
  createAdvance,
  createShift,
  deleteAdvance,
  deleteShift,
  ensureUser,
  getAllUsersForAccessControl,
  getAllUsersStatsByRange,
  getCrazyPaidWeeks,
  isUserBlocked,
  getPendingFridayCrazyReminders,
  getShiftByDateOrLast,
  getStatsByRange,
  markCrazyWeekNotified,
  restoreShiftSnapshot,
  setCrazyWeekPaid,
  setUserBlocked,
  updateShift,
  upsertUserProfile,
  RATES,
  type AdvanceInput,
  type ShiftInput,
  type ShiftSnapshot,
} from "../services/shiftService.js";

const token = process.env.BOT_TOKEN;
if (!token) {
  throw new Error("Не задан BOT_TOKEN в файле .env");
}

export const bot = new Bot(token);

// Проверка блокировки пользователя перед любыми командами и сообщениями
bot.use(async (ctx, next) => {
  if (ctx.from && !isAdminUser(ctx.from.id)) {
    const blocked = await isUserBlocked(BigInt(ctx.from.id));
    if (blocked) {
      if (ctx.callbackQuery) {
        await ctx.answerCallbackQuery({
          text: "⛔ Доступ ограничен",
          show_alert: true,
        });
      } else if (ctx.message) {
        await ctx.reply("⛔ Доступ ограничен.");
      }
      return;
    }
  }
  await next();
});

// Временные хранилища черновиков и откатов
const pendingShifts = new Map<string, ShiftInput>();
const pendingAdvances = new Map<string, AdvanceInput>();
const pendingEdits = new Map<string, { shiftId: string; input: ShiftInput }>();
const pendingUndoAppends = new Map<string, { shiftId: string; snapshot: ShiftSnapshot }>();

// Краткая память диалога (TTL 10 минут)
const SESSION_TTL_MS = 10 * 60 * 1000;
const sessionMemory = new Map<number, { updatedAt: number; messages: ChatTurn[] }>();

function getSessionHistory(tgUserId: number): ChatTurn[] {
  const s = sessionMemory.get(tgUserId);
  if (!s) return [];
  if (Date.now() - s.updatedAt > SESSION_TTL_MS) {
    sessionMemory.delete(tgUserId);
    return [];
  }
  return s.messages;
}

function pushSessionTurn(tgUserId: number, userText: string, assistantText: string) {
  const prev = getSessionHistory(tgUserId);
  const next: ChatTurn[] = [
    ...prev,
    { role: "user", content: userText },
    { role: "assistant", content: assistantText },
  ].slice(-6);
  sessionMemory.set(tgUserId, { updatedAt: Date.now(), messages: next });
}

function clearSession(tgUserId: number) {
  sessionMemory.delete(tgUserId);
}

function getTodayInfo() {
  const offsetHours = 10; // GMT+10
  const local = new Date(Date.now() + offsetHours * 60 * 60 * 1000);
  // Барный день: до 10:00 утра смена относится к предыдущему дню
  if (local.getUTCHours() < 10) {
    local.setUTCDate(local.getUTCDate() - 1);
  }
  const todayISO = local.toISOString().slice(0, 10);
  const days = [
    "воскресенье",
    "понедельник",
    "вторник",
    "среда",
    "четверг",
    "пятница",
    "суббота",
  ];
  return { todayISO, dayOfWeekRu: days[local.getUTCDay()], barDateUTC: local };
}

function fmt(n: number) {
  return Math.round(Number(n) || 0).toLocaleString("ru-RU") + " ₽";
}

function formatShortRuDate(iso: string): string {
  const months = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
  const [, m, d] = iso.split("-");
  return `${Number(d)} ${months[Number(m) - 1] || m}`;
}

function isAdminUser(telegramId: number): boolean {
  const raw = (process.env.ADMIN_ID || "").trim();
  if (!raw) return false;
  const allowed = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(String(telegramId));
}

function getAdminCode(): string {
  return (process.env.ADMIN_CODE || "барчек777").trim().toLowerCase();
}

function getPeriodRange(period: "this_month" | "prev_month" | "this_week") {
  const { todayISO } = getTodayInfo();
  const [y, m, d] = todayISO.split("-").map(Number);
  const monthsRu = [
    "Январь", "Февраль", "Март", "Апрель", "Май", "Июнь",
    "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь",
  ];

  if (period === "this_week") {
    const cur = new Date(Date.UTC(y, m - 1, d));
    const day = cur.getUTCDay();
    const diff = day === 0 ? -6 : 1 - day;
    const mon = new Date(cur.getTime() + diff * 86400000);
    const sun = new Date(mon.getTime() + 6 * 86400000);
    const from = mon.toISOString().slice(0, 10);
    const to = sun.toISOString().slice(0, 10);
    return { from, to, label: `Эта неделя (${formatShortRuDate(from)} – ${formatShortRuDate(to)})` };
  }

  let targetY = y;
  let targetM = m;
  if (period === "prev_month") {
    targetM -= 1;
    if (targetM < 1) {
      targetM = 12;
      targetY -= 1;
    }
  }
  const lastDay = new Date(Date.UTC(targetY, targetM, 0)).getUTCDate();
  const mm = String(targetM).padStart(2, "0");
  const from = `${targetY}-${mm}-01`;
  const to = `${targetY}-${mm}-${String(lastDay).padStart(2, "0")}`;
  return { from, to, label: `${monthsRu[targetM - 1]} ${targetY}` };
}

function escapeMd(str: string): string {
  return str.replace(/[_*[\]`]/g, "\\$&");
}

async function buildAdminReport(period: "this_month" | "prev_month" | "this_week") {
  const { from, to, label } = getPeriodRange(period);
  const { users, teamTotals } = await getAllUsersStatsByRange(from, to);

  const lines: string[] = [`📊 *Отчёт по команде · ${label}*`, ""];

  if (users.length === 0) {
    lines.push("Пока нет пользователей в базе.");
  } else {
    for (const u of users) {
      const name = escapeMd(u.displayName);
      const uname =
        u.username && !u.displayName.startsWith("@")
          ? ` (@${escapeMd(u.username)})`
          : "";
      const role = u.hourlyRate === 350 ? " ⭐" : "";
      const blockBadge = u.blocked ? " 🚫" : "";
      lines.push(`👤 *${name}*${uname}${role}${blockBadge}`);
      if (u.shiftsCount === 0 && u.advancesTotal === 0) {
        lines.push(`   _Нет смен за этот период_`);
      } else {
        lines.push(
          `   • Смен: *${u.shiftsCount}* (${u.hours} ч) | Крейзи: *${fmt(u.crazyEarned)}*`
        );
        lines.push(
          `   • Авансы: ${fmt(u.advancesTotal)} | Штрафы: ${fmt(u.penalty)}`
        );
        lines.push(`   • 💳 К выдаче в ЗП: *${fmt(u.salaryRemaining)}*`);
      }
      lines.push("");
    }

    lines.push("——————————");
    lines.push(`🏢 *Итого по команде:*`);
    lines.push(`• Смен: *${teamTotals.shiftsCount}* (${teamTotals.hours} ч)`);
    lines.push(`• Крейзи всего: *${fmt(teamTotals.crazyEarned)}*`);
    lines.push(
      `• Авансы: ${fmt(teamTotals.advancesTotal)} | Штрафы: ${fmt(teamTotals.penalty)}`
    );
    lines.push(`• 💳 К выдаче в ЗП: *${fmt(teamTotals.salaryRemaining)}*`);
  }

  const kb = new InlineKeyboard()
    .text(period === "this_month" ? "● Этот месяц" : "Этот месяц", "admin_stats:this_month")
    .text(period === "prev_month" ? "● Прошлый" : "Прошлый месяц", "admin_stats:prev_month")
    .row()
    .text(period === "this_week" ? "● Эта неделя" : "Эта неделя", "admin_stats:this_week")
    .text("🚫 Доступ", "admin_access");

  return { text: lines.join("\n"), kb };
}

function buildShiftPreviewLines(draft: ShiftInput, hourlyRate: number, title: string) {
  const money = calculateShiftMoney(draft, hourlyRate);
  const rateLabel = hourlyRate === 350 ? `${hourlyRate} ₽ (ст. бармен)` : `${hourlyRate} ₽`;
  const lines = [
    title,
    draft.hours > 0
      ? `• Ставка: ${draft.hours} ч × ${rateLabel} = *${fmt(money.rateEarned)}*` +
        (draft.startTime && draft.endTime ? ` (${draft.startTime}–${draft.endTime})` : "")
      : `• Ставка: 0 ч (только крейзи-меню)`,
  ];
  if (draft.drinkCount)
    lines.push(
      `• Выпить: ${draft.drinkCount} шт. × ${RATES.DRINK} ₽ = *${fmt(draft.drinkCount * RATES.DRINK)}*`
    );
  if (draft.bodyTequilaCount)
    lines.push(
      `• Боди текила: ${draft.bodyTequilaCount} шт. × ${RATES.BODY_TEQUILA} ₽ = *${fmt(draft.bodyTequilaCount * RATES.BODY_TEQUILA)}*`
    );
  if (draft.demoBuyoutCount)
    lines.push(
      `• Демо выкуп: ${draft.demoBuyoutCount} шт. × ${RATES.DEMO_BUYOUT} ₽ = *${fmt(draft.demoBuyoutCount * RATES.DEMO_BUYOUT)}*`
    );
  if (draft.phoneCount)
    lines.push(
      `• Номер тел.: ${draft.phoneCount} шт. × ${RATES.PHONE} ₽ = *${fmt(draft.phoneCount * RATES.PHONE)}*`
    );
  if (draft.buyoutCount)
    lines.push(
      `• Выкуп бармена: ${draft.buyoutCount} шт. × ${RATES.BUYOUT} ₽ = *${fmt(draft.buyoutCount * RATES.BUYOUT)}*`
    );
  if (draft.tips) lines.push(`• Чаевые: *${fmt(draft.tips)}*`);
  if (draft.penalty)
    lines.push(
      `• Штраф: *-${fmt(draft.penalty)}*` +
        (draft.penaltyReason ? ` (${escapeMd(draft.penaltyReason)})` : "")
    );
  lines.push(`——————————`);
  lines.push(`💰 *Итого за смену: ${fmt(money.totalEarned)}*`);
  return { lines, money };
}

bot.command("myid", async (ctx) => {
  if (!ctx.from) return;
  await ctx.reply(`Твой Telegram ID: \`${ctx.from.id}\``, {
    parse_mode: "Markdown",
  });
});

bot.command("start", async (ctx) => {
  if (!ctx.from) return;
  const uid = BigInt(ctx.from.id);
  clearSession(ctx.from.id);
  await ensureUser(uid);
  await upsertUserProfile(uid, ctx.from.first_name, ctx.from.last_name, ctx.from.username);

  const webAppUrl = process.env.WEBAPP_URL;
  const kb = new InlineKeyboard();
  if (webAppUrl && webAppUrl.startsWith("https://")) {
    kb.webApp("📊 Открыть статистику", webAppUrl);
  }

  await ctx.reply(
    `Привет! Я *БарЧек AI* — твой личный учёт смен.\n\n` +
      `Пиши мне в чат как удобно:\n` +
      `• _«с 7 вечера до 6 утра 7 выпить и 1200 чай»_\n` +
      `• _«600 чай»_ или _«+2 выпить»_ — докину к сегодняшней смене\n` +
      `• _«ой, было 10 часов»_ или _«убери штраф»_ — поправлю последнюю смену\n` +
      `• _«взял аванс 10000»_\n\n` +
      `Или спрашивай про деньги:\n` +
      `• _«сколько к выдаче?»_\n` +
      `• _«сколько крейзи в пятницу?»_\n` +
      `• _«сколько выпить за эту неделю?»_`,
    { parse_mode: "Markdown", reply_markup: kb }
  );
});

bot.on("message:text", async (ctx) => {
  if (!ctx.from) return;
  const tgId = ctx.from.id;
  const userId = BigInt(tgId);
  const text = ctx.message.text.trim();
  upsertUserProfile(userId, ctx.from.first_name, ctx.from.last_name, ctx.from.username);

  if (text.toLowerCase() === getAdminCode() && isAdminUser(tgId)) {
    const { text: reportText, kb } = await buildAdminReport("this_month");
    await ctx.reply(reportText, { parse_mode: "Markdown", reply_markup: kb });
    return;
  }

  const { todayISO, dayOfWeekRu } = getTodayInfo();
  const history = getSessionHistory(tgId);

  try {
    const result = await parseUserMessage(text, todayISO, dayOfWeekRu, history);

    // 1. QUERY_CRAZY — выплаты Крейзи по пятницам
    if (result.intent === "QUERY_CRAZY") {
      clearSession(tgId);
      const [y, m, d] = todayISO.split("-").map(Number);
      const nowUTC = new Date(Date.UTC(y, m - 1, d));
      const day = nowUTC.getUTCDay(); // 0=Вс .. 5=Пт .. 6=Сб
      const daysUntilFri = (5 - day + 7) % 7;
      const f1 = new Date(nowUTC.getTime() + daysUntilFri * 86400000);
      const f2 = new Date(f1.getTime() + 7 * 86400000);
      const f3 = new Date(f1.getTime() + 14 * 86400000);

      const getBucket = async (fri: Date) => {
        const mon = new Date(fri.getTime() - 18 * 86400000);
        const sun = new Date(fri.getTime() - 12 * 86400000);
        const weekStart = mon.toISOString().slice(0, 10);
        const weekEnd = sun.toISOString().slice(0, 10);
        const { totals } = await getStatsByRange(userId, weekStart, weekEnd);
        return {
          friISO: fri.toISOString().slice(0, 10),
          weekStart,
          weekEnd,
          sum: totals.crazyEarned,
        };
      };

      const [b1, b2, b3, paidWeeks] = await Promise.all([
        getBucket(f1),
        getBucket(f2),
        getBucket(f3),
        getCrazyPaidWeeks(userId),
      ]);
      const paidSet = new Set(paidWeeks);
      const b1Paid = paidSet.has(b1.weekStart);

      const lines = [
        `🔥 *Выплаты Крейзи-меню:*`,
        ``,
        `• *Ближайшая пятница (${formatShortRuDate(b1.friISO)}):* *${fmt(b1.sum)}*` +
          `\n   за неделю ${formatShortRuDate(b1.weekStart)} – ${formatShortRuDate(b1.weekEnd)} · ${b1Paid ? "✅ Получено" : "⏳ Ожидается"}`,
        `• *Через неделю (${formatShortRuDate(b2.friISO)}):* ${fmt(b2.sum)}` +
          `\n   за неделю ${formatShortRuDate(b2.weekStart)} – ${formatShortRuDate(b2.weekEnd)}`,
        `• *В работе (${formatShortRuDate(b3.friISO)}):* ${fmt(b3.sum)}` +
          `\n   за неделю ${formatShortRuDate(b3.weekStart)} – ${formatShortRuDate(b3.weekEnd)}`,
      ];

      const kb = new InlineKeyboard();
      if (!b1Paid && b1.sum > 0) {
        kb.text("✅ Отметить ближайшую полученной", `crazy_paid:${b1.weekStart}`);
      }

      await ctx.reply(lines.join("\n"), {
        parse_mode: "Markdown",
        reply_markup: !b1Paid && b1.sum > 0 ? kb : undefined,
      });
      return;
    }

    // 2. QUERY_PAYOUT — сколько к выдаче в ЗП
    if (result.intent === "QUERY_PAYOUT") {
      clearSession(tgId);
      const def = getPeriodRange("this_month");
      const from = result.query_date_from || def.from;
      const to = result.query_date_to || def.to;
      const label =
        result.query_date_from && result.query_date_to
          ? `${formatShortRuDate(from)} – ${formatShortRuDate(to)}`
          : def.label;

      const { totals } = await getStatsByRange(userId, from, to);
      const lines = [
        `💳 *К выдаче в ЗП · ${label}:* *${fmt(totals.salaryRemaining)}*`,
        ``,
        `• Ставка (${totals.hours} ч · ${totals.shiftsCount} смен): *${fmt(totals.rateEarned)}*`,
        `• Штрафы: *-${fmt(totals.penalty)}*`,
        `• Авансы: *-${fmt(totals.advancesTotal)}*`,
        `——————————`,
        `💵 Чаевые (уже на руках): *${fmt(totals.tips)}*`,
        `🔥 Крейзи (отдельно по пятницам): *${fmt(totals.crazyEarned)}*`,
      ];
      await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" });
      return;
    }

    // 3. ADD_ADVANCE
    if (result.intent === "ADD_ADVANCE") {
      if (result.advance_amount !== undefined && result.advance_amount < 0) {
        await ctx.reply("Сумма аванса не может быть отрицательной. Напиши корректную сумму.");
        return;
      }
      if (!result.is_complete || !result.advance_amount || result.advance_amount <= 0) {
        const q =
          result.clarifying_question ||
          "Сколько взял авансом? Напиши сумму, например: 10000.";
        pushSessionTurn(tgId, text, q);
        await ctx.reply(q);
        return;
      }

      clearSession(tgId);
      const advDate = result.advance_date || todayISO;
      const draft: AdvanceInput = {
        advanceDate: advDate,
        forMonth: result.advance_for_month || advDate.slice(0, 7),
        amount: Math.round(result.advance_amount),
        note: result.advance_note ?? null,
      };

      const draftId = `${tgId}_${Date.now()}`;
      pendingAdvances.set(draftId, draft);

      const lines = [
        `💸 *Проверь аванс (${draft.advanceDate}):*`,
        `• Сумма: *${fmt(draft.amount)}*`,
        `• В счёт месяца: *${draft.forMonth}*`,
      ];
      if (draft.note) lines.push(`• Комментарий: ${escapeMd(draft.note)}`);

      const kb = new InlineKeyboard()
        .text("✅ Сохранить", `save_adv:${draftId}`)
        .text("❌ Отмена", `cancel_adv:${draftId}`);

      await ctx.reply(lines.join("\n"), {
        parse_mode: "Markdown",
        reply_markup: kb,
      });
      return;
    }

    // 4. EDIT_LAST_SHIFT
    if (result.intent === "EDIT_LAST_SHIFT") {
      clearSession(tgId);
      const existing = await getShiftByDateOrLast(userId, result.shift_date);
      if (!existing) {
        await ctx.reply("Не нашёл ни одной сохранённой смены, чтобы её изменить.");
        return;
      }

      if (result.hours !== undefined && (result.hours < 0 || result.hours > 24)) {
        await ctx.reply(
          `${result.hours} ч за одну смену — похоже на опечатку. Укажи от 0 до 24 часов.`
        );
        return;
      }

      const oldRate =
        existing.hours > 0 ? Math.round(existing.rateEarned / existing.hours) : RATES.HOURLY;
      const newRate =
        result.hourly_rate === 350 || result.hourly_rate === 300
          ? result.hourly_rate
          : oldRate === 350
          ? 350
          : 300;

      const updatedInput: ShiftInput = {
        shiftDate: existing.shiftDate,
        startTime: result.start_time ?? existing.startTime,
        endTime: result.end_time ?? existing.endTime,
        hours: result.hours ?? existing.hours,
        hourlyRate: newRate,
        drinkCount: result.drink_count ?? existing.drinkCount,
        bodyTequilaCount: result.body_tequila_count ?? existing.bodyTequilaCount,
        demoBuyoutCount: result.demo_buyout_count ?? existing.demoBuyoutCount,
        buyoutCount: result.buyout_count ?? existing.buyoutCount,
        phoneCount: result.phone_count ?? existing.phoneCount,
        tips: result.tips ?? existing.tips,
        penalty: result.clear_penalty ? 0 : result.penalty ?? existing.penalty,
        penaltyReason: result.clear_penalty
          ? null
          : result.penalty_reason ?? existing.penaltyReason,
      };

      const editId = `${tgId}_${Date.now()}`;
      pendingEdits.set(editId, { shiftId: existing.id, input: updatedInput });

      const { lines } = buildShiftPreviewLines(
        updatedInput,
        newRate,
        `✏️ *Изменить смену за ${existing.shiftDate}?*`
      );
      const kb = new InlineKeyboard()
        .text("✅ Применить", `apply_edit:${editId}`)
        .text("❌ Отмена", `cancel_edit:${editId}`);

      await ctx.reply(lines.join("\n"), {
        parse_mode: "Markdown",
        reply_markup: kb,
      });
      return;
    }

    // 5. DELETE_LAST_SHIFT
    if (result.intent === "DELETE_LAST_SHIFT") {
      clearSession(tgId);
      const existing = await getShiftByDateOrLast(userId, result.shift_date);
      if (!existing) {
        await ctx.reply("Не нашёл смену для удаления.");
        return;
      }
      const kb = new InlineKeyboard()
        .text("🗑 Удалить", `del_shift:${existing.id}`)
        .text("❌ Отмена", "cancel_del_prompt");

      await ctx.reply(
        `Удалить смену за *${existing.shiftDate}* (${existing.hours} ч · *${fmt(existing.totalEarned)}*)?`,
        { parse_mode: "Markdown", reply_markup: kb }
      );
      return;
    }

    // 6. APPEND_TO_SHIFT (или ADD_SHIFT без часов, но с чаем/крейзи/штрафом)
    const hasCrazyPayload =
      (result.drink_count ?? 0) > 0 ||
      (result.body_tequila_count ?? 0) > 0 ||
      (result.demo_buyout_count ?? 0) > 0 ||
      (result.phone_count ?? 0) > 0 ||
      (result.buyout_count ?? 0) > 0;
    const hasAppendPayload =
      (result.tips ?? 0) > 0 ||
      hasCrazyPayload ||
      (result.penalty ?? 0) > 0;
    const isExplicitZeroHoursCrazy =
      result.intent === "ADD_SHIFT" && result.hours === 0 && hasCrazyPayload;

    if (
      !isExplicitZeroHoursCrazy &&
      (result.intent === "APPEND_TO_SHIFT" ||
        (result.intent === "ADD_SHIFT" && (!result.hours || result.hours <= 0) && hasAppendPayload))
    ) {
      if ((result.tips ?? 0) < 0 || (result.penalty ?? 0) < 0) {
        await ctx.reply("Сумма чаевых или штрафа не может быть отрицательной.");
        return;
      }

      const targetDate = result.shift_date || todayISO;
      const res = await appendToShiftByDate(userId, targetDate, {
        drinkCount: result.drink_count ?? 0,
        bodyTequilaCount: result.body_tequila_count ?? 0,
        demoBuyoutCount: result.demo_buyout_count ?? 0,
        buyoutCount: result.buyout_count ?? 0,
        phoneCount: result.phone_count ?? 0,
        tips: result.tips ?? 0,
        penalty: result.penalty ?? 0,
        penaltyReason: result.penalty_reason ?? null,
      });

      if (res) {
        clearSession(tgId);
        const parts: string[] = [];
        if (result.tips) parts.push(`чай +${fmt(result.tips)}`);
        if (result.drink_count) parts.push(`+${result.drink_count} выпить`);
        if (result.body_tequila_count) parts.push(`+${result.body_tequila_count} боди текила`);
        if (result.demo_buyout_count) parts.push(`+${result.demo_buyout_count} демо выкуп`);
        if (result.phone_count) parts.push(`+${result.phone_count} номер`);
        if (result.buyout_count) parts.push(`+${result.buyout_count} выкуп`);
        if (result.penalty) parts.push(`штраф -${fmt(result.penalty)}`);

        const undoId = `${tgId}_${Date.now()}`;
        pendingUndoAppends.set(undoId, { shiftId: res.after.id, snapshot: res.before });

        const msg = [
          `✅ Добавил в смену за *${targetDate}*: ${parts.join(", ")}`,
          `• Чаевые за смену: *${fmt(res.after.tips)}* · Крейзи: *${fmt(res.after.crazyEarned)}*`,
          `• 💰 Итого за смену: *${fmt(res.after.totalEarned)}*`,
        ].join("\n");

        const kb = new InlineKeyboard().text("↩️ Отменить", `undo_append:${undoId}`);
        await ctx.reply(msg, { parse_mode: "Markdown", reply_markup: kb });
      } else {
        const parts: string[] = [];
        if (result.tips) parts.push(`чай ${fmt(result.tips)}`);
        if (result.drink_count) parts.push(`${result.drink_count} выпить`);
        if (result.body_tequila_count) parts.push(`${result.body_tequila_count} боди текила`);
        if (result.demo_buyout_count) parts.push(`${result.demo_buyout_count} демо выкуп`);
        if (result.phone_count) parts.push(`${result.phone_count} номер`);
        if (result.buyout_count) parts.push(`${result.buyout_count} выкуп`);
        if (result.penalty) parts.push(`штраф ${fmt(result.penalty)}`);

        const q = `За ${targetDate} ещё нет смены. Я запомнил (${parts.join(", ")}) — напиши, сколько часов ты отработал, или запиши без часов:`;
        pushSessionTurn(tgId, text, q);

        if (hasCrazyPayload) {
          const user = await ensureUser(userId);
          const draftId = `${tgId}_${Date.now()}`;
          pendingShifts.set(draftId, {
            shiftDate: targetDate,
            startTime: null,
            endTime: null,
            hours: 0,
            hourlyRate: user.hourlyRate || RATES.HOURLY,
            drinkCount: result.drink_count ?? 0,
            bodyTequilaCount: result.body_tequila_count ?? 0,
            demoBuyoutCount: result.demo_buyout_count ?? 0,
            buyoutCount: result.buyout_count ?? 0,
            phoneCount: result.phone_count ?? 0,
            tips: result.tips ?? 0,
            penalty: result.penalty ?? 0,
            penaltyReason: result.penalty_reason ?? null,
            rawText: text,
          });
          const kb = new InlineKeyboard()
            .text("✅ Записать без часов (0 ч)", `save:${draftId}`)
            .text("❌ Отмена", `cancel:${draftId}`);
          await ctx.reply(q, { reply_markup: kb });
        } else {
          await ctx.reply(q);
        }
      }
      return;
    }

    // 7. ADD_SHIFT
    if (result.intent === "ADD_SHIFT") {
      if (result.hours !== undefined && (result.hours < 0 || result.hours > 24)) {
        await ctx.reply(
          `${result.hours} ч за одну смену — похоже на опечатку. Проверь количество часов и напиши ещё раз.`
        );
        return;
      }
      if ((result.tips ?? 0) < 0 || (result.penalty ?? 0) < 0) {
        await ctx.reply("Сумма чаевых или штрафа не может быть отрицательной.");
        return;
      }

      const validZeroCrazy = result.hours === 0 && hasCrazyPayload;
      if (!validZeroCrazy && (!result.is_complete || !result.hours || result.hours <= 0)) {
        const q =
          result.clarifying_question ||
          "Сколько часов ты отработал? Напиши время или количество часов.";
        pushSessionTurn(tgId, text, q);
        await ctx.reply(q);
        return;
      }

      clearSession(tgId);
      const user = await ensureUser(userId);
      const hourlyRate =
        result.hourly_rate === 350 || result.hourly_rate === 300
          ? result.hourly_rate
          : user.hourlyRate || RATES.HOURLY;

      const shiftDate = result.shift_date || todayISO;
      const draft: ShiftInput = {
        shiftDate,
        startTime: result.start_time ?? null,
        endTime: result.end_time ?? null,
        hours: result.hours,
        hourlyRate,
        drinkCount: result.drink_count ?? 0,
        bodyTequilaCount: result.body_tequila_count ?? 0,
        demoBuyoutCount: result.demo_buyout_count ?? 0,
        buyoutCount: result.buyout_count ?? 0,
        phoneCount: result.phone_count ?? 0,
        tips: result.tips ?? 0,
        penalty: result.penalty ?? 0,
        penaltyReason: result.penalty_reason ?? null,
        rawText: text,
      };

      const draftId = `${tgId}_${Date.now()}`;
      pendingShifts.set(draftId, draft);

      const isFuture = shiftDate > todayISO;
      const title = isFuture
        ? `⚠️ *Ты указал будущую дату (${shiftDate}). Проверь смену:*`
        : `📋 *Проверь смену за ${shiftDate}:*`;
      const { lines } = buildShiftPreviewLines(draft, hourlyRate, title);

      const kb = new InlineKeyboard();
      if (isFuture) {
        kb.text(`✅ На ${formatShortRuDate(shiftDate)}`, `save:${draftId}`)
          .text(`📅 На сегодня`, `save_today:${draftId}`)
          .row()
          .text("❌ Отмена", `cancel:${draftId}`);
      } else {
        kb.text("✅ Сохранить", `save:${draftId}`).text("❌ Отмена", `cancel:${draftId}`);
      }

      await ctx.reply(lines.join("\n"), {
        parse_mode: "Markdown",
        reply_markup: kb,
      });
      return;
    }

    // 8. QUERY_STATS
    if (result.intent === "QUERY_STATS") {
      clearSession(tgId);
      const from = result.query_date_from || undefined;
      const to = result.query_date_to || undefined;
      const { totals } = await getStatsByRange(userId, from, to);

      if (totals.shiftsCount === 0 && totals.advancesTotal === 0) {
        await ctx.reply(
          `За период ${from || "..."} — ${to || "..."} сохранённых смен не найдено.`
        );
        return;
      }

      const periodLabel =
        from && to && from === to
          ? `за ${from}`
          : `за период ${from || "начало"} — ${to || "сегодня"}`;

      const lines = [
        `📊 *Статистика ${periodLabel}* (смен: ${totals.shiftsCount}):`,
        `• Часы: ${totals.hours} ч → *${fmt(totals.rateEarned)}*`,
        `• Выпить: ${totals.drinkCount} шт. → *${fmt(totals.drinkEarned)}*`,
        ...(totals.bodyTequilaCount ? [`• Боди текила: ${totals.bodyTequilaCount} шт. → *${fmt(totals.bodyTequilaEarned)}*`] : []),
        ...(totals.demoBuyoutCount ? [`• Демо выкуп: ${totals.demoBuyoutCount} шт. → *${fmt(totals.demoBuyoutEarned)}*`] : []),
        `• Номера: ${totals.phoneCount} шт. → *${fmt(totals.phoneEarned)}*`,
        `• Выкупы: ${totals.buyoutCount} шт. → *${fmt(totals.buyoutEarned)}*`,
        `• Чаевые (на руках): *${fmt(totals.tips)}*`,
        `• Штрафы: *-${fmt(totals.penalty)}*`,
      ];

      if (totals.advancesTotal > 0) {
        lines.push(`• Взято авансом: *-${fmt(totals.advancesTotal)}*`);
      }

      lines.push(`——————————`);
      lines.push(`💳 *К выдаче в ЗП (ставка − штрафы − авансы): ${fmt(totals.salaryRemaining)}*`);
      lines.push(`🔥 *Крейзи-меню (по пятницам): ${fmt(totals.crazyEarned)}*`);
      lines.push(
        `💰 *Общий доход: ${fmt(totals.totalEarned)}* (реальный час: ${fmt(totals.realHourlyRate)}/ч)`
      );

      await ctx.reply(lines.join("\n"), { parse_mode: "Markdown" });
      return;
    }

    // 9. OTHER
    await ctx.reply(
      result.reply ||
        "Не совсем понял. Напиши смену (например: «11ч 3 выпить 800 чай»), аванс («аванс 5000») или спроси статистику («сколько к выдаче?»)."
    );
  } catch (err) {
    console.error("AI/Bot error:", err);
    await ctx.reply(
      "Произошла ошибка при разборе сообщения. Попробуй перефразировать или повторить через пару секунд."
    );
  }
});

// ===== CALLBACKS =====

bot.callbackQuery(/^save:(.+)$/, async (ctx) => {
  const draftId = ctx.match[1];
  const draft = pendingShifts.get(draftId);

  if (!draft || !ctx.from) {
    await ctx.answerCallbackQuery({ text: "Черновик устарел", show_alert: true });
    return;
  }

  const created = await createShift(BigInt(ctx.from.id), draft);
  pendingShifts.delete(draftId);

  await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  await ctx.answerCallbackQuery({ text: "Смена сохранена!" });
  const delKb = new InlineKeyboard().text("🗑 Удалить смену", `del_shift:${created.id}`);
  await ctx.reply("✅ Смена успешно записана в статистику.", { reply_markup: delKb });
});

bot.callbackQuery(/^save_today:(.+)$/, async (ctx) => {
  const draftId = ctx.match[1];
  const draft = pendingShifts.get(draftId);

  if (!draft || !ctx.from) {
    await ctx.answerCallbackQuery({ text: "Черновик устарел", show_alert: true });
    return;
  }

  const { todayISO } = getTodayInfo();
  const created = await createShift(BigInt(ctx.from.id), { ...draft, shiftDate: todayISO });
  pendingShifts.delete(draftId);

  await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  await ctx.answerCallbackQuery({ text: "Сохранено на сегодня!" });
  const delKb = new InlineKeyboard().text("🗑 Удалить смену", `del_shift:${created.id}`);
  await ctx.reply(`✅ Смена записана за сегодня (${todayISO}).`, { reply_markup: delKb });
});

bot.callbackQuery(/^cancel:(.+)$/, async (ctx) => {
  const draftId = ctx.match[1];
  pendingShifts.delete(draftId);
  await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  await ctx.answerCallbackQuery({ text: "Отменено" });
  await ctx.reply("❌ Запись отменена.");
});

bot.callbackQuery(/^apply_edit:(.+)$/, async (ctx) => {
  const editId = ctx.match[1];
  const item = pendingEdits.get(editId);
  if (!item || !ctx.from) {
    await ctx.answerCallbackQuery({ text: "Черновик устарел", show_alert: true });
    return;
  }

  await updateShift(BigInt(ctx.from.id), item.shiftId, item.input);
  pendingEdits.delete(editId);

  await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  await ctx.answerCallbackQuery({ text: "Смена обновлена!" });
  await ctx.reply(`✅ Смена за ${item.input.shiftDate} обновлена.`);
});

bot.callbackQuery(/^cancel_edit:(.+)$/, async (ctx) => {
  const editId = ctx.match[1];
  pendingEdits.delete(editId);
  await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  await ctx.answerCallbackQuery({ text: "Отменено" });
  await ctx.reply("❌ Изменение отменено.");
});

bot.callbackQuery(/^undo_append:(.+)$/, async (ctx) => {
  const undoId = ctx.match[1];
  const item = pendingUndoAppends.get(undoId);
  if (!item || !ctx.from) {
    await ctx.answerCallbackQuery({ text: "Откат уже недоступен", show_alert: true });
    return;
  }

  await restoreShiftSnapshot(BigInt(ctx.from.id), item.shiftId, item.snapshot);
  pendingUndoAppends.delete(undoId);
  await ctx.editMessageText("↩️ Добавление отменено — смену вернул к прежним значениям.");
  await ctx.answerCallbackQuery({ text: "Отменено" });
});

bot.callbackQuery(/^del_shift:(.+)$/, async (ctx) => {
  if (!ctx.from) return;
  const shiftId = ctx.match[1];
  await deleteShift(BigInt(ctx.from.id), shiftId);
  await ctx.editMessageText("🗑 Смена удалена из статистики.");
  await ctx.answerCallbackQuery({ text: "Удалено" });
});

bot.callbackQuery("cancel_del_prompt", async (ctx) => {
  await ctx.editMessageText("❌ Удаление отменено.");
  await ctx.answerCallbackQuery({ text: "Отменено" });
});

bot.callbackQuery(/^save_adv:(.+)$/, async (ctx) => {
  const draftId = ctx.match[1];
  const draft = pendingAdvances.get(draftId);

  if (!draft || !ctx.from) {
    await ctx.answerCallbackQuery({ text: "Черновик устарел", show_alert: true });
    return;
  }

  const created = await createAdvance(BigInt(ctx.from.id), draft);
  pendingAdvances.delete(draftId);

  await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  await ctx.answerCallbackQuery({ text: "Аванс сохранён!" });
  const delKb = new InlineKeyboard().text("🗑 Удалить аванс", `del_adv:${created.id}`);
  await ctx.reply(`✅ Аванс ${fmt(draft.amount)} (за ${created.forMonth}) учтён в расчётке ЗП.`, {
    reply_markup: delKb,
  });
});

bot.callbackQuery(/^cancel_adv:(.+)$/, async (ctx) => {
  const draftId = ctx.match[1];
  pendingAdvances.delete(draftId);
  await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  await ctx.answerCallbackQuery({ text: "Отменено" });
  await ctx.reply("❌ Запись аванса отменена.");
});

bot.callbackQuery(/^del_adv:(.+)$/, async (ctx) => {
  if (!ctx.from) return;
  const advId = ctx.match[1];
  await deleteAdvance(BigInt(ctx.from.id), advId);
  await ctx.editMessageText("🗑 Аванс удалён.");
  await ctx.answerCallbackQuery({ text: "Удалено" });
});

bot.callbackQuery(/^crazy_paid:(\d{4}-\d{2}-\d{2})$/, async (ctx) => {
  if (!ctx.from) return;
  const weekStart = ctx.match[1];
  await setCrazyWeekPaid(BigInt(ctx.from.id), weekStart, true);
  await ctx.editMessageText(
    `✅ Выплата Крейзи за неделю с ${weekStart} отмечена как полученная!`
  );
  await ctx.answerCallbackQuery({ text: "Отмечено как получено ✓" });
});

bot.callbackQuery(/^admin_stats:(this_month|prev_month|this_week)$/, async (ctx) => {
  if (!ctx.from || !isAdminUser(ctx.from.id)) {
    await ctx.answerCallbackQuery({ text: "Нет доступа", show_alert: true });
    return;
  }
  const period = ctx.match[1] as "this_month" | "prev_month" | "this_week";
  const { text: reportText, kb } = await buildAdminReport(period);
  try {
    await ctx.editMessageText(reportText, {
      parse_mode: "Markdown",
      reply_markup: kb,
    });
  } catch {}
  await ctx.answerCallbackQuery();
});

// ===== FRIDAY CRAZY REMINDERS =====

async function checkFridayCrazyReminders() {
  try {
    const nowLocal = new Date(Date.now() + 10 * 3600 * 1000);
    const dayOfWeek = nowLocal.getUTCDay(); // 5 = пятница
    const hourLocal = nowLocal.getUTCHours();
    if (dayOfWeek !== 5 || hourLocal < 14) return;

    const friDate = new Date(
      Date.UTC(
        nowLocal.getUTCFullYear(),
        nowLocal.getUTCMonth(),
        nowLocal.getUTCDate()
      )
    );
    const mon = new Date(friDate.getTime() - 18 * 86400000);
    const sun = new Date(friDate.getTime() - 12 * 86400000);
    const weekStart = mon.toISOString().slice(0, 10);
    const weekEnd = sun.toISOString().slice(0, 10);

    const pending = await getPendingFridayCrazyReminders(weekStart, weekEnd);
    for (const item of pending) {
      const kb = new InlineKeyboard().text("✅ Получил", `crazy_paid:${weekStart}`);
      const text = [
        `🔥 *Сегодня пятница — выплата Крейзи!*`,
        `За неделю *${formatShortRuDate(weekStart)} – ${formatShortRuDate(weekEnd)}*: *${fmt(item.crazySum)}*`,
      ].join("\n");
      try {
        await bot.api.sendMessage(item.userId.toString(), text, {
          parse_mode: "Markdown",
          reply_markup: kb,
        });
        await markCrazyWeekNotified(item.userId, weekStart);
      } catch (err) {
        console.error("Failed to send Friday crazy reminder:", err);
      }
    }
  } catch (err) {
    console.error("Friday crazy reminder check error:", err);
  }
}

setTimeout(() => {
  checkFridayCrazyReminders();
}, 15_000);
setInterval(() => {
  checkFridayCrazyReminders();
}, 15 * 60 * 1000);

async function buildAdminAccessMenu() {
  const users = await getAllUsersForAccessControl();
  const lines = [
    `🚫 *Управление доступом*`,
    `Нажми на сотрудника, чтобы заблокировать или вернуть доступ:`,
    ``,
    `✅ — активен · 🚫 — заблокирован`,
  ];

  const kb = new InlineKeyboard();
  for (const u of users) {
    const isAdm = isAdminUser(Number(u.userId));
    const icon = isAdm ? "👑" : u.blocked ? "🚫" : "✅";
    const label = `${icon} ${u.displayName}`.slice(0, 48);
    kb.text(label, `admin_toggle_block:${u.userId}`).row();
  }
  kb.text("⬅️ Назад к отчёту", "admin_stats:this_month");

  return { text: lines.join("\n"), kb };
}

bot.callbackQuery("admin_access", async (ctx) => {
  if (!ctx.from || !isAdminUser(ctx.from.id)) {
    await ctx.answerCallbackQuery({ text: "Нет доступа", show_alert: true });
    return;
  }
  const { text, kb } = await buildAdminAccessMenu();
  try {
    await ctx.editMessageText(text, {
      parse_mode: "Markdown",
      reply_markup: kb,
    });
  } catch {}
  await ctx.answerCallbackQuery();
});

bot.callbackQuery(/^admin_toggle_block:(\d+)$/, async (ctx) => {
  if (!ctx.from || !isAdminUser(ctx.from.id)) {
    await ctx.answerCallbackQuery({ text: "Нет доступа", show_alert: true });
    return;
  }
  const targetIdStr = ctx.match[1];
  if (isAdminUser(Number(targetIdStr))) {
    await ctx.answerCallbackQuery({
      text: "Нельзя заблокировать администратора",
      show_alert: true,
    });
    return;
  }

  const targetId = BigInt(targetIdStr);
  const currentlyBlocked = await isUserBlocked(targetId);
  await setUserBlocked(targetId, !currentlyBlocked);

  const { text, kb } = await buildAdminAccessMenu();
  try {
    await ctx.editMessageText(text, {
      parse_mode: "Markdown",
      reply_markup: kb,
    });
  } catch {}
  await ctx.answerCallbackQuery({
    text: !currentlyBlocked ? "🚫 Пользователь заблокирован" : "✅ Доступ возвращён",
  });
});
