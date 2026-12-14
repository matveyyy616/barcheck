import { Bot, InlineKeyboard } from "grammy";
import { parseUserMessage } from "../ai/parser.js";
import {
  calculateShiftMoney,
  createAdvance,
  createShift,
  deleteAdvance,
  deleteShift,
  ensureUser,
  getStatsByRange,
  RATES,
  type AdvanceInput,
  type ShiftInput,
} from "../services/shiftService.js";

const token = process.env.BOT_TOKEN;
if (!token) {
  throw new Error("Не задан BOT_TOKEN в файле .env");
}

export const bot = new Bot(token);

// Временное хранилище черновиков смен и авансов перед нажатием «Сохранить»
const pendingShifts = new Map<string, ShiftInput>();
const pendingAdvances = new Map<string, AdvanceInput>();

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
  return { todayISO, dayOfWeekRu: days[local.getUTCDay()] };
}

function fmt(n: number) {
  return n.toLocaleString("ru-RU") + " ₽";
}

bot.command("start", async (ctx) => {
  if (!ctx.from) return;
  await ensureUser(BigInt(ctx.from.id));

  const webAppUrl = process.env.WEBAPP_URL;
  const kb = new InlineKeyboard();
  if (webAppUrl && webAppUrl.startsWith("https://")) {
    kb.webApp("📊 Открыть статистику", webAppUrl);
  }

  await ctx.reply(
    `Привет! Я **БарЧек AI** — твой личный учёт смен.

` +
      `Просто пиши мне в чат после смены, например:
` +
      `• _«с 7 вечера до 6 утра 7 выпить и 1200 чай»_
` +
      `• _«8 часов, 1 выкуп, 2 номера, штраф 500 бой»_
` +
      `• _«взял аванс 10000»_

` +
      `Или спрашивай статистику:
` +
      `• _«сколько выпить было в прошлую субботу?»_`,
    { parse_mode: "Markdown", reply_markup: kb }
  );
});

bot.on("message:text", async (ctx) => {
  if (!ctx.from) return;
  const userId = BigInt(ctx.from.id);
  const text = ctx.message.text.trim();
  const { todayISO, dayOfWeekRu } = getTodayInfo();

  try {
    const result = await parseUserMessage(text, todayISO, dayOfWeekRu);

    if (result.intent === "ADD_ADVANCE") {
      if (!result.is_complete || !result.advance_amount || result.advance_amount <= 0) {
        await ctx.reply(
          result.clarifying_question ||
            "Не понял сумму аванса. Напиши, например: «взял аванс 10000»."
        );
        return;
      }

      const advDate = result.advance_date || todayISO;
      const draft: AdvanceInput = {
        advanceDate: advDate,
        forMonth: result.advance_for_month || advDate.slice(0, 7),
        amount: Math.round(result.advance_amount),
        note: result.advance_note ?? null,
      };

      const draftId = `${ctx.from.id}_${Date.now()}`;
      pendingAdvances.set(draftId, draft);

      const lines = [
        `💸 *Проверь аванс (${draft.advanceDate}):*`,
        `• Сумма: *${fmt(draft.amount)}*`,
        `• В счёт месяца: *${draft.forMonth}*`,
      ];
      if (draft.note) {
        lines.push(`• Комментарий: ${draft.note}`);
      }

      const kb = new InlineKeyboard()
        .text("✅ Сохранить", `save_adv:${draftId}`)
        .text("❌ Отмена", `cancel_adv:${draftId}`);

      await ctx.reply(lines.join("\n"), {
        parse_mode: "Markdown",
        reply_markup: kb,
      });
      return;
    }

    if (result.intent === "ADD_SHIFT") {
      if (!result.is_complete || !result.hours || result.hours <= 0) {
        await ctx.reply(
          result.clarifying_question ||
            "Не понял, сколько часов ты отработал. Напиши время или количество часов."
        );
        return;
      }

      const draft: ShiftInput = {
        shiftDate: result.shift_date || todayISO,
        startTime: result.start_time ?? null,
        endTime: result.end_time ?? null,
        hours: result.hours,
        drinkCount: result.drink_count ?? 0,
        buyoutCount: result.buyout_count ?? 0,
        phoneCount: result.phone_count ?? 0,
        tips: result.tips ?? 0,
        penalty: result.penalty ?? 0,
        penaltyReason: result.penalty_reason ?? null,
        rawText: text,
      };

      const money = calculateShiftMoney(draft);
      const draftId = `${ctx.from.id}_${Date.now()}`;
      pendingShifts.set(draftId, draft);

      const lines = [
        `📋 *Проверь смену за ${draft.shiftDate}:*`,
        `• Ставка: ${draft.hours} ч × ${RATES.HOURLY} ₽ = *${fmt(money.rateEarned)}*` +
          (draft.startTime && draft.endTime
            ? ` (${draft.startTime}–${draft.endTime})`
            : ""),
      ];

      if (draft.drinkCount)
        lines.push(
          `• Выпить: ${draft.drinkCount} шт. × ${RATES.DRINK} ₽ = *${fmt(draft.drinkCount * RATES.DRINK)}*`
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
            (draft.penaltyReason ? ` (${draft.penaltyReason})` : "")
        );

      lines.push(`——————————`);
      lines.push(`💰 *Итого за смену: ${fmt(money.totalEarned)}*`);

      const kb = new InlineKeyboard()
        .text("✅ Сохранить", `save:${draftId}`)
        .text("❌ Отмена", `cancel:${draftId}`);

      await ctx.reply(lines.join("\n"), {
        parse_mode: "Markdown",
        reply_markup: kb,
      });
      return;
    }

    if (result.intent === "QUERY_STATS") {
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

    await ctx.reply(
      result.reply ||
        "Напиши мне данные о смене (например: «8 часов, 5 выпить, 1000 чай»), аванс («аванс 10000») или спроси статистику."
    );
  } catch (err) {
    console.error("AI/Bot error:", err);
    await ctx.reply(
      "Произошла ошибка при разборе сообщения. Проверь GEMINI_API_KEY или попробуй ещё раз."
    );
  }
});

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

bot.callbackQuery(/^cancel:(.+)$/, async (ctx) => {
  const draftId = ctx.match[1];
  pendingShifts.delete(draftId);
  await ctx.editMessageReplyMarkup({ reply_markup: undefined });
  await ctx.answerCallbackQuery({ text: "Отменено" });
  await ctx.reply("❌ Запись отменена.");
});

bot.callbackQuery(/^del_shift:(.+)$/, async (ctx) => {
  if (!ctx.from) return;
  const shiftId = ctx.match[1];
  await deleteShift(BigInt(ctx.from.id), shiftId);
  await ctx.editMessageText("🗑 Смена удалена из статистики.");
  await ctx.answerCallbackQuery({ text: "Удалено" });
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
