import { spawn } from "node:child_process";
import { logger } from "../lib/logger";

const YTDLP_BIN = "yt-dlp";

const BROWSER_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

let cachedAvailable: boolean | null = null;

export async function hasYtDlp(): Promise<boolean> {
  if (cachedAvailable !== null) return cachedAvailable;
  cachedAvailable = await new Promise<boolean>((resolve) => {
    const p = spawn(YTDLP_BIN, ["--version"], { stdio: "ignore" });
    p.once("error", () => resolve(false));
    p.once("exit", (code) => resolve(code === 0));
  });
  return cachedAvailable;
}

export interface ExtractedMedia {
  /** A direct media URL we can hand to aria2/got. */
  url: string;
  /** Suggested filename including extension. */
  fileName: string;
  /** Optional title from the page. */
  title?: string;
  /** Resolved extractor name (e.g. "youtube"). */
  extractor?: string;
}

interface YtDlpJson {
  url?: string;
  ext?: string;
  title?: string;
  extractor?: string;
  extractor_key?: string;
  filename?: string;
  _filename?: string;
  requested_formats?: Array<{ url?: string; ext?: string }>;
  formats?: Array<{ url?: string; ext?: string; format_id?: string; protocol?: string; vcodec?: string; acodec?: string; filesize?: number }>;
}

function sanitizeName(name: string): string {
  return name.replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 180);
}

/**
 * Resolves a page URL (e.g. a video site) into a direct media URL using yt-dlp.
 * Returns null if no suitable extractor exists for this URL.
 *
 * Uses `-f best` (single file with audio+video) to avoid HLS/DASH streams that
 * would require ffmpeg muxing — those don't translate to a single direct URL.
 */
export async function extractDirectUrl(
  pageUrl: string,
): Promise<ExtractedMedia | null> {
  if (!(await hasYtDlp())) return null;

  return new Promise((resolve) => {
    const args = [
      "--no-warnings",
      "--no-playlist",
      "--no-call-home",
      "--quiet",
      "--print-json",
      "--skip-download",
      "--user-agent",
      BROWSER_UA,
      // Prefer single-file MP4 ≤ 1080p; fall back to any progressive stream.
      "-f",
      "best[protocol^=http][protocol!=m3u8][protocol!=m3u8_native][ext=mp4]/best[protocol^=http][protocol!=m3u8][protocol!=m3u8_native]/best",
      pageUrl,
    ];

    const proc = spawn(YTDLP_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const killTimer = setTimeout(() => {
      proc.kill("SIGKILL");
    }, 60_000);

    proc.stdout.on("data", (c: Buffer) => {
      stdout += c.toString();
    });
    proc.stderr.on("data", (c: Buffer) => {
      stderr += c.toString();
    });
    proc.once("error", (err) => {
      clearTimeout(killTimer);
      logger.warn({ err }, "yt-dlp spawn failed");
      resolve(null);
    });
    proc.once("exit", (code) => {
      clearTimeout(killTimer);
      if (code !== 0) {
        const tail = stderr.slice(-300);
        // "Unsupported URL" means this isn't a known video site — not an error.
        if (/Unsupported URL/i.test(tail)) {
          resolve(null);
          return;
        }
        logger.warn({ code, stderr: tail }, "yt-dlp exit non-zero");
        resolve(null);
        return;
      }
      try {
        // First non-empty JSON line.
        const line = stdout.split(/\r?\n/).find((l) => l.trim().startsWith("{"));
        if (!line) {
          resolve(null);
          return;
        }
        const data = JSON.parse(line) as YtDlpJson;

        let url = data.url;
        let ext = data.ext;
        // requested_formats appears for merged HLS/DASH — those won't be a direct URL.
        if (!url && data.formats && data.formats.length > 0) {
          // Pick the best progressive http format with both video and audio.
          const candidates = data.formats.filter(
            (f) =>
              f.url &&
              f.protocol &&
              /^https?$/.test(f.protocol) &&
              f.vcodec &&
              f.vcodec !== "none" &&
              f.acodec &&
              f.acodec !== "none",
          );
          const pick =
            candidates.sort((a, b) => (b.filesize ?? 0) - (a.filesize ?? 0))[0] ??
            data.formats.find((f) => f.url && /^https?$/.test(f.protocol ?? ""));
          if (pick) {
            url = pick.url;
            ext = pick.ext ?? ext;
          }
        }
        if (!url) {
          resolve(null);
          return;
        }

        const title = data.title ?? data.extractor_key ?? data.extractor ?? "video";
        const fileName = sanitizeName(`${title}.${ext ?? "mp4"}`);

        resolve({
          url,
          fileName,
          title: data.title,
          extractor: data.extractor_key ?? data.extractor,
        });
      } catch (err) {
        logger.warn({ err }, "yt-dlp JSON parse failed");
        resolve(null);
      }
    });
  });
}
