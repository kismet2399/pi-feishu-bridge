/**
 * feishu-bind 服务端 —— 把「当前会话」绑定到某个飞书群（反向绑定）。
 *
 * 数据落点：`~/.pi/agent/feishu/binds.pi.json`（飞书 bridge 只读该文件，按 mtime 热加载，
 * 所以这里写完立刻生效，不需要 /feishu restart）。
 *
 * 路由（宿主暴露为 /plugins-api/feishu-bind/<path>）：
 *   GET  /state   当前会话 + 它是否已绑定（附带全部绑定，供列表标记占用）
 *   GET  /chats   机器人所在的飞书群（tenant_access_token + im/v1/chats，5 分钟缓存）
 *   POST /bind    { chatId, chatName } → 写 binds
 *   POST /unbind  → 删除当前会话的绑定
 *
 * 规则（用户口径）：严格 1 群 : 1 会话，双向冲突都拒绝；不往群里发任何提示消息。
 */
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const FEISHU_ROOT = join(homedir(), ".pi", "agent", "feishu");
const CONFIG_PATH = join(FEISHU_ROOT, "config.pi.json");
const BINDS_PATH = join(FEISHU_ROOT, "binds.pi.json");
const STATE_PATH = join(FEISHU_ROOT, "state.pi.json");
/** origin 反查只是「补个群名」，绝不能让 /state 卡在飞书上；超时即放弃群名。 */
const CHAT_LOOKUP_TIMEOUT_MS = 3000;
const OPEN_API = "https://open.feishu.cn/open-apis";

/** 群列表缓存：飞书 im/v1/chats 有频率限制，5 分钟内复用。 */
const CHATS_TTL_MS = 5 * 60 * 1000;
let chatsCache = { at: 0, items: [] };
let tokenCache = { token: "", expireAt: 0 };

async function readJson(path, fallback) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

async function readBinds() {
  const raw = await readJson(BINDS_PATH, { version: 1, binds: {} });
  if (!raw || typeof raw !== "object") return { version: 1, binds: {} };
  if (!raw.binds || typeof raw.binds !== "object") raw.binds = {};
  return raw;
}

/**
 * 反查「本会话是哪个飞书群创建的」：bridge 把 `key → sessionFile` 记在 state.pi.json。
 * 命中 `group:oc_xxx`（含 thread 子键）即认定是该群的原生会话；同时命中时纯 group 优先于 thread。
 * 只读，不写任何文件；state.pi.json 缺失/损坏 → null（不兜假数据）。
 * originChatIds 供群列表标记「默认来源」，不参与绑定判定。
 */
async function originOf(sessionFile) {
  const state = await readJson(STATE_PATH, null);
  const sessions = state?.sessions;
  if (!sessions || typeof sessions !== "object") return null;
  const hits = [];
  for (const [key, file] of Object.entries(sessions)) {
    if (typeof file !== "string" || file !== sessionFile) continue;
    const match = /^group:(oc_[^:]+)(:thread:.*)?$/.exec(key);
    if (!match) continue;
    hits.push({ chatId: match[1], kind: match[2] ? "thread" : "group" });
  }
  if (!hits.length) return null;
  const hit = hits.find((h) => h.kind === "group") ?? hits[0];
  let chatName;
  try {
    chatName = (await listChats(false, CHAT_LOOKUP_TIMEOUT_MS)).find(
      (chat) => chat.chatId === hit.chatId,
    )?.name;
  } catch {
    chatName = undefined; // 群列表拉不到 / 超时，只丢群名，不影响来源判定
  }
  return {
    origin: { chatId: hit.chatId, ...(chatName ? { chatName } : {}), via: "state.sessions" },
    originChatIds: [...new Set(hits.map((h) => h.chatId))],
  };
}

/** 会话文件的 cwd（jsonl 首行 meta 里有 cwd）：绑定时一并写进 binds，
 *  否则飞书侧 createSession 会用默认工作区，工具在错误目录执行。
 *  只读文件头部：会话 jsonl 可能有几十 MB。 */
async function sessionWorkspace(sessionFile) {
  let handle;
  try {
    handle = await open(sessionFile, "r");
    const buf = Buffer.alloc(8192);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    const head = buf.subarray(0, bytesRead).toString("utf8");
    const firstLine = head.split("\n").find((line) => line.trim().startsWith("{"));
    if (!firstLine) return undefined;
    const meta = JSON.parse(firstLine);
    return typeof meta.cwd === "string" && meta.cwd.trim() ? meta.cwd : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

async function tenantToken(timeoutMs) {
  if (tokenCache.token && Date.now() < tokenCache.expireAt) return tokenCache.token;
  const cfg = await readJson(CONFIG_PATH, null);
  if (!cfg?.appId || !cfg?.appSecret) {
    throw new Error(`读不到飞书应用凭据（${CONFIG_PATH}），请先在 pi 里 /feishu setup`);
  }
  const resp = await fetch(`${OPEN_API}/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
    ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  const data = await resp.json();
  if (data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`获取 tenant_access_token 失败：${data.code} ${data.msg}`);
  }
  // expire 是秒；提前 60s 过期，避免边界
  tokenCache = { token: data.tenant_access_token, expireAt: Date.now() + (data.expire ?? 7200) * 1000 - 60_000 };
  return tokenCache.token;
}

async function listChats(force = false, timeoutMs) {
  if (!force && chatsCache.items.length && Date.now() - chatsCache.at < CHATS_TTL_MS) {
    return chatsCache.items;
  }
  const token = await tenantToken(timeoutMs);
  const items = [];
  let pageToken = "";
  for (let page = 0; page < 5; page += 1) {
    const url = new URL(`${OPEN_API}/im/v1/chats`);
    url.searchParams.set("page_size", "100");
    if (pageToken) url.searchParams.set("page_token", pageToken);
    const resp = await fetch(url, {
      headers: { authorization: `Bearer ${token}` },
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    const data = await resp.json();
    if (data.code !== 0) {
      throw new Error(`拉取群列表失败：${data.code} ${data.msg}（应用需要 im:chat:readonly 权限）`);
    }
    for (const chat of data.data?.items ?? []) {
      items.push({
        chatId: chat.chat_id,
        name: chat.name?.trim() || chat.chat_id,
        external: Boolean(chat.external),
      });
    }
    if (!data.data?.has_more || !data.data?.page_token) break;
    pageToken = data.data.page_token;
  }
  items.sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  chatsCache = { at: Date.now(), items };
  return items;
}

function conversationOf(host, req) {
  // 优先按「本标签页」取（#542）：前端带 ?clientId=<自身 clientId>，宿主按该客户端取它正在看的
  // 对话。实测（2026-11-04）同一时刻：不带 clientId → c1（别的会话），带 → c4（用户眼前这条）。
  //
  // 二级回落：preferActive 认「agent-service 的当前对话（activeId）」。不传它的历史语义是
  // 「全局 lastActiveAt 最大的非子代理会话」，飞书侧会话流式输出时会把锚点抢走（本次事故根因）。
  // 两个字段都没写进 plugin-sdk 类型声明，但 readConversationForPlugins 认；任何一级取不到
  // 框架内部都会自动回落到 latest，无副作用。
  const clientId = typeof req?.query?.clientId === "string" ? req.query.clientId.trim() : "";
  const opts = { fallback: "latest-non-subagent", preferActive: true };
  if (clientId) opts.clientId = clientId;
  const snap = host.getActiveConversation?.(opts);
  if (!snap?.sessionFile) return null;
  return snap;
}

/**
 * 定锚「这次要绑定/解绑的会话」：前端把 /state 拿到的 sessionFile 原样回传，以它为准。
 *
 * 为什么不能只靠 conversationOf：它走 `getActiveConversation({fallback:"latest-non-subagent"})`，
 * 语义是「全局最近活跃的非子代理会话」，不是「用户眼前这条对话」。飞书侧会话正在流式输出时，
 * GET /state 与 POST /bind 之间就可能切走 → 浮层显示 A、绑定却写进 B（2026-11-04 实测踩中）。
 * 未传（老客户端）才回落到 conversationOf。
 *
 * 校验只要求「文件存在且是 .jsonl」：插件跑在本机，够用，也不会因会话目录搬迁误拒。
 * 返回 { sessionFile } 或 { error }（错误文案与原有报错口径一致）。
 */
function resolveSessionFile(given, conv) {
  const picked = typeof given === "string" ? given.trim() : "";
  if (!picked) {
    const fallback = conv?.sessionFile ?? "";
    if (!fallback) return { error: "没有可用的当前会话：请先打开一个对话。" };
    if (!existsSync(fallback)) {
      return { error: "这条会话还没有落盘（在对话里发一条消息后再绑定）。" };
    }
    return { sessionFile: fallback };
  }
  if (!picked.endsWith(".jsonl") || !existsSync(picked)) {
    return { error: "这条会话还没有落盘（在对话里发一条消息后再绑定）。" };
  }
  return { sessionFile: picked };
}

export default {
  async activate(host) {
    host.route("GET", "/state", async (req, res) => {
      const conv = conversationOf(host, req);
      const binds = await readBinds();
      if (!conv) {
        res.json({ ok: false, error: "没有可用的当前会话：请先在 pi-web-ui 里打开一个对话再绑定。" });
        return;
      }
      const boundEntry = Object.entries(binds.binds).find(([, v]) => v?.sessionFile === conv.sessionFile);
      const { origin, originChatIds } = (await originOf(conv.sessionFile)) ?? {
        origin: null,
        originChatIds: [],
      };
      res.json({
        ok: true,
        origin,
        originChatIds,
        session: {
          sessionFile: conv.sessionFile,
          sessionExists: existsSync(conv.sessionFile),
          title: conv.title || "",
          conversationId: conv.conversationId || "",
        },
        bound: boundEntry ? { chatId: boundEntry[0], ...boundEntry[1] } : null,
        allBinds: binds.binds,
        bindsPath: BINDS_PATH,
        configExists: existsSync(CONFIG_PATH),
      });
    });

    host.route("GET", "/chats", async (req, res) => {
      try {
        const items = await listChats(req.query?.refresh === "1");
        res.json({ ok: true, items });
      } catch (error) {
        res.status(502).json({ ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    });

    host.route("POST", "/bind", async (req, res) => {
      const chatId = String(req.body?.chatId || "").trim();
      const chatName = String(req.body?.chatName || "").trim();
      if (!chatId) {
        res.status(400).json({ ok: false, error: "缺少 chatId" });
        return;
      }
      // 会话未落盘（pi-web-ui 里新建但还没发消息）时不能绑：bridge 侧打开不存在的文件会报错
      const resolved = resolveSessionFile(req.body?.sessionFile, conversationOf(host, req));
      if (resolved.error) {
        res.status(400).json({ ok: false, error: resolved.error });
        return;
      }
      const sessionFile = resolved.sessionFile;
      // takeover=「切换绑定」：群已被别的会话占用时覆盖它，并把本会话原有绑定一并解除。
      // 默认仍是 409 —— 换绑会动到别的会话，必须由用户显式点确认后才带这个参数。
      const takeover = req.body?.takeover === true;
      const binds = await readBinds();
      const key = `group:${chatId}`;

      // 1 群 : 1 会话 —— 不做多群共享（takeover 时用「覆盖」表达换绑，而不是放宽口径）
      const existingForChat = binds.binds[key];
      const takenByOther = Boolean(existingForChat && existingForChat.sessionFile !== sessionFile);
      if (takenByOther && !takeover) {
        res.status(409).json({
          ok: false,
          error: `该群已绑定到另一个会话（${existingForChat.sessionFile.split("/").pop()}），请先在那里解绑。`,
        });
        return;
      }
      const chatForSession = Object.entries(binds.binds).find(
        ([k, v]) => k !== key && v?.sessionFile === sessionFile,
      );
      if (chatForSession && !takeover) {
        res.status(409).json({
          ok: false,
          error: `本会话已绑定到「${chatForSession[1]?.chatName || chatForSession[0]}」，1 个会话只能绑 1 个群，请先解绑。`,
        });
        return;
      }
      // 换绑：本会话原来的群一并解除（否则违反 1 群 : 1 会话）
      const unboundOther = chatForSession ? chatForSession[0] : null;
      if (unboundOther) delete binds.binds[unboundOther];

      const workspace = await sessionWorkspace(sessionFile);
      const now = Date.now();
      binds.version = 1;
      binds.binds[key] = {
        sessionFile,
        ...(workspace ? { workspace } : {}),
        ...(chatName ? { chatName } : {}),
        boundAt: now,
        boundFrom: "pi-web",
        // 只留痕，不向任何群发消息（沿用「群消息提示 = 不发」口径）
        ...(takenByOther
          ? { switchedFrom: existingForChat.sessionFile, switchedAt: now }
          : {}),
      };
      // 单次 rename 落盘：读-改-写之间没有中间态，不会留下「两边都没绑」的空档
      await writeJsonAtomic(BINDS_PATH, binds);
      res.json({
        ok: true,
        chatId,
        chatName,
        sessionFile,
        workspace,
        ...(takenByOther ? { switchedFrom: existingForChat.sessionFile } : {}),
        ...(unboundOther ? { unboundOther } : {}),
      });
    });

    host.route("POST", "/unbind", async (req, res) => {
      const resolved = resolveSessionFile(req.body?.sessionFile, conversationOf(host, req));
      if (resolved.error) {
        res.status(400).json({ ok: false, error: resolved.error });
        return;
      }
      const sessionFile = resolved.sessionFile;
      const binds = await readBinds();
      const keys = Object.keys(binds.binds).filter((k) => binds.binds[k]?.sessionFile === sessionFile);
      if (!keys.length) {
        res.json({ ok: true, removed: [] });
        return;
      }
      for (const k of keys) delete binds.binds[k];
      await writeJsonAtomic(BINDS_PATH, binds);
      res.json({ ok: true, removed: keys });
    });
  },
};
