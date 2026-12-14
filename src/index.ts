import "dotenv/config";
import { serve } from "@hono/node-server";
import { app } from "./api/server.js";
import { bot } from "./bot/index.js";

const port = Number(process.env.PORT) || 3000;

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`🌐 Mini App сервер запущен на http://localhost:${info.port}`);
});

bot.start({
  onStart: (botInfo) => {
    console.log(`🤖 Бот @${botInfo.username} успешно запущен!`);
  },
});
