/**
 * feishu-bind 客户端 —— 对话页顶部「🔗 群聊」按钮 → 自建浮层（不依赖宿主 modal API）。
 *
 * 链路：manifest `ui.chat.header` 声明按钮 → 用户点击 → 宿主按需 import 本文件（view:false）
 * → 顶层 register() 注册 onUiAction("feishu-bind:open") → open() 建浮层 →
 * 数据全走本插件自己的服务端路由 /plugins-api/feishu-bind/{state,chats,bind,unbind}。
 *
 * 兜底策略：error 一律原样显示（不伪造成功、不静默）。
 */
import { hostApi, apiBase, esc } from "@pi-web-ui/plugin-sdk/client";

const ACTION = "feishu-bind:open";
const API = apiBase("feishu-bind");

/**
 * 本标签页的 pi-web-ui clientId（#542）。宿主把它写在 `window.name` / `sessionStorage`，
 * 与 ws `hello` 用的是同一个 id，所以 `/plugins-api` 那一层的 clientId 校验能过。
 * 拿不到就返回空串 → 请求不带宽参数，服务端回落全局口径（不至于 400）。
 */
const CID_KEY = "pi-web-client-id";
const CID_NAME_PREFIX = "pi-web-client-id:";
const CID_NAME_MARK = "__PI_CID__:";

function clientId() {
  try {
    const name = typeof window !== "undefined" && typeof window.name === "string" ? window.name : "";
    if (name.startsWith(CID_NAME_PREFIX)) {
      const v = name.slice(CID_NAME_PREFIX.length).trim();
      if (v) return v;
    }
    const at = name.indexOf(CID_NAME_MARK);
    if (at !== -1) {
      const v = name.slice(at + CID_NAME_MARK.length).trim();
      if (v) return v;
    }
  } catch {
    /* window.name 读不到：继续试 sessionStorage */
  }
  try {
    return sessionStorage.getItem(CID_KEY) || "";
  } catch {
    return "";
  }
}

/** 给本插件的服务端路由带上 clientId（宿主挂载点据此定位本标签页）。 */
function withClient(path) {
  const cid = clientId();
  if (!cid) return path;
  return `${path}${path.includes("?") ? "&" : "?"}clientId=${encodeURIComponent(cid)}`;
}

let panel = null;

async function api(path, init) {
  const resp = await fetch(`${API}${withClient(path)}`, {
    headers: { "content-type": "application/json" },
    ...init,
  });
  let data;
  try {
    data = await resp.json();
  } catch {
    throw new Error(`服务端返回非 JSON（HTTP ${resp.status}）`);
  }
  if (!resp.ok || data?.ok === false) {
    throw new Error(data?.error || `HTTP ${resp.status}`);
  }
  return data;
}

function position() {
  if (!panel) return;
  const anchor = document.querySelector('button[data-action="feishu-bind:open"]');
  const vw = window.innerWidth;
  if (!anchor) {
    panel.style.left = "50%";
    panel.style.top = "64px";
    panel.style.transform = "translateX(-50%)";
    return;
  }
  const r = anchor.getBoundingClientRect();
  const w = panel.offsetWidth || 420;
  const left = Math.min(Math.max(12, r.left - w + r.width), vw - w - 12);
  panel.style.left = `${left}px`;
  panel.style.top = `${r.bottom + 8}px`;
  panel.style.transform = "none";
}

function close() {
  if (!panel) return;
  panel.remove();
  panel = null;
  document.removeEventListener("mousedown", onOutside, true);
  window.removeEventListener("resize", position);
  window.removeEventListener("scroll", position, true);
}

function onOutside(ev) {
  if (!panel) return;
  if (panel.contains(ev.target)) return;
  const anchor = document.querySelector('button[data-action="feishu-bind:open"]');
  if (anchor && anchor.contains(ev.target)) return;
  close();
}

/** 行内错误：不再静默失败（服务端错误、群被占用等一律显示出来）。 */
function showInlineError(host, message) {
  host.querySelector(".fb-err.fb-inline")?.remove();
  const err = document.createElement("div");
  err.className = "fb-err fb-inline";
  err.textContent = message;
  host.appendChild(err);
}

/** 行内二次确认，替代 window.confirm。
 *  为什么换掉 confirm：Chrome 在弹窗/多标签场景会静默拦掉连续 confirm（返回 false 且无提示），
 *  表现与「点了没反应」完全一致，无从排查。 */
function inlineConfirm(anchor, text, okLabel, onOk) {
  anchor.parentElement?.querySelector(".fb-confirm")?.remove();
  const box = document.createElement("div");
  box.className = "fb-confirm";
  box.innerHTML = `<span class="t">${esc(text)}</span>
		<button class="fb-btn" data-act="yes">${esc(okLabel)}</button>
		<button class="fb-btn ghost" data-act="no">取消</button>`;
  anchor.insertAdjacentElement("afterend", box);
  box.querySelector('[data-act="no"]').addEventListener("click", () => box.remove());
  box.querySelector('[data-act="yes"]').addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = "处理中…";
    try {
      await onOk();
      box.remove();
    } catch (error) {
      btn.disabled = false;
      btn.textContent = okLabel;
      const err = document.createElement("div");
      err.className = "fb-err";
      err.textContent = error.message;
      box.appendChild(err);
    }
  });
}

function shell(html) {
  return `
<style>
	.fb-panel {
		position: fixed; z-index: 9999; width: min(460px, calc(100vw - 24px));
		background: var(--bg-elev, #16161d); color: inherit;
		border: 1px solid var(--border, #333); border-radius: 12px;
		box-shadow: 0 12px 40px rgba(0,0,0,.45); overflow: hidden;
		font-size: 13px;
	}
	.fb-head { display:flex; align-items:center; gap:8px; padding: 10px 12px; border-bottom: 1px solid var(--border, #333); }
	.fb-head b { font-weight: 600; }
	.fb-close { margin-left:auto; background:none; border:none; color:inherit; opacity:.6; cursor:pointer; font-size:15px; line-height:1; padding:2px 4px; }
	.fb-close:hover { opacity: 1; }
	.fb-body { padding: 10px 12px 12px; max-height: min(60vh, 460px); overflow:auto; }
	.fb-meta { opacity:.75; font-size: 12px; word-break: break-all; line-height: 1.55; margin-bottom: 8px; }
	.fb-bound { background: var(--chip-bg, rgba(255,255,255,.06)); border:1px solid var(--border,#333); border-radius: 8px; padding: 8px 10px; margin-bottom: 10px; }
	.fb-bound .t { font-weight:600; margin-bottom:2px; }
	.fb-list { display:flex; flex-direction:column; gap:6px; }
	.fb-item { display:flex; align-items:center; gap:8px; padding: 7px 9px; border-radius: 8px; border:1px solid transparent; cursor:pointer; }
	.fb-item:hover { background: rgba(255,255,255,.05); border-color: var(--border,#333); }
	.fb-item .n { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
	.fb-tag { font-size:11px; padding:1px 6px; border-radius:4px; border:1px solid var(--border,#333); opacity:.75; flex:none; }
	.fb-tag.on { border-color: var(--accent,#7c5cff); color: var(--accent,#7c5cff); opacity:1; }
	.fb-tag.warn { border-color:#e5a04b; color:#e5a04b; opacity:1; }
	.fb-tag.fb-switch { cursor:pointer; }
	.fb-tag.fb-switch:hover { background: rgba(229,160,75,.14); }
	.fb-btn { background: var(--accent,#7c5cff); color:#fff; border:none; border-radius:6px; padding:5px 10px; cursor:pointer; font-size:12px; }
	.fb-btn.ghost { background:none; border:1px solid var(--border,#333); color:inherit; }
	.fb-btn:disabled { opacity:.5; cursor:default; }
	.fb-err { color:#e5484d; font-size:12px; margin-top:8px; white-space:pre-wrap; }
	.fb-err.fb-inline { background: rgba(229,72,77,.08); border:1px solid rgba(229,72,77,.35); border-radius:8px; padding:7px 9px; }
	.fb-confirm { display:flex; align-items:center; gap:6px; flex-wrap:wrap; margin:6px 0 2px; padding:8px 9px; border:1px dashed var(--border,#333); border-radius:8px; font-size:12px; }
	.fb-confirm .t { flex:1 1 100%; opacity:.85; white-space: pre-line; }
	.fb-confirm .fb-err { flex:1 1 100%; margin-top:2px; }
	.fb-warn { background: rgba(229,160,75,.10); border:1px solid rgba(229,160,75,.45); color:#e5a04b; border-radius:8px; padding:7px 9px; margin-bottom:8px; line-height:1.5; }
	.fb-hint { opacity:.6; font-size:11.5px; margin-top:8px; line-height:1.5; }
</style>
<div class="fb-head"><b>🔗 绑定飞书群</b><button class="fb-close" title="关闭">✕</button></div>
<div class="fb-body">${html}</div>`;
}

async function render() {
  if (!panel) return;
  const body = panel.querySelector(".fb-body");
  body.innerHTML = `<div class="fb-meta">读取中…</div>`;
  let state;
  try {
    state = await api("/state");
  } catch (error) {
    body.innerHTML = `<div class="fb-err">${esc(error.message)}</div>`;
    return;
  }

  const title = state.session?.title || "当前会话";
  // 本标签页正在看的对话：服务端只能给「全局最近活跃/activeId」，多标签时未必是这一条。
  // 对不上就明说，别让人在错误的会话上做绑定。
  const viewingId = (() => {
    try {
      return window.__piBridge?.getConversationId?.() ?? null;
    } catch {
      return null;
    }
  })();
  const mismatch = Boolean(
    viewingId && state.session?.conversationId && viewingId !== state.session.conversationId,
  );
  const meta = `
		<div class="fb-meta">
			会话：<b>${esc(title)}</b><br>
			${esc(state.session.sessionFile.split("/").pop() || "")}
		</div>
		${
      mismatch
        ? `<div class="fb-warn">⚠ 面板里这条可能不是你正在看的对话（你看的是 <b>${esc(viewingId)}</b>，这里拿到的是 <b>${esc(state.session.conversationId)}</b>）。<br>请先切到目标对话，再点「🔗 群聊」重新打开本面板。</div>`
        : ""
    }`;

  if (state.bound) {
    const b = state.bound;
    body.innerHTML = `${meta}
			<div class="fb-bound">
				<div class="t">已绑定：${esc(b.chatName || b.chatId)}</div>
				<div class="fb-meta" style="margin:4px 0 8px">${esc(b.chatId)}<br>工作区：${esc(b.workspace || "（默认）")}</div>
				<button class="fb-btn ghost" data-act="unbind">解绑</button>
			</div>
			<div class="fb-hint">该群下一条 @机器人 的提问会续到本会话。解绑后回落到该群原来的默认会话。</div>`;
  } else if (state.origin) {
    const o = state.origin;
    // 该群在 binds.pi.json 里已被显式绑定到别的会话：默认路由已被覆盖，不能再谎报「默认绑定」
    const occupied = state.allBinds?.[`group:${o.chatId}`];
    const conflict = Boolean(occupied && occupied.sessionFile !== state.session.sessionFile);
    const occupiedBy = occupied?.sessionFile ? occupied.sessionFile.split("/").pop() : "";
    body.innerHTML = `${meta}
			<div class="fb-bound">
				<div class="t">${conflict ? "默认来源群已绑定其它会话" : `默认绑定：${esc(o.chatName || o.chatId)}`}</div>
				<div class="fb-meta" style="margin:4px 0 8px">${esc(o.chatId)}<br>来源：飞书群会话（state.sessions）</div>
				${conflict ? "" : `<button class="fb-btn ghost" data-act="pin">固化绑定</button>`}
			</div>
			<div class="fb-hint">${
        conflict
          ? `该群在 binds.pi.json 里已指向「${esc(occupiedBy)}」，群消息会走那条会话，本会话收不到。要让本会话接管，先去那条会话解绑。`
          : `本会话由该群创建，群里 @机器人 已直接续到它（无需绑定即可用）；但未写入 binds.pi.json，bridge 重建会话后可能漂移。点「固化绑定」写入绑定表。`
      }</div>`;

    body.querySelector('[data-act="pin"]')?.addEventListener("click", (ev) => {
      inlineConfirm(
        ev.currentTarget,
        `把本会话固化绑定到「${o.chatName || o.chatId}」？会写入 binds.pi.json。`,
        "固化绑定",
        async () => {
          await api("/bind", {
            method: "POST",
            body: JSON.stringify({
              chatId: o.chatId,
              chatName: o.chatName || "",
              sessionFile: state.session.sessionFile,
            }),
          });
          await render();
        },
      );
    });
  } else {
    body.innerHTML = `${meta}
			${
        state.session.sessionExists === false
          ? `<div class="fb-meta">⚠ 这条会话还没有落盘（在对话里发一条消息后再绑定）。</div>`
          : `<div class="fb-meta">选择要把本会话绑定到的群：</div>
			<div class="fb-list" data-list><div class="fb-meta">读取群列表…</div></div>`
      }
			<div class="fb-hint">只列出机器人已加入的群。绑定后群里 @机器人 会直接接上本会话的上下文。</div>`;
    if (state.session.sessionExists !== false) await renderChats(body, state);
  }

  body.querySelector('[data-act="unbind"]')?.addEventListener("click", async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = "解绑中…";
    try {
      await api("/unbind", {
        method: "POST",
        body: JSON.stringify({ sessionFile: state.session.sessionFile }),
      });
      await render();
    } catch (error) {
      btn.disabled = false;
      btn.textContent = "解绑";
      showInlineError(body, error.message);
    }
  });
}

async function renderChats(body, state) {
  const list = body.querySelector("[data-list]");
  if (!list) return;
  let data;
  try {
    data = await api("/chats");
  } catch (error) {
    list.innerHTML = `<div class="fb-err">${esc(error.message)}</div>`;
    return;
  }
  const items = data.items || [];
  if (!items.length) {
    list.innerHTML = `<div class="fb-meta">机器人当前不在任何群里：请先把它拉进目标群。</div>`;
    return;
  }
  const allBinds = state.allBinds || {};
  const originChatIds = state.originChatIds || [];
  list.innerHTML = items
    .map((chat) => {
      const bind = allBinds[`group:${chat.chatId}`];
      const mine = bind && bind.sessionFile === state.session.sessionFile;
      const occupied = Boolean(bind && !mine);
      const tag = mine
        ? `<span class="fb-tag on">已绑定本会话</span>`
        : occupied
          ? `<span class="fb-tag warn fb-switch" title="把该群切换绑定到本会话">切换绑定</span>`
          : originChatIds.includes(chat.chatId)
            ? `<span class="fb-tag on">默认来源</span>`
            : "";
      const blockedBy = bind && !mine ? String(bind.sessionFile || "").split("/").pop() : "";
      return `<div class="fb-item" data-chat-id="${esc(chat.chatId)}" data-chat-name="${esc(chat.name)}"${
        bind && !mine ? ` data-blocked="1" data-blocked-by="${esc(blockedBy)}"` : ""
      }>
				<span class="n">${esc(chat.name)}</span>${tag}
			</div>`;
    })
    .join("");

  for (const el of list.querySelectorAll(".fb-item")) {
    el.addEventListener("click", () => {
      const chatId = el.dataset.chatId;
      const chatName = el.dataset.chatName;
      // 被别的会话占用：「切换绑定」= 覆盖该群原绑定（原会话失去该群）+ 解除本会话原有绑定。
      // 二次确认必须写明这两件事，换绑会动到别人的绑定。
      if (el.dataset.blocked === "1") {
        const from = el.dataset.blockedBy || "未知会话";
        inlineConfirm(
          el,
          `把「${chatName}」切换绑定到本会话？\n原绑定会话（${from}）将失去该群。`,
          "切换绑定",
          async () => {
            await api("/bind", {
              method: "POST",
              body: JSON.stringify({
                chatId,
                chatName,
                sessionFile: state.session.sessionFile,
                takeover: true,
              }),
            });
            await render();
          },
        );
        return;
      }
      inlineConfirm(el, `把本会话绑定到「${chatName}」？`, "绑定", async () => {
        await api("/bind", {
          method: "POST",
          body: JSON.stringify({ chatId, chatName, sessionFile: state.session.sessionFile }),
        });
        await render();
      });
    });
  }
}

function open() {
  if (panel) {
    close();
    return;
  }
  panel = document.createElement("div");
  panel.className = "fb-panel";
  panel.innerHTML = shell(`<div class="fb-meta">读取中…</div>`);
  document.body.appendChild(panel);
  position();
  window.addEventListener("resize", position);
  window.addEventListener("scroll", position, true);
  setTimeout(() => document.addEventListener("mousedown", onOutside, true), 0);
  panel.querySelector(".fb-close")?.addEventListener("click", close);
  void render();
}

function register() {
  try {
    hostApi()?.onUiAction?.(ACTION, () => open());
  } catch {
    /* 宿主太旧：点击无反应优于崩（manifest apiVersion 会先拦住旧版） */
  }
}

register();

export default {
  mount() {
    register();
    return () => close();
  },
};
