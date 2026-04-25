import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { Api, TelegramClient } from "telegram";
import { CustomFile } from "telegram/client/uploads.js";
import type { NewMessageEvent } from "telegram/events/index.js";
import type { CallbackQueryEvent } from "telegram/events/CallbackQuery.js";
import { Button } from "telegram/tl/custom/button.js";
import prettyBytes from "pretty-bytes";
import mimeTypes from "mime-types";
import filenamify from "filenamify";
import { logger } from "../lib/logger";
import {
  downloadFile,
  hasAria2,
  probeUrl,
  type DownloadResult,
  type ProbeResult,
} from "./download";
import { probeVideo } from "./videoMeta";
import { splitFile, type FilePart } from "./splitFile";
import { escapeHtml, formatProgress, throttle } from "./progress";

// Telegram caps a single bot upload at 2 GB; we leave 1 MB headroom per part.
const MAX_PART_BYTES = 2 * 1024 * 1024 * 1024 - 1024 * 1024;
// Hard ceiling — disk safety guard.
const ABSOLUTE_MAX_BYTES = 16 * 1024 * 1024 * 1024;
const URL_REGEX = /(https?:\/\/[^\s<>"']+)/i;
const PROGRESS_EDIT_INTERVAL_MS = 2500;
const UPLOAD_WORKERS = 16; // gramjs documents this as the maximum stable value
const PENDING_TTL_MS = 10 * 60 * 1000;

let aria2Available: boolean | null = null;

async function getAria2Available(): Promise<boolean> {
  if (aria2Available === null) {
    aria2Available = await hasAria2();
    logger.info({ aria2Available }, "aria2 availability checked");
  }
  return aria2Available;
}

interface PendingPrompt {
  id: string;
  url: string;
  defaultName: string;
  size: number;
  contentType?: string;
  promptMsgId: number;
  chatKey: string;
  createdAt: number;
}

interface PendingRename {
  promptId: string;
  url: string;
  defaultName: string;
  promptMsgId: number;
  createdAt: number;
}

const promptsById = new Map<string, PendingPrompt>();
const renameByChat = new Map<string, PendingRename>();

function makeId(): string {
  return randomBytes(6).toString("hex");
}

function chatKey(event: NewMessageEvent | CallbackQueryEvent): string | null {
  // NewMessage uses message.chatId; CallbackQuery uses .chatId getter.
  // Both return BigInteger.
  const id =
    "message" in event && event.message
      ? event.message.chatId
      : (event as CallbackQueryEvent).chatId;
  if (!id) return null;
  return id.toString();
}

function sanitizeFilename(input: string): string {
  const cleaned = filenamify(input.trim(), { replacement: "_" }).slice(0, 200);
  return cleaned.length > 0 ? cleaned : "download";
}

function pruneExpired(): void {
  const now = Date.now();
  for (const [k, v] of promptsById) {
    if (now - v.createdAt > PENDING_TTL_MS) promptsById.delete(k);
  }
  for (const [k, v] of renameByChat) {
    if (now - v.createdAt > PENDING_TTL_MS) renameByChat.delete(k);
  }
}

export function getWelcomeMessage(): string {
  return [
    "👋 <b>URL → Telegram Uploader</b>",
    "",
    "Send any direct download URL and I'll download it at full speed and send it back here.",
    "",
    "<b>Commands</b>",
    "• <code>/start</code> — show this help",
    "• <code>/help</code> — same as /start",
    "• <code>/cancel</code> — cancel a pending rename or upload prompt",
    "",
    "<b>How it works</b>",
    "1. Paste a URL — I'll inspect it and show the detected filename",
    "2. Tap <b>✅ Use this name</b> to keep it, <b>✏️ Rename</b> to change it (handy when a site serves a video as <code>.bin</code>), or <b>❌ Cancel</b>",
    "3. I'll download with up to 16 parallel connections (aria2)",
    "4. Then upload with 16 parallel workers and send the file here with live progress",
    "",
    "<b>Big files</b>",
    `Files larger than ~2 GB are split into multi-part uploads automatically (each part ≤ ${prettyBytes(MAX_PART_BYTES)}). Re-join later with <code>cat file.part*</code> or 7-Zip.`,
    "",
    `Hard ceiling per URL: <b>${prettyBytes(ABSOLUTE_MAX_BYTES)}</b>.`,
    "",
    "<b>Videos</b> get proper duration & dimensions so playback works correctly.",
  ].join("\n");
}

function buildPromptButtons(id: string) {
  return [
    [
      Button.inline("✅ Use this name", Buffer.from(`ok:${id}`)),
      Button.inline("✏️ Rename", Buffer.from(`rn:${id}`)),
    ],
    [Button.inline("❌ Cancel", Buffer.from(`cn:${id}`))],
  ];
}

function buildPromptText(probe: ProbeResult, url: string): string {
  const sizeText = probe.size > 0 ? prettyBytes(probe.size) : "unknown";
  const splitNote =
    probe.size > MAX_PART_BYTES
      ? `\n\n📦 This is larger than 2 GB — it will be split into ${Math.ceil(
          probe.size / MAX_PART_BYTES,
        )} parts before upload.`
      : "";
  return [
    `📥 <b>Detected</b>`,
    `<code>${escapeHtml(probe.fileName)}</code>`,
    `Size: <b>${sizeText}</b>`,
    probe.contentType ? `Type: <code>${escapeHtml(probe.contentType)}</code>` : "",
    `🔗 <a href="${escapeHtml(url)}">source</a>${splitNote}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function handleMessage(
  client: TelegramClient,
  event: NewMessageEvent,
): Promise<void> {
  pruneExpired();
  const message = event.message;
  if (!message || message.out) return;
  const text = (message.text ?? "").trim();
  if (!text) return;

  const peerEntity = await message.getInputChat();
  if (!peerEntity) return;
  const peer = peerEntity as unknown as Api.TypeInputPeer;
  const key = chatKey(event);

  // Awaiting a typed-in new filename?
  if (key) {
    const pending = renameByChat.get(key);
    if (pending) {
      const cmd = text.toLowerCase();
      if (cmd === "/cancel") {
        renameByChat.delete(key);
        await client.sendMessage(peer, { message: "❌ Cancelled." });
        return;
      }
      if (URL_REGEX.test(text)) {
        // user pasted a new URL instead — drop the rename request and treat as new
        renameByChat.delete(key);
      } else if (text.startsWith("/")) {
        await client.sendMessage(peer, {
          message:
            "I'm waiting for a new filename. Send the filename (with extension) or <code>/cancel</code>.",
          parseMode: "html",
        });
        return;
      } else {
        let newName = sanitizeFilename(text);
        if (!path.extname(newName)) {
          const defaultExt = path.extname(pending.defaultName);
          if (defaultExt) newName += defaultExt;
        }
        renameByChat.delete(key);
        await processUrl(client, peer, pending.url, newName);
        return;
      }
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
    if (key) renameByChat.delete(key);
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

  await promptForUrl(client, event, match[1]!);
}

async function promptForUrl(
  client: TelegramClient,
  event: NewMessageEvent,
  url: string,
): Promise<void> {
  const message = event.message;
  const peerEntity = await message.getInputChat();
  if (!peerEntity) return;
  const peer = peerEntity as unknown as Api.TypeInputPeer;
  const key = chatKey(event);
  if (!key) return;

  const probing = await client.sendMessage(peer, {
    message: `🔍 Inspecting URL...`,
    parseMode: "html",
    linkPreview: false,
  });

  let probe: ProbeResult;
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

  if (probe.size > 0 && probe.size > ABSOLUTE_MAX_BYTES) {
    await client.editMessage(peer, {
      message: probing.id,
      text: `❌ File is too large.\n\nDetected: <b>${prettyBytes(
        probe.size,
      )}</b>\nMax: <b>${prettyBytes(ABSOLUTE_MAX_BYTES)}</b>`,
      parseMode: "html",
    });
    return;
  }

  const id = makeId();
  promptsById.set(id, {
    id,
    url,
    defaultName: probe.fileName,
    size: probe.size,
    contentType: probe.contentType,
    promptMsgId: probing.id,
    chatKey: key,
    createdAt: Date.now(),
  });

  await client.editMessage(peer, {
    message: probing.id,
    text: buildPromptText(probe, url),
    parseMode: "html",
    linkPreview: false,
    buttons: buildPromptButtons(id),
  });
}

export async function handleCallback(
  client: TelegramClient,
  event: CallbackQueryEvent,
): Promise<void> {
  pruneExpired();
  const data = event.data;
  if (!data) return;
  const dataStr = data.toString("utf8");
  const sep = dataStr.indexOf(":");
  if (sep === -1) return;
  const action = dataStr.slice(0, sep);
  const id = dataStr.slice(sep + 1);

  const prompt = promptsById.get(id);
  if (!prompt) {
    await event.answer({ message: "This prompt has expired.", alert: true });
    return;
  }

  const peerEntity = await event.getInputChat();
  if (!peerEntity) return;
  const peer = peerEntity as unknown as Api.TypeInputPeer;
  const key = chatKey(event);

  switch (action) {
    case "ok": {
      promptsById.delete(id);
      await event.answer({ message: "Starting download..." });
      try {
        await client.editMessage(peer, {
          message: prompt.promptMsgId,
          text: `📥 <b>Starting download</b>\n<code>${escapeHtml(prompt.defaultName)}</code>`,
          parseMode: "html",
          linkPreview: false,
          buttons: [],
        });
      } catch {
        // ignore
      }
      void processUrl(client, peer, prompt.url, prompt.defaultName);
      return;
    }
    case "rn": {
      promptsById.delete(id);
      if (key) {
        renameByChat.set(key, {
          promptId: id,
          url: prompt.url,
          defaultName: prompt.defaultName,
          promptMsgId: prompt.promptMsgId,
          createdAt: Date.now(),
        });
      }
      await event.answer({ message: "Send the new filename" });
      try {
        await client.editMessage(peer, {
          message: prompt.promptMsgId,
          text: [
            `✏️ <b>Send the new filename</b>`,
            `Default: <code>${escapeHtml(prompt.defaultName)}</code>`,
            ``,
            `Include the extension you want (e.g. <code>movie.mp4</code>).`,
            `If you skip the extension I'll keep the original.`,
            `Send <code>/cancel</code> to abort.`,
          ].join("\n"),
          parseMode: "html",
          linkPreview: false,
          buttons: [],
        });
      } catch {
        // ignore
      }
      return;
    }
    case "cn": {
      promptsById.delete(id);
      if (key) renameByChat.delete(key);
      await event.answer({ message: "Cancelled" });
      try {
        await client.editMessage(peer, {
          message: prompt.promptMsgId,
          text: `❌ Cancelled.`,
          parseMode: "html",
          buttons: [],
        });
      } catch {
        // ignore
      }
      return;
    }
    default:
      await event.answer({});
      return;
  }
}

async function processUrl(
  client: TelegramClient,
  peer: Api.TypeInputPeer,
  url: string,
  fileName: string,
): Promise<void> {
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
    const probe = await probeUrl(url);
    const expectedSize = probe.size;

    if (expectedSize > ABSOLUTE_MAX_BYTES) {
      await editStatus(
        `❌ File is too large (${prettyBytes(expectedSize)}). Hard ceiling is ${prettyBytes(
          ABSOLUTE_MAX_BYTES,
        )}.`,
      );
      return;
    }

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

    if (downloaded.size > ABSOLUTE_MAX_BYTES) {
      await editStatus(
        `❌ Downloaded file is over the hard ceiling (${prettyBytes(downloaded.size)}).`,
      );
      return;
    }

    const downloadElapsed = (Date.now() - downloadStartedAt) / 1000;
    const downloadSpeed = downloaded.size / Math.max(0.001, downloadElapsed);

    if (downloaded.size > MAX_PART_BYTES) {
      await uploadInParts(client, peer, editStatus, downloaded, {
        downloadSpeed,
        downloadElapsed,
        tempDir,
      });
    } else {
      await uploadSingle(client, peer, editStatus, downloaded, {
        downloadSpeed,
        downloadElapsed,
      });
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.error({ err, url, fileName }, "processUrl failed");
    await editStatus(
      `❌ <b>Failed</b>\n<code>${escapeHtml(errMsg.slice(0, 600))}</code>`,
    );
  } finally {
    try {
      await fsp.rm(tempDir, { recursive: true, force: true });
    } catch (err) {
      logger.warn({ err, tempDir }, "tempDir cleanup failed");
    }
  }
}

async function uploadSingle(
  client: TelegramClient,
  peer: Api.TypeInputPeer,
  editStatus: (html: string) => Promise<void>,
  downloaded: DownloadResult,
  meta: { downloadSpeed: number; downloadElapsed: number },
): Promise<void> {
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
        `Avg: ${prettyBytes(meta.downloadSpeed)}/s in ${meta.downloadElapsed.toFixed(1)}s`,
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
      `Avg: ${prettyBytes(meta.downloadSpeed)}/s in ${meta.downloadElapsed.toFixed(1)}s`,
      ``,
      `📤 Preparing upload (${UPLOAD_WORKERS} parallel workers)...`,
    ].join("\n"),
  );

  const uploadStartedAt = Date.now();
  const uploadThrottle = throttle<{ transferred: number; total: number }>(
    async (v) => {
      await editStatus(
        formatProgress({
          phase: "Uploading",
          fileName: downloaded.fileName,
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
    caption: `<code>${escapeHtml(downloaded.fileName)}</code>\n${prettyBytes(downloaded.size)}`,
    parseMode: "html",
    forceDocument: !isVideo && !isImage && !isAudio,
    supportsStreaming: isVideo,
    attributes,
    workers: UPLOAD_WORKERS,
    progressCallback: ((progress: number) => {
      const transferred = Math.round(progress * downloaded.size);
      uploadThrottle.schedule({
        transferred,
        total: downloaded.size,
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
    `⬇️ Download: ${prettyBytes(meta.downloadSpeed)}/s (${meta.downloadElapsed.toFixed(1)}s)`,
    `⬆️ Upload: ${prettyBytes(uploadSpeed)}/s (${uploadElapsed.toFixed(1)}s)`,
  ];
  if (isVideo && videoMeta) {
    summary.push(
      `🎬 Video: ${Math.round(videoMeta.duration)}s · ${videoMeta.width}×${videoMeta.height}`,
    );
  }
  await editStatus(summary.join("\n"));
}

async function uploadInParts(
  client: TelegramClient,
  peer: Api.TypeInputPeer,
  editStatus: (html: string) => Promise<void>,
  downloaded: DownloadResult,
  meta: { downloadSpeed: number; downloadElapsed: number; tempDir: string },
): Promise<void> {
  const partCount = Math.ceil(downloaded.size / MAX_PART_BYTES);
  await editStatus(
    [
      `✅ <b>Download complete</b>`,
      `<code>${escapeHtml(downloaded.fileName)}</code>`,
      `Size: ${prettyBytes(downloaded.size)}`,
      `Avg: ${prettyBytes(meta.downloadSpeed)}/s in ${meta.downloadElapsed.toFixed(1)}s`,
      ``,
      `📦 Splitting into ${partCount} parts (max ${prettyBytes(MAX_PART_BYTES)} each)...`,
    ].join("\n"),
  );

  const splitStarted = Date.now();
  const splitThrottle = throttle<{ written: number; total: number }>(
    async (v) => {
      const pct = v.total > 0 ? (v.written / v.total) * 100 : 0;
      await editStatus(
        [
          `📦 <b>Splitting</b>`,
          `<code>${escapeHtml(downloaded.fileName)}</code>`,
          `${prettyBytes(v.written)} / ${prettyBytes(v.total)} (${pct.toFixed(1)}%)`,
        ].join("\n"),
      );
    },
    PROGRESS_EDIT_INTERVAL_MS,
  );

  const parts = await splitFile({
    filePath: downloaded.filePath,
    baseName: downloaded.fileName,
    destDir: meta.tempDir,
    chunkSize: MAX_PART_BYTES,
    onProgress: (written, total) => splitThrottle.schedule({ written, total }),
  });
  await splitThrottle.flush();

  const splitElapsed = (Date.now() - splitStarted) / 1000;

  // Free up disk: remove the original whole file before uploading parts
  try {
    await fsp.unlink(downloaded.filePath);
  } catch {
    // ignore
  }

  await editStatus(
    [
      `✅ Split complete (${parts.length} parts in ${splitElapsed.toFixed(1)}s)`,
      `📤 Starting multi-part upload (${UPLOAD_WORKERS} workers per part)...`,
    ].join("\n"),
  );

  const uploadStartedAt = Date.now();
  let totalUploaded = 0;

  for (const part of parts) {
    const partStarted = Date.now();
    const partThrottle = throttle<{ transferred: number; total: number }>(
      async (v) => {
        const cumulative = totalUploaded + v.transferred;
        await editStatus(
          [
            `⬆️ <b>Uploading part ${part.index} / ${part.total}</b>`,
            `<code>${escapeHtml(part.fileName)}</code>`,
            formatProgress({
              phase: "Uploading",
              fileName: part.fileName,
              transferred: v.transferred,
              total: v.total,
              startedAt: partStarted,
            }),
            ``,
            `Total so far: ${prettyBytes(cumulative)} / ${prettyBytes(downloaded.size)}`,
          ].join("\n"),
        );
      },
      PROGRESS_EDIT_INTERVAL_MS,
    );

    const customFile = new CustomFile(part.fileName, part.size, part.filePath);
    await client.sendFile(peer, {
      file: customFile,
      caption: `<code>${escapeHtml(part.fileName)}</code>\nPart ${part.index} / ${part.total} · ${prettyBytes(part.size)}`,
      parseMode: "html",
      forceDocument: true,
      attributes: [
        new Api.DocumentAttributeFilename({ fileName: part.fileName }),
      ],
      workers: UPLOAD_WORKERS,
      progressCallback: ((progress: number) => {
        const transferred = Math.round(progress * part.size);
        partThrottle.schedule({ transferred, total: part.size });
      }) as never,
    });
    await partThrottle.flush();

    totalUploaded += part.size;

    // Free disk as we go
    try {
      await fsp.unlink(part.filePath);
    } catch {
      // ignore
    }
  }

  const uploadElapsed = (Date.now() - uploadStartedAt) / 1000;
  const uploadSpeed = downloaded.size / Math.max(0.001, uploadElapsed);

  await editStatus(
    [
      `✅ <b>Done!</b>`,
      `<code>${escapeHtml(downloaded.fileName)}</code>`,
      `Total: ${prettyBytes(downloaded.size)} in ${parts.length} parts`,
      ``,
      `⬇️ Download: ${prettyBytes(meta.downloadSpeed)}/s (${meta.downloadElapsed.toFixed(1)}s)`,
      `📦 Split: ${splitElapsed.toFixed(1)}s`,
      `⬆️ Upload: ${prettyBytes(uploadSpeed)}/s (${uploadElapsed.toFixed(1)}s)`,
      ``,
      `💡 Re-join with: <code>cat ${escapeHtml(path.basename(downloaded.fileName, path.extname(downloaded.fileName)))}.part*</code>`,
    ].join("\n"),
  );
}
