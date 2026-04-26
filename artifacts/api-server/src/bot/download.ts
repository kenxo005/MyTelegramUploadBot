import { spawn } from "node:child_process";
import type { JobController } from "./jobController";
import { CancellationError } from "./jobController";
import { createWriteStream, promises as fsp } from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import got from "got";
import contentDisposition from "content-disposition";
import mimeTypes from "mime-types";
import filenamify from "filenamify";
import { logger } from "../lib/logger";

const ARIA2_BIN = "aria2c";

// A realistic browser UA — many CDNs reject default Node/aria2 UAs.
const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

const BROWSER_HEADERS: Record<string, string> = {
  "user-agent": BROWSER_UA,
  accept: "*/*",
  "accept-language": "en-US,en;q=0.9",
};

export type ProgressCallback = (transferred: number, total: number) => void;

export interface DownloadResult {
  filePath: string;
  fileName: string;
  size: number;
}

export interface ProbeResult {
  fileName: string;
  size: number;
  contentType?: string;
}

function extractFilenameFromHeaders(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const cd = headers["content-disposition"];
  if (typeof cd !== "string") return undefined;
  try {
    const parsed = contentDisposition.parse(cd);
    const fn = parsed.parameters?.["filename"];
    if (typeof fn === "string" && fn.length > 0) return fn;
  } catch {
    // ignore
  }
  return undefined;
}

function fileNameFromUrl(url: string): string | undefined {
  try {
    const u = new URL(url);
    const last = u.pathname.split("/").filter(Boolean).pop();
    if (!last) return undefined;
    return decodeURIComponent(last);
  } catch {
    return undefined;
  }
}

function maybeAddExtension(name: string, contentType?: string): string {
  if (path.extname(name)) return name;
  if (!contentType) return name;
  const ext = mimeTypes.extension(contentType);
  if (!ext) return name;
  return `${name}.${ext}`;
}

export async function probeUrl(url: string): Promise<ProbeResult> {
  let size = 0;
  let contentType: string | undefined;
  let fileName: string | undefined;
  let lastError: string | undefined;

  // Try HEAD first
  try {
    const head = await got.head(url, {
      followRedirect: true,
      throwHttpErrors: false,
      timeout: { request: 30_000 },
      headers: BROWSER_HEADERS,
    });
    if (head.statusCode < 400) {
      const lenHeader = head.headers["content-length"];
      if (lenHeader) size = Number(lenHeader);
      const ct = head.headers["content-type"];
      if (typeof ct === "string") contentType = ct.split(";")[0]!.trim();
      fileName = extractFilenameFromHeaders(head.headers);
    } else {
      lastError = `HEAD returned ${head.statusCode}`;
    }
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    logger.warn({ err, url }, "HEAD failed, will try GET range");
  }

  // If HEAD didn't give us a size or filename, try GET with a Range probe (1 byte)
  if (size === 0 || !fileName) {
    try {
      const res = await got(url, {
        method: "GET",
        followRedirect: true,
        throwHttpErrors: false,
        timeout: { request: 30_000 },
        headers: { ...BROWSER_HEADERS, range: "bytes=0-0" },
      });
      if (res.statusCode < 400) {
        const range = res.headers["content-range"];
        if (typeof range === "string") {
          // bytes 0-0/12345
          const slash = range.lastIndexOf("/");
          if (slash !== -1) {
            const total = Number(range.slice(slash + 1));
            if (Number.isFinite(total)) size = total;
          }
        } else {
          const lenHeader = res.headers["content-length"];
          if (lenHeader && size === 0) size = Number(lenHeader);
        }
        const ct = res.headers["content-type"];
        if (typeof ct === "string" && !contentType)
          contentType = ct.split(";")[0]!.trim();
        if (!fileName) fileName = extractFilenameFromHeaders(res.headers);
      } else if (!lastError) {
        lastError = `GET range returned ${res.statusCode}`;
      }
    } catch (err) {
      logger.warn({ err, url }, "GET range probe failed");
      if (!lastError) lastError = err instanceof Error ? err.message : String(err);
    }
  }

  if (!fileName) fileName = fileNameFromUrl(url);
  if (!fileName || fileName.length === 0) fileName = "download";
  fileName = maybeAddExtension(fileName, contentType);
  fileName = filenamify(fileName, { replacement: "_" }).slice(0, 200);

  if (!Number.isFinite(size) || size < 0) size = 0;

  if (size === 0 && lastError) {
    // Surface the probe error in the result so callers can warn the user;
    // it's still legal to attempt the download with unknown size.
    logger.info({ url, lastError }, "probe completed without size");
  }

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
 * Sends a browser-like User-Agent so picky CDNs don't reject the request.
 */
export async function downloadWithAria2(opts: {
  url: string;
  destDir: string;
  fileName: string;
  expectedSize: number;
  onProgress: ProgressCallback;
  controller?: JobController;
}): Promise<DownloadResult> {
  const { url, destDir, fileName, expectedSize, onProgress, controller } = opts;
  if (controller) controller.throwIfCancelled();
  const finalPath = path.join(destDir, fileName);

  const args = [
    "--file-allocation=none",
    "--summary-interval=1",
    "--console-log-level=warn",
    "--download-result=hide",
    "--check-certificate=true",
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
    `--user-agent=${BROWSER_UA}`,
    "--header=Accept: */*",
    "--header=Accept-Language: en-US,en;q=0.9",
    "--dir",
    destDir,
    "--out",
    fileName,
    url,
  ];

  return new Promise<DownloadResult>((resolve, reject) => {
    const proc = spawn(ARIA2_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let stdoutBuf = "";
    let cancelled = false;
    // Last accurate "completed bytes" parsed from aria2c stdout; preferred over
    // fs.stat.size because aria2c writes to multiple offsets via pwrite, which
    // makes the file appear at near-full size immediately (sparse holes).
    let parsedCompleted = 0;
    let parsedTotal = 0;

    if (controller) {
      controller.onCancel(() => {
        cancelled = true;
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      });
    }

    let pollTimer: NodeJS.Timeout | null = null;
    const poll = async () => {
      try {
        const stat = await fsp.stat(finalPath);
        // Prefer aria2c's parsed "completed" counter when we have one.
        // Otherwise fall back to actual on-disk allocation (blocks * 512),
        // which is sparse-aware. stat.size is unreliable here because aria2
        // pwrites at high offsets early, inflating apparent size.
        const actualOnDisk = (stat.blocks ?? 0) * 512;
        const transferred =
          parsedCompleted > 0
            ? parsedCompleted
            : Math.min(actualOnDisk, expectedSize || actualOnDisk);
        const total = parsedTotal > 0 ? parsedTotal : expectedSize;
        onProgress(transferred, total);
      } catch {
        // file may not exist yet
      }
    };
    pollTimer = setInterval(() => {
      void poll();
    }, 500);

    proc.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf += chunk.toString();
      // Keep only the last few KB to avoid unbounded growth on long downloads.
      if (stdoutBuf.length > 8192) stdoutBuf = stdoutBuf.slice(-8192);
      // aria2c summary line example:
      //   [#abc123 1.2GiB/7.4GiB(16%) CN:16 DL:50MiB ETA:2m]
      // We scan ALL matches in the buffer and take the latest.
      const re =
        /\[#[^\s]+\s+([\d.]+)([KMGTP]?i?B)\/([\d.]+)([KMGTP]?i?B)/g;
      let m: RegExpExecArray | null;
      let last: RegExpExecArray | null = null;
      while ((m = re.exec(stdoutBuf)) !== null) last = m;
      if (last) {
        const completed = parseAriaSize(last[1]!, last[2]!);
        const total = parseAriaSize(last[3]!, last[4]!);
        if (completed > 0) parsedCompleted = completed;
        if (total > 0) parsedTotal = total;
      }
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
      if (cancelled) {
        reject(new CancellationError());
        return;
      }
      if (code !== 0) {
        reject(
          new Error(
            `aria2c exited with code ${code}: ${stderr.slice(-500) || "no stderr"}`,
          ),
        );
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

function parseAriaSize(num: string, unit: string): number {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  const u = unit.toUpperCase();
  const mult: Record<string, number> = {
    B: 1,
    KIB: 1024,
    MIB: 1024 ** 2,
    GIB: 1024 ** 3,
    TIB: 1024 ** 4,
    PIB: 1024 ** 5,
    KB: 1000,
    MB: 1000 ** 2,
    GB: 1000 ** 3,
    TB: 1000 ** 4,
    PB: 1000 ** 5,
  };
  return n * (mult[u] ?? 1);
}

/**
 * Streaming download using got. Reliable fallback when aria2c is unavailable
 * or the URL refuses parallel range requests.
 */
export async function downloadWithGot(opts: {
  url: string;
  destDir: string;
  fileName: string;
  expectedSize: number;
  onProgress: ProgressCallback;
  controller?: JobController;
}): Promise<DownloadResult> {
  const { url, destDir, fileName, expectedSize, onProgress, controller } = opts;
  if (controller) controller.throwIfCancelled();
  const finalPath = path.join(destDir, fileName);

  // Note: no `request` timeout — large downloads must be allowed to take hours.
  // Newer got versions treat `request: 0` as "0ms = immediate timeout" instead
  // of "no timeout", so we just omit the field.
  const stream = got.stream(url, {
    retry: { limit: 3 },
    headers: BROWSER_HEADERS,
  });

  if (controller) {
    controller.onCancel(() => {
      try {
        stream.destroy(new CancellationError());
      } catch {
        // ignore
      }
    });
  }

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

/**
 * Returns true when an incoming size is "close enough" to the probed/expected size.
 * Some servers report slightly different Content-Length than the actual byte count
 * (e.g. transfer-encoding shenanigans), so we allow a 1% tolerance.
 *
 * If the expected size is unknown (0), we accept anything > 0.
 */
function isCompleteSize(actual: number, expected: number): boolean {
  if (actual <= 0) return false;
  if (expected <= 0) return true;
  return actual >= expected * 0.99;
}

export async function downloadFile(opts: {
  url: string;
  destDir: string;
  fileName: string;
  expectedSize: number;
  onProgress: ProgressCallback;
  preferAria2: boolean;
  controller?: JobController;
}): Promise<DownloadResult> {
  const finalPath = path.join(opts.destDir, opts.fileName);
  const errors: string[] = [];

  if (opts.preferAria2) {
    try {
      const r = await downloadWithAria2(opts);
      if (isCompleteSize(r.size, opts.expectedSize)) return r;
      const msg = `aria2c finished but file is ${r.size} bytes (expected ~${opts.expectedSize}). The server likely returned an error response. Retrying with single-stream...`;
      logger.warn(msg);
      errors.push(msg);
      // Wipe the bad file so got can write fresh.
      try {
        await fsp.unlink(finalPath);
      } catch {
        // ignore
      }
    } catch (err) {
      if (err instanceof CancellationError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn({ err }, "aria2c download failed, falling back to got");
      errors.push(`aria2: ${msg}`);
      try {
        await fsp.unlink(finalPath);
      } catch {
        // ignore
      }
    }
  }

  try {
    const r = await downloadWithGot(opts);
    if (isCompleteSize(r.size, opts.expectedSize)) return r;
    errors.push(
      `got: returned ${r.size} bytes, expected ~${opts.expectedSize}. The URL may be expired or the server is returning an error.`,
    );
  } catch (err) {
    if (err instanceof CancellationError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    errors.push(`got: ${msg}`);
  }

  throw new Error(
    `Download incomplete after all attempts.\n${errors.join("\n")}`,
  );
}
