import { lstat, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { profileSchema, type Profile } from "./config.js";
import { resolvePassword } from "./credentials.js";
import { run, quote, type RunOptions } from "./process.js";
import { prepareRelease, inspectProject, type ConfirmGit } from "./preflight.js";
import { formatBytes } from "./text.js";

export const steps = ["发布前检查", "准备发布内容", "打包上传", "切换版本"];
export type DeployMetrics = {
  branch?: string;
  commit?: string;
  fileCount?: number;
  outputBytes?: number;
  archiveBytes?: number;
  packDurationMs?: number;
  uploadDurationMs?: number;
  uploadBytesPerSec?: number;
  remoteTempAvailBytes?: number;
  targetIndex?: number;
  targetTotal?: number;
  currentTarget?: string;
};
export type DeployEvent =
  | { type: "step"; text: string; index: number }
  | { type: "log"; text: string }
  | { type: "status"; text: string }
  | { type: "metric"; text: string; metrics: Partial<DeployMetrics> };
export { quote, run } from "./process.js";
export { inspectProject } from "./preflight.js";

// 使用 OpenSSH，沿用 ~/.ssh/config、known_hosts 及本机 SSH agent；POSIX 下开启 ControlMaster 连接复用。
async function withSsh<T>(profile: Profile, task: (ssh: (command: string, args: string[], options?: RunOptions) => Promise<string>) => Promise<T>): Promise<T> {
  const password = await resolvePassword(profile);
  const temporary = await mkdtemp(path.join(tmpdir(), "code-deploy-ssh-"));
  const controlPath = process.platform !== "win32" ? path.join(temporary, "ctl.sock") : undefined;
  const useMultiplex = Boolean(controlPath && Buffer.byteLength(controlPath) < 95);
  try {
    // shortcut: Windows 密码认证依赖 Win32-OpenSSH 的 SSH_ASKPASS 支持，未实测；建议密钥或 agent
    const askpass = path.join(temporary, process.platform === "win32" ? "askpass.cmd" : "askpass.sh");
    if (password) await writeFile(askpass, process.platform === "win32"
      ? '@echo off\r\necho %CODE_DEPLOY_SSH_PASSWORD%\r\n'
      : '#!/bin/sh\nprintf "%s\\n" "$CODE_DEPLOY_SSH_PASSWORD"\n', { mode: 0o700 });
    const base = ["-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "-o", "NumberOfPasswordPrompts=1"];
    if (!password) base.push("-o", "BatchMode=yes");
    if (useMultiplex && controlPath) base.push("-o", "ControlMaster=auto", "-o", `ControlPath=${controlPath}`, "-o", "ControlPersist=15");
    return await task((command, args, options = {}) => run(command,
      [...base, command === "scp" ? "-P" : "-p", String(profile.port), ...args], {
        ...options,
        env: {
          ...process.env,
          ...(password ? { CODE_DEPLOY_SSH_PASSWORD: password, DISPLAY: process.env.DISPLAY || "code-deploy", SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: "force" } : {})
        },
        onOutput: text => options.onOutput?.(password ? text.split(password).join("[已隐藏]") : text)
      }).then(result => password ? result.split(password).join("[已隐藏]") : result).catch(error => {
        throw new Error(password ? String(error.message).split(password).join("[已隐藏]") : error.message);
      }));
  } finally {
    if (useMultiplex && controlPath) {
      // 仅当控制 socket 真实存在时才发送退出指令，兼容无持久化连接的 mock ssh。
      const hasSocket = await lstat(controlPath).then(() => true, () => false);
      if (hasSocket) {
        await run("ssh", ["-o", `ControlPath=${controlPath}`, "-O", "exit", `${profile.user}@${profile.host}`], {
          signal: AbortSignal.timeout(3_000)
        }).catch(() => {});
      }
    }
    await rm(temporary, { recursive: true, force: true });
  }
}

// 检查目标及全部祖先路径，阻止通过上级符号链接绕过目录保护。
const remotePathGuard = `ancestor=$target
while [ "$ancestor" != / ]; do
  if [ -L "$ancestor" ]; then echo "目标或上级目录是符号链接，请填写真实路径: $ancestor" >&2; exit 1; fi
  ancestor=\${ancestor%/*}
  [ -n "$ancestor" ] || ancestor=/
done`;

// version.json 用标记包裹传回，本地解析后美化展示。
const versionBegin = "__CODE_DEPLOY_VERSION_BEGIN__";
const versionEnd = "__CODE_DEPLOY_VERSION_END__";

export async function checkServer(profile: Profile, signal?: AbortSignal): Promise<string> {
  profileSchema.parse(profile);
  const remoteTempBase = path.posix.normalize(profile.remoteTempDir).replace(/\/$/, "");
  const raw = await withSsh(profile, ssh => ssh("ssh", [`${profile.user}@${profile.host}`, `set -eu
check_df() {
  p=$1
  while [ "$p" != / ] && [ ! -e "$p" ]; do
    p=\${p%/*}
    [ -n "$p" ] || p=/
  done
  df -hP "$p" 2>/dev/null | awk 'NR==2 {gsub("%","",$5); flag = ($5+0 >= 90) ? " ⚠ 空间紧张" : ""; printf "磁盘: %s 可用 %s (已用 %s%%)%s\\n", $6, $4, $5, flag}' || true
}
echo "== 临时目录: ${remoteTempBase}"
check_df ${quote(remoteTempBase)}
for target in ${profile.remoteDirs.map(dir => quote(path.posix.normalize(dir).replace(/\/$/, ""))).join(" ")}; do
  echo "== $target"
  ${remotePathGuard}
  check_df "$target"
  if [ -d "$target" ]; then
    ls -ld "$target"
    parent=\${target%/*}
    [ -n "$parent" ] || parent=/
    name=\${target##*/}
    backups=$(ls -1d "$parent/.$name.backup-"* 2>/dev/null | wc -l | tr -d ' ')
    if [ "$backups" -gt 0 ] 2>/dev/null; then echo "旧版本备份: \${backups} 份"; fi
    if [ -f "$target/version.json" ]; then echo '${versionBegin}'; cat "$target/version.json"; echo; echo '${versionEnd}'; fi
    ls -1 "$target" | head -20
  else
    echo '目标尚不存在，部署时会创建'
  fi
done`], { signal }));
  return formatRemoteOutput(raw);
}

// 递归扫描输出目录：一次遍历同时检测符号链接并统计文件数量与总大小。
export async function scanOutput(directory: string, signal?: AbortSignal): Promise<{ symlinks: string[]; files: number; bytes: number }> {
  const symlinks: string[] = [];
  let files = 0;
  let bytes = 0;
  const pending = [directory];
  while (pending.length) {
    if (signal?.aborted) throw new Error("操作已取消");
    const current = pending.pop()!;
    const entries = await readdir(current, { withFileTypes: true });
    const filePaths: string[] = [];
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) symlinks.push(full);
      else if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile()) filePaths.push(full);
    }
    if (filePaths.length) {
      const stats = await Promise.all(filePaths.map(file => lstat(file)));
      for (const info of stats) { files += 1; bytes += info.size; }
    }
  }
  return { symlinks, files, bytes };
}

// 递归查找符号链接；不依赖外部 find，Windows 上的 find 不是 GNU 版本会直接失败。
export async function findSymlinks(directory: string, signal?: AbortSignal): Promise<string[]> {
  return (await scanOutput(directory, signal)).symlinks;
}

// 先完整解压，再保留旧版本并切换；失败时恢复旧目录。
export function remoteDeployScript(dir: string, archive: string, token: string): string {
  const target = path.posix.normalize(dir).replace(/\/$/, "");
  const parent = path.posix.dirname(target);
  const name = path.posix.basename(target);
  return `set -eu
target=${quote(target)}
parent=${quote(parent)}
archive=${quote(archive)}
stage=${quote(`${parent}/.${name}.stage-${token}`)}
backup=${quote(`${parent}/.${name}.backup-${token}`)}
lock=${quote(`${parent}/.${name}.code-deploy-lock`)}
switched=0
${remotePathGuard}
mkdir -p "$parent"
if [ -e "$target" ] && [ ! -d "$target" ]; then echo '目标不是目录，已停止' >&2; exit 1; fi
if ! mkdir "$lock"; then echo '目标正在部署或留有锁目录，请核实后处理' >&2; exit 1; fi
cleanup() {
  status=$?
  trap - EXIT HUP INT TERM
  if [ "$switched" = 0 ] && [ -d "$backup" ] && [ ! -e "$target" ]; then mv "$backup" "$target"; fi
  rm -rf -- "$stage"
  rmdir "$lock"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' HUP INT TERM
mkdir "$stage"
tar -xzf "$archive" -C "$stage"
test -n "$(ls -A "$stage")"
if [ -e "$target" ]; then mv "$target" "$backup"; fi
mv "$stage" "$target"
switched=1
echo "部署完成: $target"
if [ -d "$backup" ]; then echo "旧版本保留: $backup"; fi
if [ -f "$target/version.json" ]; then echo '${versionBegin}'; cat "$target/version.json"; echo; echo '${versionEnd}'; fi`;
}

// 标记内的 JSON 解析为逐行键值；解析失败保留原文，支持多目标块连续格式化。
export function formatRemoteOutput(text: string): string {
  let result = text;
  while (true) {
    const start = result.indexOf(versionBegin);
    const stop = start < 0 ? -1 : result.indexOf(versionEnd, start);
    if (start < 0 || stop < 0) return result;
    const body = result.slice(start + versionBegin.length, stop).trim();
    let pretty = body;
    try {
      const data: unknown = JSON.parse(body);
      if (data && typeof data === "object" && !Array.isArray(data)) {
        pretty = ["version.json", ...Object.entries(data as Record<string, unknown>).map(([key, value]) =>
          `  ${key}: ${value !== null && typeof value === "object" ? JSON.stringify(value) : String(value)}`)].join("\n");
      }
    } catch { /* 保留原文 */ }
    result = `${result.slice(0, start)}${pretty}\n${result.slice(stop + versionEnd.length)}`;
  }
}

export async function deploy(profile: Profile, emit: (event: DeployEvent) => void, signal?: AbortSignal, confirm?: ConfirmGit): Promise<void> {
  const step = (index: number) => emit({ type: "step", index, text: steps[index]! });
  const log = (text: string) => emit({ type: "log", text });
  const status = (text: string) => emit({ type: "status", text });
  const metric = (metrics: Partial<DeployMetrics>) => emit({ type: "metric", text: "", metrics });

  step(0);
  status("检查项目与 Git 状态…");
  const project = await prepareRelease(profile, signal, confirm, text => status(text));
  metric({ branch: project.branch, commit: project.commit, targetTotal: profile.remoteDirs.length });
  log(`${project.directory}\n${project.branch || "无分支"} · ${project.commit.slice(0, 10) || "无提交"}\n`);
  // 构建前核验凭据，避免构建完成才发现没有密码。
  status("校验认证凭据…");
  await resolvePassword(profile);

  step(1);
  // shell:true 由 Node 按平台选择 /bin/sh 或 cmd.exe
  if (profile.buildCommand) {
    status(`执行构建：${profile.buildCommand}`);
    log(`$ ${profile.buildCommand}\n`);
    await run(profile.buildCommand, [], { shell: true, cwd: project.directory, signal, onOutput: log });
  } else {
    status("准备直接发布目录内容…");
    log("未配置构建命令，直接发布现有目录内容\n");
  }
  status("复核目录、分支与产物…");
  const current = await inspectProject(profile, signal);
  if (current.directory !== project.directory || current.branch !== project.branch || current.commit !== project.commit) {
    throw new Error("准备期间源目录、分支或 HEAD 发生变化，请重新发起发布");
  }
  const output = await realpath(path.join(project.directory, profile.outputDir));
  const relative = path.relative(project.directory, output);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error("构建产物必须位于项目目录内");
  if (!(await lstat(output)).isDirectory()) throw new Error("构建产物不是目录");
  if (!(await readdir(output)).length) throw new Error("发布目录为空");
  // 禁止归档符号链接，避免服务器解压时逃离暂存目录；同时统计产物规模。
  const scanned = await scanOutput(output, signal);
  if (scanned.symlinks.length) throw new Error(`构建产物包含符号链接，请先移除：\n${scanned.symlinks.join("\n")}`);
  metric({ fileCount: scanned.files, outputBytes: scanned.bytes });
  log(`✓ 产物就绪：${profile.outputDir}（${scanned.files} 个文件，${formatBytes(scanned.bytes)}）\n`);

  const temporary = await mkdtemp(path.join(tmpdir(), "code-deploy-build-"));
  const token = randomUUID();
  const localArchive = path.join(temporary, "dist.tar.gz");
  const remoteTempBase = path.posix.normalize(profile.remoteTempDir).replace(/\/$/, "");
  const remoteTemporary = `${remoteTempBase}/code-deploy-${token}`;
  const remoteArchive = `${remoteTemporary}/archive.tar.gz`;
  try {
    step(2);
    status("打包归档 (tar.gz)…");
    const packStart = Date.now();
    await run("tar", [...(process.platform === "darwin" ? ["--no-xattrs"] : []), "-czf", localArchive, "-C", output, "."], {
      signal, env: { ...process.env, COPYFILE_DISABLE: "1" }
    });
    const archiveBytes = (await stat(localArchive)).size;
    const packDurationMs = Date.now() - packStart;
    const ratio = scanned.bytes > 0 ? Math.round((archiveBytes / scanned.bytes) * 100) : 0;
    metric({ archiveBytes, packDurationMs });
    log(`✓ 归档完成：${formatBytes(archiveBytes)}（约原始体积 ${ratio}%，用时 ${(packDurationMs / 1000).toFixed(1)}s）\n`);

    await withSsh(profile, async ssh => {
      const destination = `${profile.user}@${profile.host}`;
      status(`检查远端临时目录 ${remoteTempBase}…`);
      // 私有目录保护上传产物；基础目录不存在时自动创建，子目录名冲突时拒绝复用，并探测可用空间。
      const mkOut = await ssh("ssh", [destination, `set -eu\nmkdir -p ${quote(remoteTempBase)}\numask 077\nmkdir ${quote(remoteTemporary)}\ndf -Pk ${quote(remoteTempBase)} 2>/dev/null | awk 'NR==2 {print "__CODE_DEPLOY_DF__ " $4}' || true`], { signal });
      try {
        const dfMatch = mkOut.match(/__CODE_DEPLOY_DF__\s+(\d+)/);
        if (dfMatch) {
          const availBytes = Number(dfMatch[1]) * 1024;
          metric({ remoteTempAvailBytes: availBytes });
          log(`远端临时目录：${remoteTempBase}（可用空间 ${formatBytes(availBytes)}）\n`);
          if (availBytes < archiveBytes) {
            throw new Error(`远端临时目录 ${remoteTempBase} 可用空间仅 ${formatBytes(availBytes)}，不足以存放 ${formatBytes(archiveBytes)} 归档；请清理服务器磁盘或修改配置项 remoteTempDir`);
          }
        }
        status(`上传 ${formatBytes(archiveBytes)} → ${profile.host}`);
        log(`正在上传 ${formatBytes(archiveBytes)} → ${destination}:${remoteTemporary}\n`);
        const uploadStart = Date.now();
        await ssh("scp", [localArchive, `${profile.user}@${profile.host.includes(":") ? `[${profile.host}]` : profile.host}:${remoteArchive}`], { signal, onOutput: log });
        const uploadDurationMs = Math.max(1, Date.now() - uploadStart);
        const uploadBytesPerSec = Math.round(archiveBytes / (uploadDurationMs / 1000));
        metric({ uploadDurationMs, uploadBytesPerSec });
        log(`✓ 上传完成：${formatBytes(archiveBytes)}，用时 ${(uploadDurationMs / 1000).toFixed(1)}s（${formatBytes(uploadBytesPerSec)}/s）\n`);

        step(3);
        const total = profile.remoteDirs.length;
        // 同一份产物按顺序切换到每个目标目录，任一失败即中断。
        for (const [index, dir] of profile.remoteDirs.entries()) {
          status(`切换目标 ${index + 1}/${total}: ${dir}`);
          metric({ targetIndex: index + 1, targetTotal: total, currentTarget: dir });
          log(`切换到 (${index + 1}/${total}) ${dir}\n`);
          let remoteOutput = "";
          await ssh("ssh", [destination, remoteDeployScript(dir, remoteArchive, token)], { signal, onOutput: text => { remoteOutput += text; } });
          log(formatRemoteOutput(remoteOutput));
        }
      } finally {
        // 取消后仍独立尝试清理，清理错误不覆盖原始发布结果。
        try {
          await ssh("ssh", [destination, `rm -rf -- ${quote(remoteTemporary)}`], { signal: AbortSignal.timeout(10_000) });
        } catch (error) {
          log(`远程临时目录清理失败，请手动删除 ${remoteTemporary}：${error instanceof Error ? error.message : String(error)}\n`);
        }
      }
    });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
