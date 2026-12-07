import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { stringWidth, truncate, wrapText } from "../src/text.js";
import { HistoryView, JobView, type Job } from "../src/views.js";
import { newProfile } from "../src/config.js";
import type { HistoryEntry } from "../src/history.js";

test("wrapText 按显示宽度折行，中文占两格，不丢内容", () => {
  const rows = wrapText("abcdefghij\n构建完成构建完成", 6);
  assert.deepEqual(rows, ["abcdef", "ghij", "构建完", "成构建", "完成"]);
  assert.ok(rows.every(row => stringWidth(row) <= 6));
  assert.deepEqual(wrapText("a\tb\u0007\n", 10), ["a  b"]); // 展开制表符、丢弃控制字符、忽略末尾换行
  assert.deepEqual(wrapText("", 10), []);
});

test("truncate 按显示宽度截断并追加省略号", () => {
  assert.equal(truncate("hello", 10), "hello");
  assert.equal(truncate("发布失败原因很长", 7), "发布失…");
});

const job = (lines: number, status: Job["status"] = "running"): Job => ({
  kind: "deploy", title: "发布目录", step: 1, stepAt: [0, 0], status, started: Date.now(), elapsed: 1200,
  logs: Array.from({ length: lines }, (_, index) => `line ${index + 1}`).join("\n") + "\n", error: "ssh 执行失败 (255)\nPermission denied"
});

// 高度很小时输出仍可滚动：默认跟随最新行，PgUp 回看，G 回到底部。
test("JobView 小窗口下可滚动回看输出，并常驻结果与失败原因", async () => {
  const instance = render(createElement(JobView, { job: job(50, "error"), width: 60, height: 9 }));
  try {
    await setTimeout(60);
    const frame = () => instance.lastFrame()!;
    assert.match(frame(), /line 50/); // 跟随到底部
    assert.ok(!/line 1 /.test(frame()));
    assert.match(frame(), /发布失败/); // 结果行常驻
    assert.match(frame(), /ssh 执行失败 \(255\)：Permission denied/);
    instance.stdin.write("\u001b[H"); await setTimeout(60); // Home
    assert.match(frame(), /line 1 /);
    assert.ok(!/line 50/.test(frame()));
    assert.match(frame(), /G 回到底部/);
    instance.stdin.write("\u0004"); await setTimeout(60); // Ctrl+D 翻页（Mac 键盘无 PgDn）
    assert.match(frame(), /line 6 /);
    instance.stdin.write("G"); await setTimeout(60); // 回到底部
    assert.match(frame(), /line 50/);
    assert.equal(frame().split("\n").length <= 9, true);
  } finally { instance.unmount(); instance.cleanup(); }
});

test("wrapText ASCII 快速路径与混排折行一致", () => {
  assert.deepEqual(wrapText("1234567890", 4), ["1234", "5678", "90"]);
  assert.equal(truncate("abcdefg", 5), "abcd…");
});

test("JobView 大窗口展示遥测指标，HistoryView 支持过滤切换", async () => {
  const richJob: Job = {
    ...job(5, "running"),
    substatus: "上传 2.0 MB → example.test",
    metrics: { fileCount: 12, outputBytes: 4096, archiveBytes: 2048, uploadBytesPerSec: 1024 * 512, remoteTempAvailBytes: 1024 ** 3, targetIndex: 1, targetTotal: 2 }
  };
  const jobInst = render(createElement(JobView, { job: richJob, width: 90, height: 15 }));
  try {
    await setTimeout(60);
    const frame = jobInst.lastFrame()!;
    assert.match(frame, /上传 2\.0 MB → example\.test/);
    assert.match(frame, /12 文件\/4\.0 KB/);
    assert.match(frame, /包 2\.0 KB/);
    assert.match(frame, /512\.0 KB\/s/);
    assert.match(frame, /临时余 1\.00 GB/);
    assert.match(frame, /目标 1\/2/);
  } finally { jobInst.unmount(); jobInst.cleanup(); }

  const profile = { ...newProfile(), id: "prod", name: "生产", host: "example.test", remoteDirs: ["/srv/app"] };
  const entries: HistoryEntry[] = [
    { id: "1", profileId: "prod", profileName: "生产", timestamp: Date.now() - 30_000, status: "success", durationMs: 2500, branch: "main", commit: "12345678", archiveBytes: 2048, remoteDirs: ["/srv/app"] },
    { id: "2", profileId: "other", profileName: "其他", timestamp: Date.now() - 120_000, status: "error", durationMs: 1100, remoteDirs: ["/srv/other"], error: "连接超时" }
  ];
  const histInst = render(createElement(HistoryView, { entries, profile, width: 90, height: 12 }));
  try {
    await setTimeout(50);
    assert.match(histInst.lastFrame()!, /发布历史 · 生产 \(1\)/);
    assert.ok(!histInst.lastFrame()!.includes("连接超时"));
    histInst.stdin.write("a"); await setTimeout(50);
    assert.match(histInst.lastFrame()!, /发布历史 · 全部环境 \(2\)/);
    assert.match(histInst.lastFrame()!, /连接超时/);
  } finally { histInst.unmount(); histInst.cleanup(); }
});
