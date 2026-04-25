import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { TelegramClient } from "telegram";
import { CustomFile } from "telegram/client/uploads.js";
import type { NewMessageEvent } from "telegram/events/index.js";
import prettyBytes from "pretty-bytes";
import mimeTypes from "mime-types";
import { logger } from "../lib/logger";
import {
  downloadFile,
  hasAria2,
  probeUrl,
  type DownloadResult,
} from "./download";
import { escapeHtml, formatProgress, throttle } from "./progress";

const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024 - 1024 * 1024; // ~2 GB
const URL_REGEX = /(https?:\/\/[^\s<>"']+)/i;
const PROGRESS_EDIT_INTERVAL_MS = 2500;

let aria2Available: boolean | null = null;

async function getAria2Available(): Promise<boolean> {
  if (aria2Available === null) {
    aria2Available = await hasAria2();
    logger.info({ aria2Available }, "aria2 availability checked");
  }
  return aria2Available;
}

export function getWelcomeMessage(): string {
  return [
    "👋 <b>Welcome to URL → Telegram Uploader</b>",
    "",
    "Send me any direct download URL and I'll:",
    "  1. Fetch it at full speed (16 parallel connections via aria2 when possible)",
    "  2. Upload it to Telegram",
    "  3. Send it back to you here",
    "",
    "✅ Works with files up to <b>2 GB</b>.",
    "✅ Live download / upload progress.",
    "",
    "Just paste a URL to get started.",
  ].join("\n");
}

export async function handleMessage(
  client: TelegramClient,
  event: NewMessageEvent,
): Promise<void> {
  const message = event.message;
  if (!message || message.out) return;
  const text = (message.text ?? "").trim();
  if (!text) return;

  const peer = await message.getInputChat();
  if (!peer) return;

  if (text === "/start" || text === "/help") {
    await client.sendMessage(peer, {
      message: getWelcomeMessage(),
      parseMode: "html",
      linkPreview: false,
    });
    return;
  }

  const match = text.match(URL_REGEX);
  if (!match) {
    await client.sendMessage(peer, {
      message:
        "❓ Please send a valid http(s) URL pointing directly to a file.\n\nExample: <code>https://example.com/big-file.zip</code>",
      parseMode: "html",
    });
    return;
  }

  const url = match[1]!;
  await processUrl(client, event, url);
}

async function processUrl(
  client: TelegramClient,
  event: NewMessageEvent,
  url: string,
): Promise<void> {
  const message = event.message;
  const peer = await message.getInputChat();
  if (!peer) return;

  const status = await client.sendMessage(peer, {
    message: `🔍 Inspecting <a href="${escapeHtml(url)}">URL</a>...`,
    parseMode: "html",
    linkPreview: false,
  });

  const editStatus = async (html: string) => {
    try {
      await client.editMessage(peer, {
        message: status.id,
        text: html,
        parseMode: "html",
        linkPreview: false,
      });
    } catch (err) {
      // Telegram throws "MESSAGE_NOT_MODIFIED" when content is identical — ignore.
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes("MESSAGE_NOT_MODIFIED")) {
        logger.warn({ err }, "edit status failed");
      }
    }
  };

  const tempDir = path.join(os.tmpdir(), `tgbot-${randomUUID()}`);
  await fsp.mkdir(tempDir, { recursive: true });

  let downloaded: DownloadResult | null = null;
  try {
    const probe = await probeUrl(url);

    if (probe.size > 0 && probe.size > MAX_FILE_BYTES) {
      await editStatus(
        `❌ File is too large for Telegram.\n\nDetected size: <b>${prettyBytes(
          probe.size,
        )}</b>\nMaximum: <b>2 GB</b>`,
      );
      return;
    }

    await editStatus(
      [
        `📥 <b>Starting download</b>`,
        `<code>${escapeHtml(probe.fileName)}</code>`,
        probe.size > 0 ? `Size: ${prettyBytes(probe.size)}` : "Size: unknown",
      ].join("\n"),
    );

    const downloadStartedAt = Date.now();
    const downloadThrottle = throttle<{ transferred: number; total: number }>(
      async (v) => {
        await editStatus(
          formatProgress({
            phase: "Downloading",
            fileName: probe.fileName,
            transferred: v.transferred,
            total: v.total,
            startedAt: downloadStartedAt,
            url,
          }),
        );
      },
      PROGRESS_EDIT_INTERVAL_MS,
    );

    const useAria2 = await getAria2Available();
    downloaded = await downloadFile({
      url,
      destDir: tempDir,
      fileName: probe.fileName,
      expectedSize: probe.size,
      preferAria2: useAria2,
      onProgress: (transferred, total) => {
        downloadThrottle.schedule({ transferred, total });
      },
    });
    await downloadThrottle.flush();

    if (downloaded.size > MAX_FILE_BYTES) {
      await editStatus(
        `❌ Downloaded file is too large for Telegram (${prettyBytes(
          downloaded.size,
        )}). Max is 2 GB.`,
      );
      return;
    }

    const downloadElapsed = (Date.now() - downloadStartedAt) / 1000;
    const downloadSpeed = downloaded.size / Math.max(0.001, downloadElapsed);
    await editStatus(
      [
        `✅ <b>Download complete</b>`,
        `<code>${escapeHtml(downloaded.fileName)}</code>`,
        `Size: ${prettyBytes(downloaded.size)}`,
        `Avg: ${prettyBytes(downloadSpeed)}/s in ${downloadElapsed.toFixed(1)}s`,
        ``,
        `📤 Preparing upload to Telegram...`,
      ].join("\n"),
    );

    // Upload via MTProto with progress
    const uploadStartedAt = Date.now();
    const uploadThrottle = throttle<{ transferred: number; total: number }>(
      async (v) => {
        await editStatus(
          formatProgress({
            phase: "Uploading",
            fileName: downloaded!.fileName,
            transferred: v.transferred,
            total: v.total,
            startedAt: uploadStartedAt,
          }),
        );
      },
      PROGRESS_EDIT_INTERVAL_MS,
    );

    const customFile = new CustomFile(
      downloaded.fileName,
      downloaded.size,
      downloaded.filePath,
    );

    const mime =
      mimeTypes.lookup(downloaded.fileName) || "application/octet-stream";

    await client.sendFile(peer, {
      file: customFile,
      caption: `<code>${escapeHtml(downloaded.fileName)}</code>\n${prettyBytes(
        downloaded.size,
      )}`,
      parseMode: "html",
      forceDocument: !mime.startsWith("video/") && !mime.startsWith("image/") && !mime.startsWith("audio/"),
      workers: 16,
      progressCallback: ((progress: number) => {
        const transferred = Math.round(progress * downloaded!.size);
        uploadThrottle.schedule({
          transferred,
          total: downloaded!.size,
        });
      }) as never,
    });
    await uploadThrottle.flush();

    const uploadElapsed = (Date.now() - uploadStartedAt) / 1000;
    const uploadSpeed = downloaded.size / Math.max(0.001, uploadElapsed);

    await editStatus(
      [
        `✅ <b>Done!</b>`,
        `<code>${escapeHtml(downloaded.fileName)}</code>`,
        `Size: ${prettyBytes(downloaded.size)}`,
        ``,
        `⬇️ Download: ${prettyBytes(downloadSpeed)}/s (${downloadElapsed.toFixed(1)}s)`,
        `⬆️ Upload: ${prettyBytes(uploadSpeed)}/s (${uploadElapsed.toFixed(1)}s)`,
      ].join("\n"),
    );
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error({ err, url }, "processUrl failed");
    await editStatus(
      `❌ <b>Failed</b>\n<code>${escapeHtml(errMsg.slice(0, 500))}</code>`,
    );
  } finally {
    try {
      await fsp.rm(tempDir, { recursive: true, force: true });
    } catch (err) {
      logger.warn({ err, tempDir }, "tempDir cleanup failed");
    }
  }
}
