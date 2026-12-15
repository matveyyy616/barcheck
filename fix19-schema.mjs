import { readFileSync, writeFileSync, unlinkSync, existsSync } from "node:fs";

const schemaPath = "prisma/schema.prisma";
if (!existsSync(schemaPath)) {
  console.error("❌ Файл prisma/schema.prisma не найден!");
  process.exit(1);
}

let content = readFileSync(schemaPath, "utf-8");
let changed = false;

if (!/model\s+Advance\b/.test(content)) {
  content = content.trimEnd() + `

model Advance {
  id          String   @id
  userId      BigInt
  advanceDate String
  forMonth    String?
  amount      Int
  note        String?
  createdAt   DateTime @default(now())

  @@index([userId, advanceDate])
}
`;
  changed = true;
}

if (!/model\s+CrazyPayout\b/.test(content)) {
  content = content.trimEnd() + `

model CrazyPayout {
  userId    BigInt
  weekStart String
  paid      Boolean  @default(false)
  notified  Boolean  @default(false)
  updatedAt DateTime @default(now())

  @@id([userId, weekStart])
}
`;
  changed = true;
}

if (changed) {
  writeFileSync(schemaPath, content.trimEnd() + "\n", "utf-8");
  console.log("✅ prisma/schema.prisma успешно обновлён (добавлены Advance и CrazyPayout).");
} else {
  console.log("ℹ️ Advance и CrazyPayout уже есть в prisma/schema.prisma.");
}

try {
  unlinkSync("fix19-schema.mjs");
} catch {}
