import { z } from "zod";

const optNum = z.preprocess(
  (v) => {
    if (v === null || v === undefined || v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  },
  z.number().optional()
);

const optInt = z.preprocess(
  (v) => {
    if (v === null || v === undefined || v === "") return undefined;
    const n = Number(v);
    return Number.isFinite(n) ? Math.round(n) : undefined;
  },
  z.number().int().optional()
);

export const ShiftParseSchema = z.object({
  intent: z.enum([
    "ADD_SHIFT",
    "APPEND_TO_SHIFT",
    "EDIT_LAST_SHIFT",
    "DELETE_LAST_SHIFT",
    "ADD_ADVANCE",
    "QUERY_STATS",
    "QUERY_CRAZY",
    "QUERY_PAYOUT",
    "OTHER",
  ]),
  is_complete: z.boolean().nullable().optional(),
  clarifying_question: z.string().nullable().optional(),
  // Поля для смен (ADD_SHIFT, APPEND_TO_SHIFT, EDIT_LAST_SHIFT, DELETE_LAST_SHIFT)
  shift_date: z.string().nullable().optional(),
  start_time: z.string().nullable().optional(),
  end_time: z.string().nullable().optional(),
  hours: optNum,
  hourly_rate: optInt,
  drink_count: optInt,
  body_tequila_count: optInt,
  demo_buyout_count: optInt,
  buyout_count: optInt,
  phone_count: optInt,
  tips: optNum,
  penalty: optNum,
  penalty_reason: z.string().nullable().optional(),
  clear_penalty: z.boolean().nullable().optional(),
  // Поля для ADD_ADVANCE
  advance_amount: optNum,
  advance_date: z.string().nullable().optional(),
  advance_for_month: z.string().nullable().optional(),
  advance_note: z.string().nullable().optional(),
  // Поля для QUERY_STATS / QUERY_PAYOUT
  query_date_from: z.string().nullable().optional(),
  query_date_to: z.string().nullable().optional(),
  query_metric: z
    .enum([
      "all",
      "drink_count",
      "body_tequila_count",
      "demo_buyout_count",
      "buyout_count",
      "phone_count",
      "tips",
      "penalty",
      "hours",
      "total_earned",
    ])
    .nullable()
    .optional(),
  // Ответ для OTHER
  reply: z.string().nullable().optional(),
});

export type AIParseResult = z.infer<typeof ShiftParseSchema>;
