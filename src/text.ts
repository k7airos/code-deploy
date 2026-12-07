import stringWidth from "string-width";

const segmenter = new Intl.Segmenter();

// 日志按显示宽度折行（中文占两格）；纯可打印 ASCII 走切片快路径，保证高性能与可预测滚动。
export function wrapText(text: string, width: number): string[] {
  const max = Math.max(1, width);
  const lines = text.replace(/\t/g, "  ").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const rows: string[] = [];
  for (const line of lines) {
    if (!/[^\x20-\x7e]/.test(line)) {
      if (line.length <= max) { rows.push(line); continue; }
      for (let i = 0; i < line.length; i += max) rows.push(line.slice(i, i + max));
      continue;
    }
    if (stringWidth(line) <= max) { rows.push(line); continue; }
    let row = "";
    let used = 0;
    for (const { segment } of segmenter.segment(line)) {
      const size = stringWidth(segment);
      if (used + size > max && row) { rows.push(row); row = ""; used = 0; }
      row += segment; used += size;
    }
    rows.push(row);
  }
  return rows;
}

// 按显示宽度截断，超出时以省略号结尾。
export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (!/[^\x20-\x7e]/.test(text)) {
    return text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`;
  }
  if (stringWidth(text) <= width) return text;
  let out = "";
  let used = 0;
  for (const { segment } of segmenter.segment(text)) {
    const size = stringWidth(segment);
    if (used + size > width - 1) break;
    out += segment; used += size;
  }
  return `${out}…`;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const diff = Math.max(0, now - timestamp);
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  const date = new Date(timestamp);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export { stringWidth };
