import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { appendHistory, latestByProfile, loadHistory, type HistoryEntry } from "../src/history.js";
import { formatBytes, formatRelativeTime } from "../src/text.js";

test("formatBytes 与 formatRelativeTime 格式化边界正确", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(2 * 1024 * 1024), "2.0 MB");
  assert.equal(formatBytes(3 * 1024 ** 3), "3.00 GB");

  const now = new Date("2026-12-07T12:00:00+08:00").getTime();
  assert.equal(formatRelativeTime(now - 10_000, now), "刚刚");
  assert.equal(formatRelativeTime(now - 5 * 60_000, now), "5 分钟前");
  assert.equal(formatRelativeTime(now - 3 * 3_600_000, now), "3 小时前");
  assert.equal(formatRelativeTime(now - 2 * 86_400_000, now), "2 天前");
  assert.equal(formatRelativeTime(now - 45 * 86_400_000, now), "2026-10-23");
});

test("发布历史原子写入 0600、自动截断、损坏容错与 latestByProfile", async () => {
  const temporary = await mkdtemp(path.join(tmpdir(), "code-deploy-history-test-"));
  try {
    const file = path.join(temporary, "nested/history.json");
    assert.deepEqual(await loadHistory(file), []);

    const make = (id: string, profileId: string, timestamp: number, status: HistoryEntry["status"] = "success"): HistoryEntry => ({
      id, profileId, profileName: profileId, timestamp, status, durationMs: 1200, remoteDirs: ["/srv/app"]
    });

    await appendHistory(make("1", "prod", 1000), file, 2);
    await appendHistory(make("2", "test", 2000, "error"), file, 2);
    const list = await appendHistory(make("3", "prod", 3000), file, 2);
    assert.deepEqual(list.map(item => item.id), ["3", "2"]);

    const mode = (await stat(file)).mode & 0o777;
    if (process.platform === "win32") assert.equal(mode & 0o200, 0o200);
    else assert.equal(mode, 0o600);

    const latest = latestByProfile(list);
    assert.equal(latest.get("prod")?.id, "3");
    assert.equal(latest.get("test")?.id, "2");

    await writeFile(file, "{broken");
    assert.deepEqual(await loadHistory(file), []);
    assert.match(await readFile(file, "utf8"), /broken/);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
