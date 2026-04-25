import { spawn } from "node:child_process";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promises as fsp } from "node:fs";
import { logger } from "../lib/logger";

export interface VideoMeta {
  duration: number;
  width: number;
  height: number;
}

/**
 * Extracts video duration and dimensions using ffprobe.
 * Returns null when the file is not a video or ffprobe fails.
 */
export async function probeVideo(filePath: string): Promise<VideoMeta | null> {
  return new Promise((resolve) => {
    const proc = spawn(
      "ffprobe",
      [
        "-v",
        "error",
        "-select_streams",
        "v:0",
        "-show_entries",
        "format=duration:stream=width,height,duration",
        "-of",
        "json",
        filePath,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    proc.once("error", (err) => {
      logger.warn({ err }, "ffprobe spawn failed");
      resolve(null);
    });

    proc.once("exit", (code) => {
      if (code !== 0) {
        logger.warn({ code, stderr: stderr.slice(-200) }, "ffprobe exit non-zero");
        resolve(null);
        return;
      }
      try {
        const data = JSON.parse(stdout) as {
          streams?: Array<{ width?: number; height?: number; duration?: string }>;
          format?: { duration?: string };
        };
        const stream = data.streams?.[0];
        if (!stream || !stream.width || !stream.height) {
          resolve(null);
          return;
        }
        const durStr = data.format?.duration ?? stream.duration;
        const duration = durStr !== undefined ? Number(durStr) : NaN;
        if (!Number.isFinite(duration) || duration <= 0) {
          resolve({ duration: 0, width: stream.width, height: stream.height });
          return;
        }
        resolve({
          duration,
          width: stream.width,
          height: stream.height,
        });
      } catch (err) {
        logger.warn({ err }, "ffprobe parse failed");
        resolve(null);
      }
    });
  });
}

/**
 * Generates a JPEG thumbnail at ~10% into the video, scaled to max 320px wide.
 * Returns the absolute path to the thumb on success, or null on failure.
 *
 * Telegram requires JPEG, ≤200KB, and recommends ≤320×320 for video thumbs.
 */
export async function generateThumbnail(opts: {
  videoPath: string;
  duration: number;
  destDir: string;
}): Promise<string | null> {
  const { videoPath, duration, destDir } = opts;
  const seek = duration > 2 ? Math.max(1, Math.floor(duration * 0.1)) : 0;
  const thumbPath = path.join(destDir, `thumb-${randomUUID()}.jpg`);

  const ok = await new Promise<boolean>((resolve) => {
    const proc = spawn(
      "ffmpeg",
      [
        "-y",
        "-ss",
        String(seek),
        "-i",
        videoPath,
        "-frames:v",
        "1",
        "-vf",
        "scale='min(320,iw)':-2",
        "-q:v",
        "5",
        "-f",
        "mjpeg",
        thumbPath,
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    proc.once("error", () => resolve(false));
    proc.once("exit", (code) => {
      if (code !== 0) {
        logger.warn({ code, stderr: stderr.slice(-200) }, "thumb ffmpeg failed");
        resolve(false);
        return;
      }
      resolve(true);
    });
  });

  if (!ok) {
    try {
      await fsp.unlink(thumbPath);
    } catch {
      // ignore
    }
    return null;
  }

  try {
    const stat = await fsp.stat(thumbPath);
    // Hard cap at 200KB to satisfy Telegram.
    if (stat.size > 200 * 1024) {
      // Re-encode at lower quality if needed.
      await new Promise<void>((resolve) => {
        const proc = spawn(
          "ffmpeg",
          [
            "-y",
            "-i",
            thumbPath,
            "-vf",
            "scale='min(320,iw)':-2",
            "-q:v",
            "10",
            thumbPath + ".small.jpg",
          ],
          { stdio: "ignore" },
        );
        proc.once("error", () => resolve());
        proc.once("exit", () => resolve());
      });
      try {
        await fsp.rename(thumbPath + ".small.jpg", thumbPath);
      } catch {
        // ignore
      }
    }
  } catch {
    return null;
  }

  return thumbPath;
}
