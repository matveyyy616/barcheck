import crypto from "node:crypto";
import { PrismaClient } from "@prisma/client";

export const prisma = new PrismaClient();

export const RATES = {
  HOURLY: 300,
  DRINK: 450,
  BODY_TEQUILA: 1350,
  DEMO_BUYOUT: 3150,
  BUYOUT: 9000,
  PHONE: 4500,
} as const;

let shiftExtraColumnsReady = false;

export async function ensureShiftExtraColumns() {
  if (shiftExtraColumnsReady) return;
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "Shift" ADD COLUMN IF NOT EXISTS "bodyTequilaCount" INTEGER NOT NULL DEFAULT 0
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "Shift" ADD COLUMN IF NOT EXISTS "demoBuyoutCount" INTEGER NOT NULL DEFAULT 0
  `);
  shiftExtraColumnsReady = true;
}

const PROFILE_CACHE_TTL_MS = 10 * 60 * 1000;
const userProfileCache = new Map<string, number>();

function isFullMonthRange(dateFrom?: string, dateTo?: string): boolean {
  if (!dateFrom || !dateTo) return false;
  if (!/^\d{4}-\d{2}-01$/.test(dateFrom)) return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) return false;
  const [yStr, mStr, dStr] = dateTo.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!y || !m || !d) return false;
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d === lastDay && dateFrom <= dateTo;
}


export interface ShiftInput {
  shiftDate: string;
  startTime?: string | null;
  endTime?: string | null;
  hours: number;
  hourlyRate?: number;
  drinkCount?: number;
  bodyTequilaCount?: number;
  demoBuyoutCount?: number;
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
  await Promise.all([ensureCrazyPayoutsTable(), ensureUserProfileTable()]);
  const rows: any[] = await prisma.$queryRaw`
    SELECT s."userId", SUM(s."crazyEarned")::int AS "crazySum"
    FROM "Shift" s
    LEFT JOIN "CrazyPayout" cp
      ON cp."userId" = s."userId" AND cp."weekStart" = ${weekStart}
    LEFT JOIN "UserProfile" up
      ON up."userId" = s."userId"
    WHERE s."shiftDate" >= ${weekStart}
      AND s."shiftDate" <= ${weekEnd}
      AND COALESCE(cp."paid", FALSE) = FALSE
      AND COALESCE(cp."notified", FALSE) = FALSE
      AND COALESCE(up."blocked", FALSE) = FALSE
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
  const hours = Math.max(0, Number(input.hours) || 0);
  const hourlyRate = Number(input.hourlyRate) === 350 ? 350 : Number(input.hourlyRate) === 300 ? 300 : defaultHourlyRate;
  const drinkCount = Math.max(0, Math.round(Number(input.drinkCount) || 0));
  const bodyTequilaCount = Math.max(0, Math.round(Number(input.bodyTequilaCount) || 0));
  const demoBuyoutCount = Math.max(0, Math.round(Number(input.demoBuyoutCount) || 0));
  const buyoutCount = Math.max(0, Math.round(Number(input.buyoutCount) || 0));
  const phoneCount = Math.max(0, Math.round(Number(input.phoneCount) || 0));
  const tips = Math.max(0, Math.round(Number(input.tips) || 0));
  const penalty = Math.max(0, Math.round(Number(input.penalty) || 0));

  const rateEarned = Math.round(hours * hourlyRate);
  const crazyEarned =
    drinkCount * RATES.DRINK +
    bodyTequilaCount * RATES.BODY_TEQUILA +
    demoBuyoutCount * RATES.DEMO_BUYOUT +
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
  await ensureShiftExtraColumns();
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
      bodyTequilaCount: input.bodyTequilaCount ?? 0,
      demoBuyoutCount: input.demoBuyoutCount ?? 0,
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
    const isMonthRange = isFullMonthRange(dateFrom, dateTo);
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
  await ensureShiftExtraColumns();
  const where: any = { userId };
  if (dateFrom || dateTo) {
    where.shiftDate = {};
    if (dateFrom) where.shiftDate.gte = dateFrom;
    if (dateTo) where.shiftDate.lte = dateTo;
  }

  const [user, shifts, advances, crazyPaidWeeks, monthlyGoal] = await Promise.all([
    ensureUser(userId),
    prisma.shift.findMany({
      where,
      orderBy: [{ shiftDate: "desc" }, { createdAt: "desc" }],
    }),
    getAdvancesByRange(userId, dateFrom, dateTo),
    getCrazyPaidWeeks(userId),
    getUserMonthlyGoal(userId),
  ]);

  const totals = shifts.reduce(
    (acc, s) => {
      acc.shiftsCount += 1;
      acc.hours += s.hours;
      acc.rateEarned += s.rateEarned;
      acc.drinkCount += s.drinkCount;
      acc.bodyTequilaCount += s.bodyTequilaCount;
      acc.demoBuyoutCount += s.demoBuyoutCount;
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
      bodyTequilaCount: 0,
      demoBuyoutCount: 0,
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
      bodyTequilaEarned: totals.bodyTequilaCount * RATES.BODY_TEQUILA,
      demoBuyoutEarned: totals.demoBuyoutCount * RATES.DEMO_BUYOUT,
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
      monthlyGoal,
    },
  };
}

export async function updateShift(
  userId: bigint,
  shiftId: string,
  input: ShiftInput
) {
  await ensureShiftExtraColumns();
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
      bodyTequilaCount: input.bodyTequilaCount ?? 0,
      demoBuyoutCount: input.demoBuyoutCount ?? 0,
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
  await ensureShiftExtraColumns();
  return prisma.shift.deleteMany({
    where: { id: shiftId, userId },
  });
}

export async function addTipsToShiftByDate(
  userId: bigint,
  shiftDate: string,
  addedTips: number
) {
  await ensureShiftExtraColumns();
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

let userProfileTableReady = false;

export async function ensureUserProfileTable() {
  if (userProfileTableReady) return;
  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS "UserProfile" (
      "userId" BIGINT PRIMARY KEY,
      "firstName" TEXT,
      "lastName" TEXT,
      "username" TEXT,
      "blocked" BOOLEAN NOT NULL DEFAULT FALSE,
      "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "UserProfile" ADD COLUMN IF NOT EXISTS "blocked" BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await prisma.$executeRawUnsafe(`
    ALTER TABLE "UserProfile" ADD COLUMN IF NOT EXISTS "monthlyGoal" INTEGER NOT NULL DEFAULT 150000
  `);
  userProfileTableReady = true;
}

export async function getUserMonthlyGoal(userId: bigint): Promise<number> {
  await ensureUserProfileTable();
  const rows: any[] = await prisma.$queryRaw`
    SELECT "monthlyGoal" FROM "UserProfile" WHERE "userId" = ${userId} LIMIT 1
  `;
  const val = Number(rows[0]?.monthlyGoal);
  return Number.isFinite(val) && val >= 1000 ? Math.round(val) : 150000;
}

export async function updateUserMonthlyGoal(userId: bigint, goal: number): Promise<number> {
  await ensureUserProfileTable();
  const cleanGoal = Math.max(1000, Math.min(10000000, Math.round(Number(goal) || 150000)));
  await prisma.$executeRaw`
    INSERT INTO "UserProfile" ("userId", "monthlyGoal", "updatedAt")
    VALUES (${userId}, ${cleanGoal}, CURRENT_TIMESTAMP)
    ON CONFLICT ("userId")
    DO UPDATE SET "monthlyGoal" = ${cleanGoal}, "updatedAt" = CURRENT_TIMESTAMP
  `;
  return cleanGoal;
}

export async function isUserBlocked(userId: bigint): Promise<boolean> {
  await ensureUserProfileTable();
  const rows: any[] = await prisma.$queryRaw`
    SELECT "blocked" FROM "UserProfile" WHERE "userId" = ${userId} LIMIT 1
  `;
  return Boolean(rows[0]?.blocked);
}

export async function setUserBlocked(userId: bigint, blocked: boolean): Promise<boolean> {
  await ensureUserProfileTable();
  await prisma.$executeRaw`
    INSERT INTO "UserProfile" ("userId", "blocked", "updatedAt")
    VALUES (${userId}, ${blocked}, CURRENT_TIMESTAMP)
    ON CONFLICT ("userId")
    DO UPDATE SET "blocked" = ${blocked}, "updatedAt" = CURRENT_TIMESTAMP
  `;
  return blocked;
}

export async function getAllUsersForAccessControl(): Promise<
  Array<{
    userId: string;
    displayName: string;
    username: string | null;
    blocked: boolean;
  }>
> {
  await ensureUserProfileTable();
  const [dbUsers, profiles] = await Promise.all([
    prisma.user.findMany(),
    prisma.$queryRaw<any[]>`
      SELECT "userId", "firstName", "lastName", "username", COALESCE("blocked", FALSE) AS "blocked"
      FROM "UserProfile"
    `,
  ]);

  const map = new Map<
    string,
    { userId: string; displayName: string; username: string | null; blocked: boolean }
  >();

  for (const p of profiles) {
    const uid = String(p.userId);
    const fullName = [p.firstName, p.lastName].filter(Boolean).join(" ").trim();
    const uname = p.username ? String(p.username) : null;
    map.set(uid, {
      userId: uid,
      displayName: fullName || (uname ? `@${uname}` : `ID ${uid}`),
      username: uname,
      blocked: Boolean(p.blocked),
    });
  }

  for (const u of dbUsers) {
    const uid = u.id.toString();
    if (!map.has(uid)) {
      map.set(uid, {
        userId: uid,
        displayName: `ID ${uid}`,
        username: null,
        blocked: false,
      });
    }
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.blocked !== b.blocked) return a.blocked ? 1 : -1;
    return a.displayName.localeCompare(b.displayName, "ru");
  });
}

export async function upsertUserProfile(
  userId: bigint,
  firstName?: string | null,
  lastName?: string | null,
  username?: string | null
) {
  try {
    const cacheKey = userId.toString();
    const lastSync = userProfileCache.get(cacheKey);
    const now = Date.now();
    if (lastSync && now - lastSync < PROFILE_CACHE_TTL_MS) {
      return;
    }
    userProfileCache.set(cacheKey, now);
    await ensureUserProfileTable();
    const fn = firstName ? String(firstName).trim() || null : null;
    const ln = lastName ? String(lastName).trim() || null : null;
    const un = username ? String(username).trim() || null : null;
    await prisma.$executeRaw`
      INSERT INTO "UserProfile" ("userId", "firstName", "lastName", "username", "updatedAt")
      VALUES (${userId}, ${fn}, ${ln}, ${un}, CURRENT_TIMESTAMP)
      ON CONFLICT ("userId")
      DO UPDATE SET
        "firstName" = COALESCE(${fn}, "UserProfile"."firstName"),
        "lastName" = COALESCE(${ln}, "UserProfile"."lastName"),
        "username" = COALESCE(${un}, "UserProfile"."username"),
        "updatedAt" = CURRENT_TIMESTAMP
    `;
  } catch (err) {
    console.error("upsertUserProfile error:", err);
  }
}

export interface AdminUserStat {
  userId: string;
  displayName: string;
  username: string | null;
  blocked: boolean;
  hourlyRate: number;
  shiftsCount: number;
  hours: number;
  rateEarned: number;
  crazyEarned: number;
  tips: number;
  penalty: number;
  advancesTotal: number;
  salaryRemaining: number;
  totalEarned: number;
}

export async function getAllUsersStatsByRange(
  dateFrom: string,
  dateTo: string
): Promise<{
  users: AdminUserStat[];
  teamTotals: {
    shiftsCount: number;
    hours: number;
    rateEarned: number;
    crazyEarned: number;
    tips: number;
    penalty: number;
    advancesTotal: number;
    salaryRemaining: number;
    totalEarned: number;
  };
}> {
  await Promise.all([ensureAdvancesTable(), ensureUserProfileTable(), ensureShiftExtraColumns()]);

  const isMonthRange = isFullMonthRange(dateFrom, dateTo);

  const mFrom = dateFrom.slice(0, 7);
  const mTo = dateTo.slice(0, 7);

  const [dbUsers, profiles, shifts, advances] = await Promise.all([
    prisma.user.findMany(),
    prisma.$queryRaw<any[]>`
      SELECT "userId", "firstName", "lastName", "username", COALESCE("blocked", FALSE) AS "blocked"
      FROM "UserProfile"
    `,
    prisma.shift.findMany({
      where: {
        shiftDate: {
          gte: dateFrom,
          lte: dateTo,
        },
      },
    }),
    isMonthRange
      ? prisma.$queryRaw<any[]>`
          SELECT "userId", "amount"
          FROM "Advance"
          WHERE COALESCE("forMonth", LEFT("advanceDate", 7)) >= ${mFrom}
            AND COALESCE("forMonth", LEFT("advanceDate", 7)) <= ${mTo}
        `
      : prisma.$queryRaw<any[]>`
          SELECT "userId", "amount"
          FROM "Advance"
          WHERE "advanceDate" >= ${dateFrom} AND "advanceDate" <= ${dateTo}
        `,
  ]);

  const profileMap = new Map<
    string,
    { firstName: string | null; lastName: string | null; username: string | null; blocked: boolean }
  >();
  for (const p of profiles) {
    profileMap.set(String(p.userId), {
      firstName: p.firstName ? String(p.firstName) : null,
      lastName: p.lastName ? String(p.lastName) : null,
      username: p.username ? String(p.username) : null,
      blocked: Boolean(p.blocked),
    });
  }

  const statsMap = new Map<string, AdminUserStat>();

  const ensureStat = (uidStr: string, hourlyRate = RATES.HOURLY) => {
    let st = statsMap.get(uidStr);
    if (!st) {
      const prof = profileMap.get(uidStr);
      const fullName = [prof?.firstName, prof?.lastName]
        .filter(Boolean)
        .join(" ")
        .trim();
      st = {
        userId: uidStr,
        displayName: fullName || (prof?.username ? `@${prof.username}` : `ID ${uidStr}`),
        username: prof?.username || null,
        blocked: Boolean(prof?.blocked),
        hourlyRate,
        shiftsCount: 0,
        hours: 0,
        rateEarned: 0,
        crazyEarned: 0,
        tips: 0,
        penalty: 0,
        advancesTotal: 0,
        salaryRemaining: 0,
        totalEarned: 0,
      };
      statsMap.set(uidStr, st);
    }
    return st;
  };

  for (const u of dbUsers) {
    ensureStat(u.id.toString(), u.hourlyRate || RATES.HOURLY);
  }

  for (const s of shifts) {
    const st = ensureStat(s.userId.toString());
    st.shiftsCount += 1;
    st.hours += s.hours;
    st.rateEarned += s.rateEarned;
    st.crazyEarned += s.crazyEarned;
    st.tips += s.tips;
    st.penalty += s.penalty;
    st.totalEarned += s.totalEarned;
  }

  for (const a of advances) {
    const st = ensureStat(String(a.userId));
    st.advancesTotal += Number(a.amount) || 0;
  }

  const users = Array.from(statsMap.values())
    .map((u) => ({
      ...u,
      hours: Math.round(u.hours * 100) / 100,
      salaryRemaining: u.rateEarned - u.penalty - u.advancesTotal,
    }))
    .sort((a, b) => b.totalEarned - a.totalEarned || b.shiftsCount - a.shiftsCount);

  const teamTotals = users.reduce(
    (acc, u) => {
      acc.shiftsCount += u.shiftsCount;
      acc.hours += u.hours;
      acc.rateEarned += u.rateEarned;
      acc.crazyEarned += u.crazyEarned;
      acc.tips += u.tips;
      acc.penalty += u.penalty;
      acc.advancesTotal += u.advancesTotal;
      acc.salaryRemaining += u.salaryRemaining;
      acc.totalEarned += u.totalEarned;
      return acc;
    },
    {
      shiftsCount: 0,
      hours: 0,
      rateEarned: 0,
      crazyEarned: 0,
      tips: 0,
      penalty: 0,
      advancesTotal: 0,
      salaryRemaining: 0,
      totalEarned: 0,
    }
  );
  teamTotals.hours = Math.round(teamTotals.hours * 100) / 100;

  return { users, teamTotals };
}

export async function getShiftByDateOrLast(
  userId: bigint,
  shiftDate?: string | null
) {
  await ensureShiftExtraColumns();
  if (shiftDate) {
    const onDate = await prisma.shift.findFirst({
      where: { userId, shiftDate },
      orderBy: { createdAt: "desc" },
    });
    if (onDate) return onDate;
  }
  return prisma.shift.findFirst({
    where: { userId },
    orderBy: [{ shiftDate: "desc" }, { createdAt: "desc" }],
  });
}

export interface AppendShiftDelta {
  drinkCount?: number;
  bodyTequilaCount?: number;
  demoBuyoutCount?: number;
  buyoutCount?: number;
  phoneCount?: number;
  tips?: number;
  penalty?: number;
  penaltyReason?: string | null;
}

export interface ShiftSnapshot {
  drinkCount: number;
  bodyTequilaCount: number;
  demoBuyoutCount: number;
  buyoutCount: number;
  phoneCount: number;
  crazyEarned: number;
  tips: number;
  penalty: number;
  penaltyReason: string | null;
  totalEarned: number;
}

export async function appendToShiftByDate(
  userId: bigint,
  shiftDate: string,
  delta: AppendShiftDelta
): Promise<{ before: ShiftSnapshot; after: Awaited<ReturnType<typeof prisma.shift.update>> } | null> {
  await ensureShiftExtraColumns();
  const existing = await prisma.shift.findFirst({
    where: { userId, shiftDate },
    orderBy: { createdAt: "desc" },
  });
  if (!existing) return null;

  const dDrink = Math.max(0, Math.round(Number(delta.drinkCount) || 0));
  const dBodyTequila = Math.max(0, Math.round(Number(delta.bodyTequilaCount) || 0));
  const dDemoBuyout = Math.max(0, Math.round(Number(delta.demoBuyoutCount) || 0));
  const dBuyout = Math.max(0, Math.round(Number(delta.buyoutCount) || 0));
  const dPhone = Math.max(0, Math.round(Number(delta.phoneCount) || 0));
  const dTips = Math.max(0, Math.round(Number(delta.tips) || 0));
  const dPen = Math.max(0, Math.round(Number(delta.penalty) || 0));

  const before: ShiftSnapshot = {
    drinkCount: existing.drinkCount,
    bodyTequilaCount: existing.bodyTequilaCount,
    demoBuyoutCount: existing.demoBuyoutCount,
    buyoutCount: existing.buyoutCount,
    phoneCount: existing.phoneCount,
    crazyEarned: existing.crazyEarned,
    tips: existing.tips,
    penalty: existing.penalty,
    penaltyReason: existing.penaltyReason,
    totalEarned: existing.totalEarned,
  };

  const newDrink = existing.drinkCount + dDrink;
  const newBodyTequila = existing.bodyTequilaCount + dBodyTequila;
  const newDemoBuyout = existing.demoBuyoutCount + dDemoBuyout;
  const newBuyout = existing.buyoutCount + dBuyout;
  const newPhone = existing.phoneCount + dPhone;
  const newCrazy =
    newDrink * RATES.DRINK +
    newBodyTequila * RATES.BODY_TEQUILA +
    newDemoBuyout * RATES.DEMO_BUYOUT +
    newBuyout * RATES.BUYOUT +
    newPhone * RATES.PHONE;
  const newTips = existing.tips + dTips;
  const newPen = existing.penalty + dPen;
  const newReason = delta.penaltyReason
    ? existing.penaltyReason
      ? `${existing.penaltyReason}, ${delta.penaltyReason}`
      : delta.penaltyReason
    : existing.penaltyReason;
  const newTotal = existing.rateEarned + newCrazy + newTips - newPen;

  const after = await prisma.shift.update({
    where: { id: existing.id },
    data: {
      drinkCount: newDrink,
      bodyTequilaCount: newBodyTequila,
      demoBuyoutCount: newDemoBuyout,
      buyoutCount: newBuyout,
      phoneCount: newPhone,
      crazyEarned: newCrazy,
      tips: newTips,
      penalty: newPen,
      penaltyReason: newReason,
      totalEarned: newTotal,
    },
  });

  return { before, after };
}

export async function restoreShiftSnapshot(
  userId: bigint,
  shiftId: string,
  snap: ShiftSnapshot
) {
  await prisma.shift.updateMany({
    where: { id: shiftId, userId },
    data: {
      drinkCount: snap.drinkCount,
      bodyTequilaCount: snap.bodyTequilaCount,
      demoBuyoutCount: snap.demoBuyoutCount,
      buyoutCount: snap.buyoutCount,
      phoneCount: snap.phoneCount,
      crazyEarned: snap.crazyEarned,
      tips: snap.tips,
      penalty: snap.penalty,
      penaltyReason: snap.penaltyReason,
      totalEarned: snap.totalEarned,
    },
  });
}
