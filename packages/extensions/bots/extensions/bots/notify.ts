// Best-effort macOS desktop notifications behind an injectable seam.
// Sanitizes text before passing to osascript and never throws if notifications fail.
import { execFile } from "node:child_process";
import { stripControlChars } from "./types.ts";

export interface DesktopNotifier {
  notify(title: string, body: string): void;
}

export function escapeAppleScriptString(text: string): string {
  return stripControlChars(text)
    .replace(/[\r\n]+/g, " ")
    .slice(0, 240)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
}

export function createDesktopNotifier(platform: NodeJS.Platform = process.platform): DesktopNotifier {
  return {
    notify(title: string, body: string) {
      if (platform !== "darwin") return;
      const safeTitle = escapeAppleScriptString(title);
      const safeBody = escapeAppleScriptString(body);
      const script = `display notification "${safeBody}" with title "${safeTitle}"`;
      try {
        const child = execFile("osascript", ["-e", script], { timeout: 3000 }, () => {
          // Best-effort: ignore failures (headless CI, missing GUI session, etc.)
        });
        child.unref?.();
      } catch {
        // Best-effort only.
      }
    },
  };
}
