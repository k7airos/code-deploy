import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { configFile } from "./config.js";

export const historyFile = path.join(path.dirname(configFile), "history.json");
export const resolveHistoryFile = () => path.join(path.dirname(process.env.CODE_DEPLOY_CONFIG || configFile), "history.json");

export type HistoryEntry = {
  id: string;
  profileId: string;
  profileName: string;
  timestamp: number;
  status: "success" | "error" | "cancelled";
  durationMs: number;
  branch?: string;
  commit?: string;
  fileCount?: number;
  outputBytes?: number;
  archiveBytes?: number;
  uploadBytesPerSec?: number;
  remoteDirs: string[];
  error?: string;
};

// 发布历史仅作观测记录，损坏或不可读时静默回退为空列表，不阻断主流程。
export async function loadHistory(file = resolveHistoryFile()): Promise<HistoryEntry[]> {
  try {
    const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is HistoryEntry =>
      Boolean(item && typeof item === "object" && typeof (item as HistoryEntry).id === "string" && typeof (item as HistoryEntry).timestamp === "number")
    );
  } catch {
    return [];
  }
}

export async function appendHistory(entry: HistoryEntry, file = resolveHistoryFile(), limit = 50): Promise<HistoryEntry[]> {
  const existing = await loadHistory(file);
  const next = [entry, ...existing].slice(0, Math.max(1, limit));
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, file);
  await chmod(file, 0o600);
  return next;
}

export function latestByProfile(entries: HistoryEntry[]): Map<string, HistoryEntry> {
  const map = new Map<string, HistoryEntry>();
  for (const entry of entries) {
    if (!map.has(entry.profileId)) map.set(entry.profileId, entry);
  }
  return map;
}
