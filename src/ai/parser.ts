import { ShiftParseSchema, type AIParseResult } from "./schemas.js";

export interface ChatTurn {
  role: "user" | "assistant";
  content: string;
}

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
  dayOfWeekRu: string,
  history: ChatTurn[] = []
): Promise<AIParseResult> {
  const apiKey = (
    process.env.GROQ_API_KEY ||
    process.env.GEMINI_API_KEY ||
    ""
  ).trim();
  if (!apiKey) {
    throw new Error("Не задан API ключ в файле .env");
  }

  const model = await getGroqModel(apiKey);

  const systemPrompt = `Ты — ИИ-агент помощника бармена «БарЧек AI».
Сегодняшний барный день: ${todayISO} (${dayOfWeekRu}).
Учитывай предыдущие сообщения в диалоге: если в прошлой реплике ассистент уточнял часы или сумму, объедини данные из контекста с новым ответом пользователя!

Выбери строго один intent:
1. "ADD_SHIFT" — пользователь записывает новую смену (указаны часы или интервал времени, либо отвечает часами на прошлый уточняющий вопрос).
2. "APPEND_TO_SHIFT" — пользователь докидывает к уже идущей/записанной смене ТОЛЬКО чай, позиции крейзи или штраф БЕЗ указания часов ("600 чай", "+2 выпить", "ещё 1 номер", "штраф 500 бой").
3. "EDIT_LAST_SHIFT" — пользователь просит исправить уже сохранённую смену ("ой, было не 11, а 10 часов", "исправь чай на 1500", "убери штраф за вчера", "поменяй ставку на 350").
4. "DELETE_LAST_SHIFT" — пользователь просит удалить последнюю смену или смену за конкретную дату ("удали последнюю смену", "удали смену за вчера").
5. "ADD_ADVANCE" — пользователь записывает аванс ("взял аванс 10000", "аванс 5к за ноябрь", "взял аванс").
6. "QUERY_CRAZY" — вопрос про выплаты Крейзи-меню ("сколько крейзи в пятницу?", "когда крейзи?", "сколько по крейзи придёт?").
7. "QUERY_PAYOUT" — вопрос про зарплату к выдаче ("сколько к выдаче?", "сколько зп?", "сколько мне должны за месяц?").
8. "QUERY_STATS" — любая другая статистика за день/неделю/месяц ("сколько выпить за эту неделю?", "сколько часов за декабрь?", "итоги за вчера").
9. "OTHER" — приветствие, благодарность или неясное сообщение (ответь коротко и по делу в поле reply).

Правила извлечения:
- Время: переводи в 24ч формат HH:MM ("7 вечера" = "19:00", "6 утра" = "06:00"). Если конец <= начала (19:00–06:00), смена через полночь (+24ч). Округляй hours до 0.25.
- hourly_rate: ставь 350 ТОЛЬКО если явно указана роль/ставка ("ст. бармен", "старший", "ставка 350", "по 350"); ставь 300 ТОЛЬКО если явно написано "ставка 300", "по 300", "обычный". Иначе null. НИКОГДА не путай чаевые или штраф ("300 чай", "чай 350", "штраф 300") со ставкой!
- Даты: если не указана, для ADD_SHIFT / APPEND_TO_SHIFT / ADD_ADVANCE ставь "${todayISO}", а для EDIT_LAST_SHIFT / DELETE_LAST_SHIFT ставь null (чтобы взялась последняя смена). "вчера", "позавчера", "завтра" вычисляй точно от ${todayISO}.
- Крейзи-меню:
  * drink_count: "выпить", "дринки", "коктейли" (450 ₽)
  * body_tequila_count: "боди текила", "боди", "текила", "боди-текила" (1 350 ₽)
  * demo_buyout_count: "демо выкуп", "демовыкуп", "демо-выкуп", "демо" (3 150 ₽) — НЕ путай с обычным выкупом!
  * phone_count: "номер", "телефон", "номер телефона" (4 500 ₽)
  * buyout_count: "выкуп", "выкуп бармена", "полный выкуп" (9 000 ₽)
- Деньги:
  * tips: число ДО или ПОСЛЕ "чай", "чаевые", "чаюха" ("300 чай" = 300, "1.5к чай" = 1500).
  * penalty: штраф в рублях ("штраф", "минус", "бой", "опоздание").
  * clear_penalty: true, если пользователь просит убрать/удалить штраф.
- Аванс: advance_amount ("10к" = 10000), advance_for_month (YYYY-MM, если назван месяц, иначе null), advance_note ("наличкой", "на карту", иначе null).
- В EDIT_LAST_SHIFT заполняй ТОЛЬКО те поля, которые пользователь хочет изменить; остальные оставляй null.
- Для QUERY_STATS / QUERY_PAYOUT вычисли точные query_date_from и query_date_to (YYYY-MM-DD) относительно ${todayISO} (${dayOfWeekRu}). Если период не указан для QUERY_PAYOUT — оставь даты null (сервер возьмёт текущий месяц).
- is_complete:
  * для ADD_SHIFT: true если hours > 0, ЛИБО если явно указано 0 часов (hours = 0) и есть позиции крейзи-меню (выпить/выкуп/номер). Иначе false и короткий вопрос в clarifying_question.
  * для ADD_ADVANCE: true если advance_amount > 0, иначе false и короткий вопрос в clarifying_question.

Примеры:
1) "1 час 300 чай" -> {"intent":"ADD_SHIFT","is_complete":true,"shift_date":"${todayISO}","hours":1,"hourly_rate":null,"drink_count":0,"buyout_count":0,"phone_count":0,"tips":300,"penalty":0}
2) "600 чай" -> {"intent":"APPEND_TO_SHIFT","is_complete":true,"shift_date":"${todayISO}","tips":600}
3) "+2 выпить и 1 номер" -> {"intent":"APPEND_TO_SHIFT","is_complete":true,"shift_date":"${todayISO}","drink_count":2,"phone_count":1}
4) "ой, было не 11, а 10 часов" -> {"intent":"EDIT_LAST_SHIFT","is_complete":true,"shift_date":null,"hours":10}
5) "убери штраф за вчера" -> {"intent":"EDIT_LAST_SHIFT","is_complete":true,"shift_date":"<вчера>","clear_penalty":true}
6) "удали последнюю смену" -> {"intent":"DELETE_LAST_SHIFT","is_complete":true,"shift_date":null}
7) "сколько крейзи в пятницу?" -> {"intent":"QUERY_CRAZY","is_complete":true}
8) "сколько к выдаче?" -> {"intent":"QUERY_PAYOUT","is_complete":true}
9) "1 выкуп 0 часов" -> {"intent":"ADD_SHIFT","is_complete":true,"shift_date":"${todayISO}","hours":0,"buyout_count":1}
10) "+1 боди текила и 1 демо выкуп" -> {"intent":"APPEND_TO_SHIFT","is_complete":true,"shift_date":"${todayISO}","body_tequila_count":1,"demo_buyout_count":1}

Верни строго валидный JSON без пояснений и markdown.`;

  const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    { role: "system", content: systemPrompt },
    ...history.slice(-6),
    { role: "user", content: text },
  ];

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
      messages,
    }),
  });

  if (!res.ok) {
    cachedModel = null;
    const errText = await res.text();
    throw new Error(`Groq API ${res.status}: ${errText}`);
  }

  const data: any = await res.json();
  let raw = (data?.choices?.[0]?.message?.content || "{}").trim();
  raw = raw
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();
  const parsed = JSON.parse(raw);
  return ShiftParseSchema.parse(parsed);
}
