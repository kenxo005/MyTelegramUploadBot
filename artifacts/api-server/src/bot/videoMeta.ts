import { spawn } from "node:child_process";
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
