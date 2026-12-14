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
  drinkCount?: number;
  buyoutCount?: number;
  phoneCount?: number;
  tips?: number;
  penalty?: number;
  penaltyReason?: string | null;
  rawText?: string | null;
}

export function calculateShiftMoney(input: ShiftInput) {
  const hours = Number(input.hours) || 0;
  const drinkCount = Number(input.drinkCount) || 0;
  const buyoutCount = Number(input.buyoutCount) || 0;
  const phoneCount = Number(input.phoneCount) || 0;
  const tips = Number(input.tips) || 0;
  const penalty = Number(input.penalty) || 0;

  const rateEarned = Math.round(hours * RATES.HOURLY);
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

export async function createShift(userId: bigint, input: ShiftInput) {
  await ensureUser(userId);
  const money = calculateShiftMoney(input);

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

  const shifts = await prisma.shift.findMany({
    where,
    orderBy: [{ shiftDate: "desc" }, { createdAt: "desc" }],
  });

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

  const realHourlyRate =
    totals.hours > 0 ? Math.round(totals.totalEarned / totals.hours) : 0;

  return {
    totals: {
      ...totals,
      drinkEarned: totals.drinkCount * RATES.DRINK,
      buyoutEarned: totals.buyoutCount * RATES.BUYOUT,
      phoneEarned: totals.phoneCount * RATES.PHONE,
      realHourlyRate,
    },
    shifts: shifts.map((s) => ({
      ...s,
      userId: s.userId.toString(),
    })),
  };
}

export async function deleteShift(userId: bigint, shiftId: string) {
  return prisma.shift.deleteMany({
    where: { id: shiftId, userId },
  });
}
