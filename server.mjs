// Antigravity 官方额度：T3 Code Extensions 的后台扩展（在 T3 后台里运行）。
// 每个 T3 Antigravity 实例跑一次官方 CLI 的 /usage 斜杠命令（不发消息、不耗 token），换算成 T3 额度面板的窗口。
// 不读 token、不直接请求 Google：登录状态由 CLI 自己从这个实例的配置目录读。
// 设置面板（web.js）经 host.server.call 调这里的 status / reread / unblock / setHidden / setReader（apiVersion 6）。
// 由谁读可以切换：T3 Code 0.1.14 起 T3 自己也读（官方 CLI 的 agy usage，CLI 1.5.22 起），切到 T3 时撤掉登记的来源，宿主就交回 T3 自己读。
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const CACHE_MS = 60_000; // T3 失败后 30 秒重试、启动时各实例一起读：一分钟内复用结果，免得反复起进程
// 设置面板只列、立即重读只重放这么久以内 T3 还来读过的实例：删掉的、改成别的登录方式的实例 T3 不再来读。
// shortcut: 按时间判断实例还在不在，删掉后最多还会显示一小时；宿主能给出当前实例列表时改成按列表。
const STALE_MS = 60 * 60_000;
const RUN_TIMEOUT_MS = 45_000;
const KILL_GRACE_MS = 3_000; // SIGTERM 之后还不退就 SIGKILL
const MAX_OUTPUT = 1 << 20;
const MIN_VERSION = [1, 1, 11]; // 更早的版本不认识 /usage，会把它当成对话发给模型
const ARGS = ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"];
// 这些变量会让 CLI 改用 API key、Vertex 或别的目录登录，读到的就不是这个实例的账号了。
// AGY_ACP_* 是 T3 给 ACP 进程用的（项目、OAuth 开关、存储），T3 自己启动 CLI 前也会去掉。
const IS_WIN = process.platform === "win32";
const DROP_ENV = /^(GEMINI_API_KEY|GOOGLE_\w*|GCLOUD_PROJECT|CLOUDSDK_CORE_PROJECT|GEMINI_HOME|AGY_ACP_\w*|ELECTRON_RUN_AS_NODE|T3X_SERVER_DIR)$/i;
const FAMILY = [
  ["gemini-", { zh: "Gemini", en: "Gemini" }],
  ["3p-", { zh: "Claude 与 GPT（共用）", en: "Claude & GPT (shared)" }],
];
const WINDOWS = {
  weekly: { kind: "weekly", label: { zh: "每周", en: "Weekly" }, mins: 10080 },
  "5h": { kind: "session", label: { zh: "5 小时", en: "5-hour" }, mins: 300 },
};
const QUOTA = { zh: "额度", en: "Quota" };
const ID_RE = /^[\w.:-]{1,80}$/; // 和宿主规整额度窗口时认的 id 一致
const READERS = ["extension", "t3"]; // 由这个扩展读，或交回 T3 自己读

/** CLI 的 JSON 输出 → T3 的额度窗口，标签按 lang（"zh" | "en"）。 */
export function parseUsage(stdout, lang = "en") {
  return toWindows(checkUsage(stdout), lang);
}

/** 取出 /usage 的额度分组；不是一次零消耗的 /usage 就抛错。 */
function checkUsage(stdout) {
  let out;
  try {
    out = JSON.parse(stdout);
  } catch {
    throw new Error(`CLI 没有输出 JSON：${firstLine(stdout) || "（空）"}`);
  }
  // 确认不了“没发消息”就当发了：轮数不是 0、没有 total_tokens、用量里任何一个数字不是 0。
  const usage = out?.usage ?? {};
  const spent = out?.num_turns !== 0 || typeof usage.total_tokens !== "number" || Object.values(usage).some((n) => typeof n === "number" && n !== 0);
  if (spent) throw new SpentError(`CLI 可能把 /usage 当成了对话（${out?.num_turns} 轮，用量 ${JSON.stringify(out?.usage)}）`);
  // 失败原因在 error 里（response 是空的），比如账号要先在浏览器里验证
  if (out.status !== "SUCCESS") throw new Error(firstLine(out.error) || firstLine(out.response) || `CLI 返回 ${out.status}`);
  if (out.command?.name !== "usage") throw new Error(`CLI 返回的不是 /usage 的结果：${out.command?.name}`);
  const groups = out.command.data?.groups;
  if (!Array.isArray(groups)) throw new Error("CLI 的 /usage 输出里没有额度分组");
  return groups;
}

export function toWindows(groups, lang = "en") {
  const pick = (labels) => labels[lang === "zh" ? "zh" : "en"];
  const windows = [];
  // CLI 输出格式不对的部分跳过、不抛：结果存进缓存后列状态时还要再换算，抛了会连累其他实例
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  for (const group of groups) {
    for (const b of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (typeof b?.id !== "string" || !Number.isFinite(b.remaining_fraction)) continue;
      const known = FAMILY.find(([prefix]) => b.id.startsWith(prefix));
      const family = known ? pick(known[1]) : text(group.name) || b.id;
      const w = WINDOWS[b.window];
      const reset = Date.parse(b.reset_time ?? "");
      windows.push({
        id: b.id,
        label: `${family} · ${w ? pick(w.label) : text(b.name) || pick(QUOTA)}`,
        kind: w?.kind ?? "other",
        usedPercent: (1 - Math.max(0, Math.min(1, b.remaining_fraction))) * 100,
        ...(reset > Date.UTC(2000, 0, 1) ? { resetsAt: new Date(reset).toISOString() } : {}), // 没用过的额度重置时间是 1970 年占位
        ...(w ? { windowDurationMins: w.mins } : {}),
      });
    }
  }
  return windows;
}

/** 给 CLI 的环境：去掉会换登录方式的变量；HOME（Windows 上同步 USERPROFILE）指向影子目录，让 CLI 读这个实例的登录。 */
export function cliEnv(base, home, platform = process.platform) {
  const win = platform === "win32";
  const overrides = {
    HOME: home,
    ...(win ? { USERPROFILE: home } : {}),
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1", // 读实例目录里的 token 文件，不碰系统钥匙串里的默认账号
    AGY_CLI_DISABLE_AUTO_UPDATE: "true", // 只认 true；写 1 照样自动更新
    BROWSER: "false",
    SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0", // 登录失效时不弹浏览器
  };
  const overrideKeys = win ? new Set(Object.keys(overrides).map((k) => k.toUpperCase())) : null;
  const env = Object.fromEntries(
    Object.entries(base ?? {}).filter(([k, v]) => typeof v === "string" && !DROP_ENV.test(k) && (!overrideKeys || !overrideKeys.has(k.toUpperCase()))),
  );
  return {
    ...env,
    ...overrides,
  };
}

class SpentError extends Error {}
const firstLine = (text) => String(text ?? "").trim().split(/\r?\n/)[0].slice(0, 300);

const normalizeLinkTarget = (p) => {
  const clean = IS_WIN ? p.replace(/^\\\\\?\\/, "") : p;
  const resolved = path.resolve(clean);
  return IS_WIN ? resolved.toLowerCase() : resolved;
};

async function removeLink(link) {
  const st = await fs.lstat(link).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  if (!st) return;
  if (st.isSymbolicLink()) await fs.unlink(link);
  else await fs.rm(link, { force: true }); // 不递归：真目录就报错停下，万一是没认出来的 junction，递归会删到真登录
}

function terminateChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (IS_WIN && child.pid) {
    const tk = spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true });
    tk.on("error", () => child.kill());
    const t = setTimeout(() => child.kill(), KILL_GRACE_MS);
    child.once("close", () => clearTimeout(t));
    return;
  }
  child.kill("SIGTERM");
  const t = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
  child.once("close", () => clearTimeout(t));
}

function run(file, args, { env, cwd, children, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const cmdShim = IS_WIN && /\.(cmd|bat)$/i.test(file);
    const child = cmdShim
      ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", file, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
      : spawn(file, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    children.add(child);
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    // 不等 close：进程不理 SIGTERM、或者后代进程攥着输出管道时 close 可能永远不来。
    const stop = (message) => {
      terminateChild(child);
      finish(reject, new Error(message));
    };
    const timer = setTimeout(() => stop(`CLI 超过 ${timeoutMs / 1000} 秒没有结束`), timeoutMs);
    const collect = (which) => (d) => {
      if (which === "out") stdout += d;
      else stderr += d;
      if (stdout.length + stderr.length > MAX_OUTPUT) stop("CLI 输出超过 1 MB");
    };
    child.stdout.on("data", collect("out"));
    child.stderr.on("data", collect("err"));
    child.on("error", (error) => {
      children.delete(child);
      finish(reject, error.code === "ENOENT" ? new Error(`找不到 Antigravity CLI：${file}`) : error);
    });
    child.on("close", (code, signal) => {
      children.delete(child);
      if (signal) return finish(reject, new Error(`CLI 被信号 ${signal} 结束`));
      finish(resolve, { code, stdout, stderr });
    });
  });
}

const newer = (a, b) => {
  for (let i = 0; i < b.length; i++) if ((a[i] ?? 0) !== b[i]) return (a[i] ?? 0) > b[i];
  return true;
};

export function createReader({ dataDir, log = () => {}, now = Date.now, timeoutMs = RUN_TIMEOUT_MS, lang = () => "en", hidden = () => [] }) {
  const cache = new Map(); // 实例 + 配置 → { at, groups?, error? }
  const last = new Map(); // 实例 → { ctx, seen, at, groups?, error? }：设置面板显示、立即重读用（ctx 带环境变量，只留在内存里）
  let epoch = 0; // 每次「恢复运行」加一：恢复前就在跑的读取成功了也不能把 CLI 标成安全
  const inflight = new Map(); // 同上 → Promise
  const versions = new Map(); // CLI 身份 → Promise<版本检查>
  const safe = new Set(); // 跑通过零消耗 /usage 的 CLI 身份
  const gates = new Map(); // CLI 身份 → 还没确认安全时排队的 Promise：确认前同一个 CLI 一次只跑一个
  const spent = new Set(); // 出现过可能消耗的 CLI 身份：重新启用扩展或换了 CLI 之前不再运行
  const children = new Set();
  let disposed = false;

  // CLI 身份：路径 + 文件本身（原地升级、降级、替换都会变），版本检查和安全确认都跟着它。
  async function identity(file) {
    const st = await fs.stat(file).catch(() => {
      throw new Error(`找不到 Antigravity CLI：${file}`);
    });
    return `${file}\0${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  }

  function guarded(file, args, opts) {
    if (disposed) throw new Error("扩展已停用");
    return run(file, args, { ...opts, children, timeoutMs });
  }

  function checkVersion(id, file, opts) {
    if (!versions.has(id)) {
      versions.set(
        id,
        guarded(file, ["--version"], opts).then(({ stdout }) => {
          const v = /(\d+)\.(\d+)\.(\d+)/.exec(stdout)?.slice(1).map(Number);
          if (!v) throw new Error(`读不出 CLI 版本：${firstLine(stdout)}`);
          if (!newer(v, MIN_VERSION)) throw new Error(`Antigravity CLI ${v.join(".")} 太旧，需要 ${MIN_VERSION.join(".")} 以上`);
        }),
      );
      versions.get(id).catch(() => versions.delete(id)); // 失败了下次再查
    }
    return versions.get(id);
  }

  // 影子 HOME：.gemini/antigravity-cli 链到 T3 给这个实例的登录目录，CLI 刷新的登录也写回那里。
  // .gemini/config 留空、不链实例的 config：那里的 mcp_config.json 会让 CLI 每次 /usage 都把所有 MCP 服务器拉起来（npx/uvx 还会下载）。
  async function shadowHome(instanceId, profileDirectory) {
    const home = path.join(dataDir, "home", createHash("sha256").update(instanceId).digest("hex").slice(0, 16));
    const gemini = path.join(home, ".gemini");
    await fs.mkdir(path.join(gemini, "config"), { recursive: true, mode: 0o700 });
    const link = path.join(gemini, "antigravity-cli");
    const target = path.join(profileDirectory, "antigravity-acp");
    const existing = await fs.readlink(link).catch(() => null);
    const same = existing !== null && (IS_WIN ? normalizeLinkTarget(existing) === normalizeLinkTarget(target) : existing === target);
    if (!same) {
      await removeLink(link);
      await fs.symlink(target, link, IS_WIN ? "junction" : undefined);
    }
    return home;
  }

  async function readFresh({ instanceId, profileDirectory, executablePath: file, environment }) {
    if (!file) throw new Error("T3 找不到 Antigravity CLI，检查设置里的路径");
    const id = await identity(file);
    if (spent.has(id)) throw new Error("之前一次读取可能消耗了 token，已停止运行这个 CLI；重新启用扩展后再试");
    await fs.access(path.join(profileDirectory, "antigravity-acp")).catch(() => {
      throw new Error("这个实例还没登录 Google，先在 T3 里用它发一条消息完成登录");
    });
    const home = await shadowHome(instanceId, profileDirectory);
    const opts = { env: cliEnv(environment, home), cwd: home };
    await checkVersion(id, file, opts);
    const once = async () => {
      if (spent.has(id)) throw new Error("同一个 CLI 刚才的读取可能消耗了 token，已停止运行它");
      const started = epoch;
      const { code, stdout, stderr } = await guarded(file, ARGS, opts);
      try {
        const groups = checkUsage(stdout);
        if (started === epoch) safe.add(id);
        return groups;
      } catch (error) {
        if (error instanceof SpentError) spent.add(id);
        if (!stdout.trim() && code !== 0) throw new Error(`CLI 退出码 ${code}：${firstLine(stderr) || "没有输出"}`);
        throw error;
      }
    };
    if (safe.has(id)) return once();
    const turn = (gates.get(id) ?? Promise.resolve()).catch(() => {}).then(once);
    gates.set(id, turn);
    return turn;
  }

  const live = () => [...last].filter(([, r]) => now() - r.seen < STALE_MS);

  async function read(ctx) {
    const { instanceId, profileDirectory, executablePath } = ctx ?? {};
    if (typeof instanceId !== "string" || typeof profileDirectory !== "string" || !path.isAbsolute(profileDirectory)) throw new Error("T3 没有给出实例目录");
    // 登录文件变了（退出、换账号）就不复用旧结果。
    const token = await fs.stat(path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token")).then((st) => st.mtimeMs, () => 0);
    const key = [instanceId, profileDirectory, executablePath ?? "", token].join("\0");
    const shown = (r) => {
      if (r.error) throw r.error;
      const off = hidden();
      const all = toWindows(r.groups, lang());
      const some = all.filter((w) => !off.includes(w.id));
      return { windows: some.length ? some : all }; // 这个实例的窗口全被关掉时照常显示，免得面板只剩“没有返回额度”
    };
    const prev = last.get(instanceId);
    if (prev) last.set(instanceId, { ...prev, ctx, seen: now() }); // 重读用 T3 最近一次给的参数
    const hit = cache.get(key);
    if (hit && now() - hit.at < CACHE_MS) return shown(hit);
    if (!inflight.has(key)) {
      for (const k of cache.keys()) if (k.startsWith(`${instanceId}\0`)) cache.delete(k); // 同一实例只留最新配置的结果
      const save = (r) => {
        cache.set(key, r);
        last.set(instanceId, { ctx, seen: now(), ...r });
      };
      const job = readFresh(ctx).then(
        (groups) => save({ at: now(), groups }),
        (error) => {
          log(`${instanceId} 读取额度失败：${error.message}`);
          save({ at: now(), error });
        },
      );
      inflight.set(key, job.finally(() => inflight.delete(key)));
    }
    await inflight.get(key);
    return shown(cache.get(key));
  }

  return {
    read,
    /** 各实例最近一次读取（不按 hidden 过滤，设置面板要列出全部窗口），以及是不是因为可能有消耗停了 CLI。 */
    status() {
      const instances = live().map(([instanceId, r]) => ({
        instanceId,
        at: new Date(r.at).toISOString(),
        ...(r.error ? { error: r.error.message } : { windows: toWindows(r.groups, lang()).map(({ id, label, usedPercent }) => ({ id, label, usedPercent })) }),
      }));
      return { instances, blocked: spent.size > 0 };
    },
    /** 不等缓存过期，用各实例上次的参数马上再读一次。 */
    async reread() {
      cache.clear();
      await Promise.allSettled(live().map(([, r]) => read(r.ctx)));
    },
    /** 恢复运行被停掉的 CLI：重新当成没确认过安全的，第一次读取前一次只跑一个。 */
    unblock() {
      epoch += 1;
      for (const id of spent) safe.delete(id);
      spent.clear();
      cache.clear();
    },
    dispose() {
      disposed = true;
      for (const child of children) terminateChild(child);
    },
  };
}

/** 设置里关掉的额度窗口 id；只能是宿主认的 id 格式，最多 32 个。 */
export function cleanHidden(ids) {
  if (!Array.isArray(ids)) throw new Error("hidden 需要是数组");
  return [...new Set(ids.filter((id) => typeof id === "string" && ID_RE.test(id)))].slice(0, 32);
}

async function loadConfig(dataDir, log) {
  try {
    const saved = JSON.parse(await fs.readFile(path.join(dataDir, "config.json"), "utf8"));
    return { hidden: cleanHidden(saved?.hidden ?? []), reader: saved?.reader === "t3" ? "t3" : "extension" };
  } catch (error) {
    if (error.code !== "ENOENT") log(`设置读不出来，用默认值：${error.message}`);
    return { hidden: [], reader: "extension" };
  }
}

async function saveConfig(dataDir, config) {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(dataDir, "config.json");
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(config)}\n`, { mode: 0o600 });
  await fs.rename(tmp, file);
}

export async function activate(t3x) {
  const config = await loadConfig(t3x.dataDir, t3x.log);
  const reader = createReader({ dataDir: t3x.dataDir, log: t3x.log, lang: t3x.lang, hidden: () => config.hidden });
  let source = null; // 登记来源时宿主给的撤销函数；交回 T3 时为 null
  const applyReader = (value) => {
    if (value === "extension") source ??= t3x.usage.registerSource({ driver: "antigravity", read: reader.read });
    else if (source) {
      source();
      source = null;
    }
  };
  applyReader(config.reader);
  const state = () => ({ ...reader.status(), hidden: config.hidden, reader: config.reader });
  let saving = Promise.resolve(); // 一次只存一份，内存、磁盘和登记状态按同样的顺序更新
  const save = (patch) => {
    const job = saving.then(async () => {
      const next = { ...config, ...patch };
      applyReader(next.reader); // 先登记：来源被别的扩展占着时直接报错，设置不变
      try {
        await saveConfig(t3x.dataDir, next);
      } catch (error) {
        applyReader(config.reader);
        throw error;
      }
      Object.assign(config, patch);
    });
    saving = job.catch(() => {});
    return job;
  };
  t3x.handle("status", state);
  t3x.handle("setHidden", async (ids) => {
    await save({ hidden: cleanHidden(ids) });
    return state();
  });
  t3x.handle("setReader", async (value) => {
    if (!READERS.includes(value)) throw new Error(`读取方式只能是 ${READERS.join(" / ")}`);
    await save({ reader: value });
    return state();
  });
  t3x.handle("reread", async () => {
    await reader.reread();
    return state();
  });
  t3x.handle("unblock", () => {
    reader.unblock();
    return state();
  });
  return () => reader.dispose();
}
