import { promises as fsp } from "node:fs";
import path from "node:path";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";
import { NewMessage } from "telegram/events/index.js";
import { CallbackQuery } from "telegram/events/CallbackQuery.js";
import { logger } from "../lib/logger";
import { handleCallback, handleMessage } from "./handlers";

const SESSION_FILE = path.join(process.cwd(), ".telegram-bot-session");

async function loadSession(): Promise<string> {
  try {
    const data = await fsp.readFile(SESSION_FILE, "utf8");
    return data.trim();
  } catch {
    return "";
  }
}

async function saveSession(value: string): Promise<void> {
  try {
    await fsp.writeFile(SESSION_FILE, value, "utf8");
  } catch (err) {
    logger.warn({ err }, "Failed to persist Telegram session");
  }
}

export async function startTelegramBot(): Promise<TelegramClient | null> {
  const apiIdRaw = process.env["TELEGRAM_API_ID"];
  const apiHash = process.env["TELEGRAM_API_HASH"];
  const botToken = process.env["TELEGRAM_BOT_TOKEN"];

  if (!apiIdRaw || !apiHash || !botToken) {
    logger.warn(
      "Telegram bot disabled — TELEGRAM_API_ID, TELEGRAM_API_HASH, or TELEGRAM_BOT_TOKEN missing",
    );
    return null;
  }

  const apiId = Number(apiIdRaw);
  if (!Number.isFinite(apiId) || apiId <= 0) {
    logger.error({ apiIdRaw }, "Invalid TELEGRAM_API_ID");
    return null;
  }

  const sessionString = await loadSession();
  const session = new StringSession(sessionString);

  const client = new TelegramClient(session, apiId, apiHash, {
    connectionRetries: 10,
    requestRetries: 5,
    autoReconnect: true,
    useWSS: false,
    maxConcurrentDownloads: 16,
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (client as unknown as { setLogLevel?: (lvl: string) => void }).setLogLevel?.(
    "error",
  );

  await client.start({ botAuthToken: botToken });

  const saved = client.session.save();
  if (typeof saved === "string" && saved !== sessionString) {
    await saveSession(saved);
  }

  const me = await client.getMe();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const username = (me as any)?.username as string | undefined;
  logger.info({ username }, "Telegram bot logged in");

  client.addEventHandler(async (event) => {
    try {
      await handleMessage(client, event);
    } catch (err) {
      logger.error({ err }, "NewMessage handler failed");
    }
  }, new NewMessage({}));

  client.addEventHandler(async (event) => {
    try {
      await handleCallback(client, event);
    } catch (err) {
      logger.error({ err }, "CallbackQuery handler failed");
    }
  }, new CallbackQuery({}));

  return client;
}
