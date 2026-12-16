import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient();

export const RATES = {
  HOURLY: 300,
  DRINK: 450,
  BUYOUT: 9000,
  PHONE: 4500,
} as const;

export interface ShiftInput {
  shiftDate: string;
  startTime?: string | null;
  endTime?: string | null;
  hours: number;
  hourlyRate?: number;
  drinkCount?: number;
  buyoutCount?: number;
  phoneCount?: number;
  tips?: number;
  penalty?: number;
  penaltyReason?: string | null;
  rawText?: string | null;
}

export interface AdvanceInput {
  advanceDate: string;
  forMonth?: string | null;
  amount: number;
  note?: string | null;
}

export interface AdvanceRecord {
  id: string;
  userId: string;
  advanceDate: string;
  forMonth: string;
  amount: number;
  note: string | null;
  createdAt: Date;
}

let advanceTableReady = false;

export async function ensureAdvancesTable() {
  if (advanceTableReady) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "Advance" (
      "id" TEXT PRIMARY KEY,
      "userId" BIGINT NOT NULL,
      "advanceDate" TEXT NOT NULL,
      "forMonth" TEXT,
      "amount" INTEGER NOT NULL,
      "note" TEXT,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "Advance" ADD COLUMN IF NOT EXISTS "forMonth" TEXT
  `);
  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS "Advance_userId_advanceDate_idx"
    ON "Advance"("userId", "advanceDate")
  `);
  advanceTableReady = true;
}

let crazyTableReady = false;

export async function ensureCrazyPayoutsTable() {
  if (crazyTableReady) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "CrazyPayout" (
      "userId" BIGINT NOT NULL,
      "weekStart" TEXT NOT NULL,
      "paid" BOOLEAN NOT NULL DEFAULT FALSE,
      "notified" BOOLEAN NOT NULL DEFAULT FALSE,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY ("userId", "weekStart")
    )
  `);
  crazyTableReady = true;
}

export async function getCrazyPaidWeeks(userId: bigint): Promise<string[]> {
  await ensureCrazyPayoutsTable();
  const rows: any[] = await prisma.$queryRaw`
    SELECT "weekStart"
    FROM "CrazyPayout"
    WHERE "userId" = ${userId} AND "paid" = TRUE
  `;
  return rows.map((r) => String(r.weekStart));
}

export async function setCrazyWeekPaid(
  userId: bigint,
  weekStart: string,
  paid: boolean
) {
  await ensureUser(userId);
  await ensureCrazyPayoutsTable();
  await prisma.$executeRaw`
    INSERT INTO "CrazyPayout" ("userId", "weekStart", "paid", "updatedAt")
    VALUES (${userId}, ${weekStart}, ${paid}, CURRENT_TIMESTAMP)
    ON CONFLICT ("userId", "weekStart")
    DO UPDATE SET "paid" = ${paid}, "updatedAt" = CURRENT_TIMESTAMP
  `;
}

export async function markCrazyWeekNotified(userId: bigint, weekStart: string) {
  await ensureCrazyPayoutsTable();
  await prisma.$executeRaw`
    INSERT INTO "CrazyPayout" ("userId", "weekStart", "paid", "notified", "updatedAt")
    VALUES (${userId}, ${weekStart}, FALSE, TRUE, CURRENT_TIMESTAMP)
    ON CONFLICT ("userId", "weekStart")
    DO UPDATE SET "notified" = TRUE, "updatedAt" = CURRENT_TIMESTAMP
  `;
}

export async function getPendingFridayCrazyReminders(
  weekStart: string,
  weekEnd: string
): Promise<Array<{ userId: bigint; crazySum: number }>> {
  await ensureCrazyPayoutsTable();
  const rows: any[] = await prisma.$queryRaw`
    SELECT s."userId", SUM(s."crazyEarned")::int AS "crazySum"
    FROM "Shift" s
    LEFT JOIN "CrazyPayout" cp
      ON cp."userId" = s."userId" AND cp."weekStart" = ${weekStart}
    WHERE s."shiftDate" >= ${weekStart}
      AND s."shiftDate" <= ${weekEnd}
      AND COALESCE(cp."paid", FALSE) = FALSE
      AND COALESCE(cp."notified", FALSE) = FALSE
    GROUP BY s."userId"
    HAVING SUM(s."crazyEarned") > 0
  `;
  return rows.map((r) => ({
    userId: BigInt(r.userId),
    crazySum: Number(r.crazySum) || 0,
  }));
}

export function calculateShiftMoney(
  input: ShiftInput,
  defaultHourlyRate: number = RATES.HOURLY
) {
  const hours = Number(input.hours) || 0;
  const hourlyRate = Number(input.hourlyRate) || defaultHourlyRate;
  const drinkCount = Number(input.drinkCount) || 0;
  const buyoutCount = Number(input.buyoutCount) || 0;
  const phoneCount = Number(input.phoneCount) || 0;
  const tips = Number(input.tips) || 0;
  const penalty = Number(input.penalty) || 0;

  const rateEarned = Math.round(hours * hourlyRate);
  const crazyEarned =
    drinkCount * RATES.DRINK +
    buyoutCount * RATES.BUYOUT +
    phoneCount * RATES.PHONE;
  const totalEarned = rateEarned + crazyEarned + tips - penalty;

  return { rateEarned, crazyEarned, totalEarned };
}

export async function ensureUser(telegramId: bigint) {
  return prisma.user.upsert({
    where: { id: telegramId },
    update: {},
    create: {
      id: telegramId,
      hourlyRate: RATES.HOURLY,
      drinkPrice: RATES.DRINK,
      buyoutPrice: RATES.BUYOUT,
      phonePrice: RATES.PHONE,
    },
  });
}

export async function updateUserHourlyRate(
  telegramId: bigint,
  hourlyRate: number,
  scope: "new" | "month" | "all" = "new",
  month?: string | null
): Promise<{ hourlyRate: number; updatedCount: number }> {
  const rate = hourlyRate === 350 ? 350 : 300;
  return prisma.$transaction(async (tx) => {
    await tx.user.upsert({
      where: { id: telegramId },
      update: { hourlyRate: rate },
      create: {
        id: telegramId,
        hourlyRate: rate,
        drinkPrice: RATES.DRINK,
        buyoutPrice: RATES.BUYOUT,
        phonePrice: RATES.PHONE,
      },
    });

    let updatedCount = 0;
    if (scope === "month" && month && /^\d{4}-\d{2}$/.test(month)) {
      const prefix = `${month}%`;
      updatedCount = await tx.$executeRaw`
        UPDATE "Shift"
        SET "rateEarned" = ROUND("hours" * ${rate})::int,
            "totalEarned" = ROUND("hours" * ${rate})::int + "crazyEarned" + "tips" - "penalty"
        WHERE "userId" = ${telegramId} AND "shiftDate" LIKE ${prefix}
      `;
    } else if (scope === "all") {
      updatedCount = await tx.$executeRaw`
        UPDATE "Shift"
        SET "rateEarned" = ROUND("hours" * ${rate})::int,
            "totalEarned" = ROUND("hours" * ${rate})::int + "crazyEarned" + "tips" - "penalty"
        WHERE "userId" = ${telegramId}
      `;
    }

    return { hourlyRate: rate, updatedCount: Number(updatedCount) || 0 };
  });
}

export async function createShift(userId: bigint, input: ShiftInput) {
  const user = await ensureUser(userId);
  const money = calculateShiftMoney(input, user.hourlyRate || RATES.HOURLY);

  return prisma.shift.create({
    data: {
      userId,
      shiftDate: input.shiftDate,
      startTime: input.startTime ?? null,
      endTime: input.endTime ?? null,
      hours: input.hours,
      rateEarned: money.rateEarned,
      drinkCount: input.drinkCount ?? 0,
      buyoutCount: input.buyoutCount ?? 0,
      phoneCount: input.phoneCount ?? 0,
      crazyEarned: money.crazyEarned,
      tips: input.tips ?? 0,
      penalty: input.penalty ?? 0,
      penaltyReason: input.penaltyReason ?? null,
      totalEarned: money.totalEarned,
      rawText: input.rawText ?? null,
    },
  });
}

export async function createAdvance(
  userId: bigint,
  input: AdvanceInput
): Promise<AdvanceRecord> {
  await ensureUser(userId);
  await ensureAdvancesTable();
  const id = crypto.randomUUID();
  const amount = Math.round(Number(input.amount) || 0);
  const note = input.note ? String(input.note).trim() || null : null;
  const forMonth =
    input.forMonth && /^\d{4}-\d{2}$/.test(input.forMonth)
      ? input.forMonth
      : input.advanceDate.slice(0, 7);

  await prisma.$executeRaw`
    INSERT INTO "Advance" ("id", "userId", "advanceDate", "forMonth", "amount", "note")
    VALUES (${id}, ${userId}, ${input.advanceDate}, ${forMonth}, ${amount}, ${note})
  `;

  return {
    id,
    userId: userId.toString(),
    advanceDate: input.advanceDate,
    forMonth,
    amount,
    note,
    createdAt: new Date(),
  };
}

export async function getAdvancesByRange(
  userId: bigint,
  dateFrom?: string,
  dateTo?: string
): Promise<AdvanceRecord[]> {
  await ensureAdvancesTable();
  let rows: any[];
  if (dateFrom && dateTo) {
    const isMonthRange =
      dateFrom.endsWith("-01") &&
      (dateTo.endsWith("-28") ||
        dateTo.endsWith("-29") ||
        dateTo.endsWith("-30") ||
        dateTo.endsWith("-31"));
    if (isMonthRange) {
      const mFrom = dateFrom.slice(0, 7);
      const mTo = dateTo.slice(0, 7);
      rows = await prisma.$queryRaw`
        SELECT "id", "userId", "advanceDate", "forMonth", "amount", "note", "createdAt"
        FROM "Advance"
        WHERE "userId" = ${userId}
          AND COALESCE("forMonth", LEFT("advanceDate", 7)) >= ${mFrom}
          AND COALESCE("forMonth", LEFT("advanceDate", 7)) <= ${mTo}
        ORDER BY "advanceDate" DESC, "createdAt" DESC
      `;
    } else {
      rows = await prisma.$queryRaw`
        SELECT "id", "userId", "advanceDate", "forMonth", "amount", "note", "createdAt"
        FROM "Advance"
        WHERE "userId" = ${userId} AND "advanceDate" >= ${dateFrom} AND "advanceDate" <= ${dateTo}
        ORDER BY "advanceDate" DESC, "createdAt" DESC
      `;
    }
  } else if (dateFrom) {
    rows = await prisma.$queryRaw`
      SELECT "id", "userId", "advanceDate", "forMonth", "amount", "note", "createdAt"
      FROM "Advance"
      WHERE "userId" = ${userId} AND "advanceDate" >= ${dateFrom}
      ORDER BY "advanceDate" DESC, "createdAt" DESC
    `;
  } else if (dateTo) {
    rows = await prisma.$queryRaw`
      SELECT "id", "userId", "advanceDate", "forMonth", "amount", "note", "createdAt"
      FROM "Advance"
      WHERE "userId" = ${userId} AND "advanceDate" <= ${dateTo}
      ORDER BY "advanceDate" DESC, "createdAt" DESC
    `;
  } else {
    rows = await prisma.$queryRaw`
      SELECT "id", "userId", "advanceDate", "forMonth", "amount", "note", "createdAt"
      FROM "Advance"
      WHERE "userId" = ${userId}
      ORDER BY "advanceDate" DESC, "createdAt" DESC
    `;
  }

  return rows.map((r) => {
    const advDate = String(r.advanceDate);
    return {
      id: String(r.id),
      userId: String(r.userId),
      advanceDate: advDate,
      forMonth: r.forMonth ? String(r.forMonth) : advDate.slice(0, 7),
      amount: Number(r.amount) || 0,
      note: r.note ? String(r.note) : null,
      createdAt: r.createdAt,
    };
  });
}

export async function deleteAdvance(userId: bigint, advanceId: string) {
  await ensureAdvancesTable();
  await prisma.$executeRaw`
    DELETE FROM "Advance"
    WHERE "id" = ${advanceId} AND "userId" = ${userId}
  `;
}

export async function getStatsByRange(
  userId: bigint,
  dateFrom?: string,
  dateTo?: string
) {
  const where: any = { userId };
  if (dateFrom || dateTo) {
    where.shiftDate = {};
    if (dateFrom) where.shiftDate.gte = dateFrom;
    if (dateTo) where.shiftDate.lte = dateTo;
  }

  const [user, shifts, advances, crazyPaidWeeks] = await Promise.all([
    ensureUser(userId),
    prisma.shift.findMany({
      where,
      orderBy: [{ shiftDate: "desc" }, { createdAt: "desc" }],
    }),
    getAdvancesByRange(userId, dateFrom, dateTo),
    getCrazyPaidWeeks(userId),
  ]);

  const totals = shifts.reduce(
    (acc, s) => {
      acc.shiftsCount += 1;
      acc.hours += s.hours;
      acc.rateEarned += s.rateEarned;
      acc.drinkCount += s.drinkCount;
      acc.buyoutCount += s.buyoutCount;
      acc.phoneCount += s.phoneCount;
      acc.crazyEarned += s.crazyEarned;
      acc.tips += s.tips;
      acc.penalty += s.penalty;
      acc.totalEarned += s.totalEarned;
      return acc;
    },
    {
      shiftsCount: 0,
      hours: 0,
      rateEarned: 0,
      drinkCount: 0,
      buyoutCount: 0,
      phoneCount: 0,
      crazyEarned: 0,
      tips: 0,
      penalty: 0,
      totalEarned: 0,
    }
  );

  const advancesTotal = advances.reduce((sum, a) => sum + a.amount, 0);
  const salaryAccrued = totals.rateEarned - totals.penalty;
  const salaryRemaining = salaryAccrued - advancesTotal;

  const realHourlyRate =
    totals.hours > 0 ? Math.round(totals.totalEarned / totals.hours) : 0;

  return {
    totals: {
      ...totals,
      drinkEarned: totals.drinkCount * RATES.DRINK,
      buyoutEarned: totals.buyoutCount * RATES.BUYOUT,
      phoneEarned: totals.phoneCount * RATES.PHONE,
      realHourlyRate,
      advancesTotal,
      salaryAccrued,
      salaryRemaining,
    },
    shifts: shifts.map((s) => ({
      ...s,
      userId: s.userId.toString(),
    })),
    advances,
    crazyPaidWeeks,
    user: {
      hourlyRate: user.hourlyRate || RATES.HOURLY,
    },
  };
}

export async function updateShift(
  userId: bigint,
  shiftId: string,
  input: ShiftInput
) {
  const user = await ensureUser(userId);
  const money = calculateShiftMoney(input, user.hourlyRate || RATES.HOURLY);
  await prisma.shift.updateMany({
    where: { id: shiftId, userId },
    data: {
      shiftDate: input.shiftDate,
      startTime: input.startTime ?? null,
      endTime: input.endTime ?? null,
      hours: input.hours,
      rateEarned: money.rateEarned,
      drinkCount: input.drinkCount ?? 0,
      buyoutCount: input.buyoutCount ?? 0,
      phoneCount: input.phoneCount ?? 0,
      crazyEarned: money.crazyEarned,
      tips: input.tips ?? 0,
      penalty: input.penalty ?? 0,
      penaltyReason: input.penaltyReason ?? null,
      totalEarned: money.totalEarned,
    },
  });
  return prisma.shift.findFirst({ where: { id: shiftId, userId } });
}

export async function deleteShift(userId: bigint, shiftId: string) {
  return prisma.shift.deleteMany({
    where: { id: shiftId, userId },
  });
}

export async function addTipsToShiftByDate(
  userId: bigint,
  shiftDate: string,
  addedTips: number
) {
  const existing = await prisma.shift.findFirst({
    where: { userId, shiftDate },
    orderBy: { createdAt: "desc" },
  });
  if (!existing) return null;

  const delta = Math.round(Number(addedTips) || 0);
  if (delta <= 0) return existing;

  return prisma.shift.update({
    where: { id: existing.id },
    data: {
      tips: existing.tips + delta,
      totalEarned: existing.totalEarned + delta,
    },
  });
}
