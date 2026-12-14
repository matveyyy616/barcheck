import { z } from "zod";

export const ShiftParseSchema = z.object({
  intent: z.enum(["ADD_SHIFT", "ADD_ADVANCE", "QUERY_STATS", "OTHER"]),
  // Поля для ADD_SHIFT
  is_complete: z.boolean().optional(),
  clarifying_question: z.string().nullable().optional(),
  shift_date: z.string().nullable().optional(),
  start_time: z.string().nullable().optional(),
  end_time: z.string().nullable().optional(),
  hours: z.number().optional(),
  drink_count: z.number().int().optional(),
  buyout_count: z.number().int().optional(),
  phone_count: z.number().int().optional(),
  tips: z.number().optional(),
  penalty: z.number().optional(),
  penalty_reason: z.string().nullable().optional(),
  // Поля для ADD_ADVANCE
  advance_amount: z.number().optional(),
  advance_date: z.string().nullable().optional(),
  advance_for_month: z.string().nullable().optional(),
  advance_note: z.string().nullable().optional(),
  // Поля для QUERY_STATS
  query_date_from: z.string().nullable().optional(),
  query_date_to: z.string().nullable().optional(),
  query_metric: z
    .enum([
      "all",
      "drink_count",
      "buyout_count",
      "phone_count",
      "tips",
      "penalty",
      "hours",
      "total_earned",
    ])
    .optional(),
  // Ответ для OTHER
  reply: z.string().nullable().optional(),
});

export type AIParseResult = z.infer<typeof ShiftParseSchema>;
