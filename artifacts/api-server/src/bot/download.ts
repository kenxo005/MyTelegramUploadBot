import { spawn } from "node:child_process";
import { createWriteStream, promises as fsp } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import got from "got";
import contentDisposition from "content-disposition";
import mimeTypes from "mime-types";
import filenamify from "filenamify";
import { logger } from "../lib/logger";

const ARIA2_BIN = "aria2c";

export type ProgressCallback = (transferred: number, total: number) => void;

export interface DownloadResult {
  filePath: string;
  fileName: string;
  size: number;
}

export async function probeUrl(
  url: string,
): Promise<{ fileName: string; size: number; contentType?: string }> {
  let head;
  try {
    head = await got.head(url, {
      followRedirect: true,
      throwHttpErrors: false,
      timeout: { request: 30_000 },
    });
  } catch (err) {
    logger.warn({ err, url }, "HEAD request failed, falling back");
    head = null;
  }

  let size = 0;
  let contentType: string | undefined;
  let fileName: string | undefined;

  if (head && head.statusCode < 400) {
    const lenHeader = head.headers["content-length"];
    if (lenHeader) size = Number(lenHeader);
    const ct = head.headers["content-type"];
    if (typeof ct === "string") contentType = ct.split(";")[0]!.trim();

    const cd = head.headers["content-disposition"];
    if (typeof cd === "string") {
      try {
        const parsed = contentDisposition.parse(cd);
        if (parsed.parameters && typeof parsed.parameters["filename"] === "string") {
          fileName = parsed.parameters["filename"] as string;
        }
      } catch {
        // ignore
      }
    }
  }

  if (!fileName) {
    try {
      const u = new URL(url);
      const last = u.pathname.split("/").filter(Boolean).pop();
      if (last) fileName = decodeURIComponent(last);
    } catch {
      // ignore
    }
  }

  if (!fileName || fileName.length === 0) {
    fileName = "download";
  }

  // Add an extension from content-type if missing
  if (!path.extname(fileName) && contentType) {
    const ext = mimeTypes.extension(contentType);
    if (ext) fileName = `${fileName}.${ext}`;
  }

  fileName = filenamify(fileName, { replacement: "_" }).slice(0, 200);

  return { fileName, size, contentType };
}

export async function hasAria2(): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn(ARIA2_BIN, ["--version"], { stdio: "ignore" });
    p.once("error", () => resolve(false));
    p.once("exit", (code) => resolve(code === 0));
  });
}

/**
 * High-speed download using aria2c with 16 parallel connections.
 * aria2c can saturate gigabit links far better than a single HTTP stream.
 */
export async function downloadWithAria2(opts: {
  url: string;
  destDir: string;
  fileName: string;
  expectedSize: number;
  onProgress: ProgressCallback;
}): Promise<DownloadResult> {
  const { url, destDir, fileName, expectedSize, onProgress } = opts;
  const finalPath = path.join(destDir, fileName);

  const args = [
    "--file-allocation=none",
    "--summary-interval=1",
    "--console-log-level=warn",
    "--download-result=hide",
    "-x",
    "16",
    "-s",
    "16",
    "-k",
    "1M",
    "--max-tries=5",
    "--retry-wait=2",
    "--allow-overwrite=true",
    "--auto-file-renaming=false",
    "--dir",
    destDir,
    "--out",
    fileName,
    url,
  ];

  return new Promise<DownloadResult>((resolve, reject) => {
    const proc = spawn(ARIA2_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";

    let pollTimer: NodeJS.Timeout | null = null;
    const poll = async () => {
      try {
        const stat = await fsp.stat(finalPath);
        onProgress(stat.size, expectedSize);
      } catch {
        // file may not exist yet
      }
    };
    pollTimer = setInterval(() => {
      void poll();
    }, 500);

    proc.stdout.on("data", () => {
      // we don't parse aria2 stdout; we use file size polling for progress
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.once("error", (err) => {
      if (pollTimer) clearInterval(pollTimer);
      reject(err);
    });

    proc.once("exit", async (code) => {
      if (pollTimer) clearInterval(pollTimer);
      if (code !== 0) {
        reject(new Error(`aria2c exited with code ${code}: ${stderr.slice(-500)}`));
        return;
      }
      try {
        const stat = await fsp.stat(finalPath);
        onProgress(stat.size, stat.size);
        resolve({ filePath: finalPath, fileName, size: stat.size });
      } catch (err) {
        reject(err as Error);
      }
    });
  });
}

/**
 * Streaming download using got. Reliable fallback when aria2c is unavailable.
 */
export async function downloadWithGot(opts: {
  url: string;
  destDir: string;
  fileName: string;
  expectedSize: number;
  onProgress: ProgressCallback;
}): Promise<DownloadResult> {
  const { url, destDir, fileName, expectedSize, onProgress } = opts;
  const finalPath = path.join(destDir, fileName);

  const stream = got.stream(url, {
    timeout: { request: 0 },
    retry: { limit: 3 },
  });

  let total = expectedSize;
  stream.on("response", (res) => {
    const len = res.headers["content-length"];
    if (len) total = Number(len);
  });
  stream.on("downloadProgress", (p: { transferred: number; total?: number }) => {
    if (p.total) total = p.total;
    onProgress(p.transferred, total);
  });

  await pipeline(stream, createWriteStream(finalPath));

  const stat = await fsp.stat(finalPath);
  return { filePath: finalPath, fileName, size: stat.size };
}

export async function downloadFile(opts: {
  url: string;
  destDir: string;
  fileName: string;
  expectedSize: number;
  onProgress: ProgressCallback;
  preferAria2: boolean;
}): Promise<DownloadResult> {
  if (opts.preferAria2) {
    try {
      return await downloadWithAria2(opts);
    } catch (err) {
      logger.warn({ err }, "aria2c download failed, falling back to got");
    }
  }
  return downloadWithGot(opts);
}
