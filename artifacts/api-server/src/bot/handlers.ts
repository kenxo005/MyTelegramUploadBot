import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Api, TelegramClient } from "telegram";
import { CustomFile } from "telegram/client/uploads.js";
import type { NewMessageEvent } from "telegram/events/index.js";
import prettyBytes from "pretty-bytes";
import mimeTypes from "mime-types";
import filenamify from "filenamify";
import { logger } from "../lib/logger";
import {
  downloadFile,
  hasAria2,
  probeUrl,
  type DownloadResult,
} from "./download";
import { probeVideo } from "./videoMeta";
import { escapeHtml, formatProgress, throttle } from "./progress";

const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024 - 1024 * 1024; // ~2 GB
const URL_REGEX = /(https?:\/\/[^\s<>"']+)/i;
const PROGRESS_EDIT_INTERVAL_MS = 2500;
const UPLOAD_WORKERS = 16; // gramjs caps stable at 16

let aria2Available: boolean | null = null;

async function getAria2Available(): Promise<boolean> {
  if (aria2Available === null) {
    aria2Available = await hasAria2();
    logger.info({ aria2Available }, "aria2 availability checked");
  }
  return aria2Available;
}

interface PendingDownload {
  url: string;
  defaultName: string;
  size: number;
  contentType?: string;
  promptMsgId: number;
  createdAt: number;
}

const PENDING_TTL_MS = 5 * 60 * 1000;
const pendingByChat = new Map<string, PendingDownload>();

function chatKey(event: NewMessageEvent): string | null {
  const id = event.message.chatId;
  if (!id) return null;
  return id.toString();
}

function sanitizeFilename(input: string): string {
  const cleaned = filenamify(input.trim(), { replacement: "_" }).slice(0, 200);
  return cleaned.length > 0 ? cleaned : "download";
}

export function getWelcomeMessage(): string {
  return [
    "👋 <b>Welcome to URL → Telegram Uploader</b>",
    "",
    "Send me any direct download URL and I'll:",
    "  1. Show you the detected filename and ask if you want to rename it",
    "  2. Fetch it at full speed (16 parallel connections via aria2)",
    "  3. Upload it to Telegram with parallel workers and stream it back to you",
    "",
    "✅ Works with files up to <b>2 GB</b>.",
    "✅ Live download / upload progress.",
    "✅ Videos play with proper duration & dimensions.",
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

  const key = chatKey(event);

  // If we are waiting on a rename answer for this chat, intercept the next message.
  if (key) {
    const pending = pendingByChat.get(key);
    if (pending && Date.now() - pending.createdAt < PENDING_TTL_MS) {
      const cmd = text.toLowerCase();
      if (cmd === "/cancel") {
        pendingByChat.delete(key);
        await client.sendMessage(peer, {
          message: "❌ Cancelled.",
        });
        return;
      }
      if (cmd === "/ok" || cmd === "/yes" || cmd === "ok") {
        pendingByChat.delete(key);
        await processUrl(client, event, pending.url, pending.defaultName);
        return;
      }
      // If the message is a fresh URL, treat as a brand new request and drop the pending state.
      if (URL_REGEX.test(text)) {
        pendingByChat.delete(key);
        // fall through to URL handling below
      } else if (text.startsWith("/")) {
        await client.sendMessage(peer, {
          message:
            "I'm waiting for a filename or <code>/ok</code> to use the default. Send <code>/cancel</code> to cancel.",
          parseMode: "html",
        });
        return;
      } else {
        // Use this text as the new filename.
        let newName = sanitizeFilename(text);
        // Preserve extension from default name if user typed only a base name with no dot
        if (!path.extname(newName)) {
          const defaultExt = path.extname(pending.defaultName);
          if (defaultExt) newName += defaultExt;
        }
        pendingByChat.delete(key);
        await processUrl(client, event, pending.url, newName);
        return;
      }
    } else if (pending) {
      // expired
      pendingByChat.delete(key);
    }
  }

  if (text === "/start" || text === "/help") {
    await client.sendMessage(peer, {
      message: getWelcomeMessage(),
      parseMode: "html",
      linkPreview: false,
    });
    return;
  }

  if (text === "/cancel") {
    await client.sendMessage(peer, { message: "Nothing pending." });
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

  // Probe the URL first so we can show the detected filename and ask to rename.
  const probing = await client.sendMessage(peer, {
    message: `🔍 Inspecting <a href="${escapeHtml(url)}">URL</a>...`,
    parseMode: "html",
    linkPreview: false,
  });

  let probe;
  try {
    probe = await probeUrl(url);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await client.editMessage(peer, {
      message: probing.id,
      text: `❌ Could not inspect the URL.\n<code>${escapeHtml(msg.slice(0, 300))}</code>`,
      parseMode: "html",
    });
    return;
  }

  if (probe.size > 0 && probe.size > MAX_FILE_BYTES) {
    await client.editMessage(peer, {
      message: probing.id,
      text: `❌ File is too large for Telegram.\n\nDetected size: <b>${prettyBytes(
        probe.size,
      )}</b>\nMaximum: <b>2 GB</b>`,
      parseMode: "html",
    });
    return;
  }

  const sizeText = probe.size > 0 ? prettyBytes(probe.size) : "unknown";
  const promptText = [
    `📥 <b>Detected file</b>`,
    `<code>${escapeHtml(probe.fileName)}</code>`,
    `Size: <b>${sizeText}</b>`,
    probe.contentType ? `Type: <code>${escapeHtml(probe.contentType)}</code>` : "",
    "",
    `<b>What name should I save it as?</b>`,
    `• Send <code>/ok</code> to keep the detected name`,
    `• Or send a new filename (include the extension, e.g. <code>movie.mp4</code>)`,
    `• Send <code>/cancel</code> to abort`,
  ]
    .filter(Boolean)
    .join("\n");

  await client.editMessage(peer, {
    message: probing.id,
    text: promptText,
    parseMode: "html",
    linkPreview: false,
  });

  if (key) {
    pendingByChat.set(key, {
      url,
      defaultName: probe.fileName,
      size: probe.size,
      contentType: probe.contentType,
      promptMsgId: probing.id,
      createdAt: Date.now(),
    });
  }
}

async function processUrl(
  client: TelegramClient,
  event: NewMessageEvent,
  url: string,
  fileName: string,
): Promise<void> {
  const message = event.message;
  const peer = await message.getInputChat();
  if (!peer) return;

  const status = await client.sendMessage(peer, {
    message: [
      `📥 <b>Starting download</b>`,
      `<code>${escapeHtml(fileName)}</code>`,
    ].join("\n"),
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
    // Re-probe to get the most accurate size (in case the user took a while to respond).
    const probe = await probeUrl(url);
    const expectedSize = probe.size;

    const downloadStartedAt = Date.now();
    const downloadThrottle = throttle<{ transferred: number; total: number }>(
      async (v) => {
        await editStatus(
          formatProgress({
            phase: "Downloading",
            fileName,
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
      fileName,
      expectedSize,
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

    // Resolve mime from the chosen filename (so a renamed file gets the right type).
    const resolvedMime =
      mimeTypes.lookup(downloaded.fileName) || "application/octet-stream";
    const isVideo = resolvedMime.startsWith("video/");
    const isImage = resolvedMime.startsWith("image/");
    const isAudio = resolvedMime.startsWith("audio/");

    let videoMeta = null;
    if (isVideo) {
      await editStatus(
        [
          `✅ <b>Download complete</b>`,
          `<code>${escapeHtml(downloaded.fileName)}</code>`,
          `Size: ${prettyBytes(downloaded.size)}`,
          `Avg: ${prettyBytes(downloadSpeed)}/s in ${downloadElapsed.toFixed(1)}s`,
          ``,
          `🎬 Reading video metadata...`,
        ].join("\n"),
      );
      videoMeta = await probeVideo(downloaded.filePath);
    }

    await editStatus(
      [
        `✅ <b>Download complete</b>`,
        `<code>${escapeHtml(downloaded.fileName)}</code>`,
        `Size: ${prettyBytes(downloaded.size)}`,
        `Avg: ${prettyBytes(downloadSpeed)}/s in ${downloadElapsed.toFixed(1)}s`,
        ``,
        `📤 Preparing upload to Telegram (${UPLOAD_WORKERS} parallel workers)...`,
      ].join("\n"),
    );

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

    // Build attributes: filename + (if video) duration/dimensions for proper playback.
    const attributes: Api.TypeDocumentAttribute[] = [
      new Api.DocumentAttributeFilename({ fileName: downloaded.fileName }),
    ];
    if (isVideo && videoMeta) {
      attributes.push(
        new Api.DocumentAttributeVideo({
          duration: Math.max(1, Math.round(videoMeta.duration)),
          w: videoMeta.width,
          h: videoMeta.height,
          supportsStreaming: true,
        }),
      );
    }

    await client.sendFile(peer, {
      file: customFile,
      caption: `<code>${escapeHtml(downloaded.fileName)}</code>\n${prettyBytes(
        downloaded.size,
      )}`,
      parseMode: "html",
      forceDocument: !isVideo && !isImage && !isAudio,
      supportsStreaming: isVideo,
      attributes,
      workers: UPLOAD_WORKERS,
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

    const summary = [
      `✅ <b>Done!</b>`,
      `<code>${escapeHtml(downloaded.fileName)}</code>`,
      `Size: ${prettyBytes(downloaded.size)}`,
      ``,
      `⬇️ Download: ${prettyBytes(downloadSpeed)}/s (${downloadElapsed.toFixed(1)}s)`,
      `⬆️ Upload: ${prettyBytes(uploadSpeed)}/s (${uploadElapsed.toFixed(1)}s)`,
    ];
    if (isVideo && videoMeta) {
      summary.push(
        `🎬 Video: ${Math.round(videoMeta.duration)}s · ${videoMeta.width}×${videoMeta.height}`,
      );
    }
    await editStatus(summary.join("\n"));
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error({ err, url, fileName }, "processUrl failed");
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
