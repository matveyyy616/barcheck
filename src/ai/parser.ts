import { ShiftParseSchema, type AIParseResult } from "./schemas.js";

let cachedModel: string | null = null;

async function getGroqModel(apiKey: string): Promise<string> {
  if (cachedModel) return cachedModel;

  try {
    const res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (res.ok) {
      const data: any = await res.json();
      const ids: string[] = (data?.data || [])
        .map((m: any) => String(m.id || ""))
        .filter(
          (id: string) =>
            id &&
            !/whisper|tts|guard|embed|moderation|playai|orpheus|allam/i.test(id)
        );

      const preferred = [
        "llama-3.3-70b-versatile",
        "meta-llama/llama-4-scout-17b-16e-instruct",
        "meta-llama/llama-4-maverick-17b-128e-instruct",
        "llama-3.1-8b-instant",
        "openai/gpt-oss-120b",
        "openai/gpt-oss-20b",
        "qwen/qwen3-32b",
      ];

      for (const p of preferred) {
        if (ids.includes(p)) {
          cachedModel = p;
          console.log(`🧠 Выбрана модель Groq: ${cachedModel}`);
          return cachedModel;
        }
      }

      if (ids.length > 0) {
        cachedModel = ids[0];
        console.log(`🧠 Выбрана модель Groq: ${cachedModel}`);
        return cachedModel;
      }
    }
  } catch (e) {
    console.warn("Не удалось получить список моделей Groq:", e);
  }

  return "llama-3.1-8b-instant";
}

export async function parseUserMessage(
  text: string,
  todayISO: string,
  dayOfWeekRu: string
): Promise<AIParseResult> {
  const apiKey = (process.env.GROQ_API_KEY || process.env.GEMINI_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("Не задан API ключ в файле .env");
  }

  const model = await getGroqModel(apiKey);

  const systemPrompt = `Ты — умный помощник-парсер смен бармена.
Сегодняшняя дата: ${todayISO} (${dayOfWeekRu}).

Определи намерение пользователя (intent):
1. "ADD_SHIFT" — пользователь записывает отработанную смену (часы, время, выпить, выкуп, номер, чай, штрафы).
2. "ADD_ADVANCE" — пользователь записывает взятый аванс ("взял аванс 15000", "аванс 10к", "дали аванс 5000 наличкой").
3. "QUERY_STATS" — пользователь спрашивает статистику за день/период ("сколько выпить было в прошлую субботу", "сколько заработал за месяц", "сколько к выдаче").
4. "OTHER" — приветствие или обычный вопрос не по смене.

Правила для ADD_ADVANCE:
- advance_amount: сумма аванса в рублях ("10к" = 10000, "15.5к" = 15500).
- advance_date: дата получения YYYY-MM-DD (если не указана, ставь "${todayISO}"; если "вчера" — вычисли вчерашнюю дату).
- advance_for_month: месяц в формате YYYY-MM, за который взят аванс (например, "за декабрь" -> "2026-12", "за прошлый месяц" -> вычисли прошлый месяц от ${todayISO}). Если месяц не указан, ставь null.
- advance_note: короткий комментарий, если указан ("наличкой", "на карту" и т.п.), иначе null.
- is_complete = true, если advance_amount > 0. Если суммы нет, is_complete = false и спроси сумму в clarifying_question.

Правила для ADD_SHIFT:
- Переводи разговорное время в 24ч формат HH:MM ("7 вечера" = "19:00", "6 утра" = "06:00").
- Если время окончания <= времени начала (например, 19:00 и 06:00), смена перешла через полночь (+24ч к длительности).
- Округляй hours до 0.25.
- hourly_rate: ставь 350 ТОЛЬКО если явно указана роль/ставка ("ст. бармен", "старший", "ставка 350", "по 350"); ставь 300 ТОЛЬКО если явно написано "ставка 300", "по 300" или "обычный". В остальных случаях ставь null. НИКОГДА не путай чаевые или штраф (например, "300 чай", "чай 350", "штраф 300") со ставкой hourly_rate!
- Если дата не указана, ставь "${todayISO}". Если "вчера" — вычисли вчерашнюю дату YYYY-MM-DD.
- Позиции крейзи-меню:
  * drink_count: "выпить", "дринки", "коктейли"
  * buyout_count: "выкуп", "выкуп бармена"
  * phone_count: "номер", "телефон", "номер телефона"
- Деньги:
  * tips: чаевые в рублях — число ДО или ПОСЛЕ слов "чай", "чаевые", "чаюха" ("300 чай" = 300, "чай 1500" = 1500, "1.5к чай" = 1500).
  * penalty: штраф в рублях ("штраф", "минус", "бой", "опоздание").
- is_complete = true, если hours > 0. Если часов нет, is_complete = false и напиши короткий вопрос в clarifying_question.

Примеры:
Вход: "1 час 300 чай"
Выход: {"intent":"ADD_SHIFT","is_complete":true,"shift_date":"${todayISO}","hours":1,"hourly_rate":null,"drink_count":0,"buyout_count":0,"phone_count":0,"tips":300,"penalty":0}
Вход: "600 чай"
Выход: {"intent":"ADD_SHIFT","is_complete":false,"shift_date":"${todayISO}","hours":null,"hourly_rate":null,"drink_count":0,"buyout_count":0,"phone_count":0,"tips":600,"penalty":0,"clarifying_question":"Сколько часов ты отработал?"}

Правила для QUERY_STATS:
- Вычисли точные даты query_date_from и query_date_to в формате YYYY-MM-DD относительно сегодня (${todayISO}, ${dayOfWeekRu}).
- Выбери query_metric: "all", "drink_count", "buyout_count", "phone_count", "tips", "penalty", "hours", "total_earned".

Верни строго валидный JSON с нужными полями (без лишнего текста).`;

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: text },
      ],
    }),
  });

  if (!res.ok) {
    cachedModel = null;
    const errText = await res.text();
    throw new Error(`Groq API ${res.status}: ${errText}`);
  }

  const data: any = await res.json();
  let raw = (data?.choices?.[0]?.message?.content || "{}").trim();
  raw = raw.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```$/i, "").trim();
  const parsed = JSON.parse(raw);
  return ShiftParseSchema.parse(parsed);
}
