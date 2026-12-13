// input: Cordis ctx、defineTool、AgentToolRegistry、配置、isSilent、store 管理器、retriever 与 embedChunks
// output: hitMeta 格式化函数与 5 个 memory_rag_* 工具的注册（含 DSH v0.3.0 AgentToolRegistry 按 Agent 可见性/并行标记/协作取消）
// pos: 宿主 Agent 工具接口层；修改本文件时同步更新本注释与 lib/README.md
import { normalizeChunk, plainChunk, parseDateBoundary, memoryTime, formatMemoryDate } from "./memory.js";
import { isAbortError, throwIfAborted } from "./provider.js";
import { sha } from "./store.js";

const simpleOutput = (render) => ({
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      ok: { type: "boolean", required: true },
      message: { type: "string", required: true },
      id: { type: "string" },
    },
  },
  render: (args, value) => [{ type: "text", text: render(value, args) }],
});

/** 工具执行上下文里拿当前会话 id；拿不到就留 null，不编造来源。 */
function sourceSessionOf(exec) {
  const id = exec?.agent?.session?.id;
  return typeof id === "string" && id.trim() !== "" ? id.trim() : null;
}

function tagsOf(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => String(item ?? "").trim()).filter(Boolean))].slice(0, 12);
}

function eventAtOf(value) {
  if (value === undefined || value === null || value === "") return null;
  return parseDateBoundary(value, false);
}

export function hitMeta(hit) {
  const date = formatMemoryDate(memoryTime(hit));
  const source = hit.sourceSessionId ? `src:${hit.sourceSessionId.slice(0, 12)}` : "";
  return [hit.section, date || "日期未知", source].filter(Boolean).join(" · ");
}

export function registerMemoryTools({ ctx, defineTool, AgentToolRegistry, getConfig, isSilent, store, retriever, embedChunks }) {
  // DSH v0.3.0+ 工具注册表重构：移除 ctx.tools.register(..., { when })，改用 AgentToolRegistry + ctx.tools.include()
  // 按 Agent 同步可见工具集；execute 内仍保留 enabled/isSilent 防御校验，兜底直接调用或离线夹具。
  const definitions = [
    defineTool({
      name: "memory_rag_add",
      host: "independent",
      description:
        "Add ONE durable memory entry to the vector memory store (the single source of truth). " +
        "Write only when the next session would go wrong, need rework, or repeat a mistake without it. " +
        "One entry = one independent fact or convention; conclusion first, objective third person. " +
        "No step-by-step logs, no one-off command output, no line numbers, no throwaway URLs. " +
        "Deduplicated by content hash within a section.",
      parameters: {
        section: { type: "string", required: true, description: "章节名，如「协作约定」「AI 工具栈」。不存在会自动新建。" },
        content: { type: "string", required: true, description: "一条记忆正文，一句话，结论先行。" },
        eventAt: {
          type: "string",
          description: "可选：该记忆对应的事件日期（ISO 8601 或 YYYY-MM-DD）；不填则只按记录时间检索。",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "可选：最多 12 个标签，用于关键词召回（项目名、模型名、错误码等）。",
        },
      },
      output: simpleOutput((v) => v?.message ?? "Saved."),
      async execute(args, exec) {
        await store.ready();
        throwIfAborted(exec?.signal);
        if (!getConfig().enabled) return { ok: false, message: "memory-rag 已停用。" };
        if (isSilent(exec?.agent?.session)) return { ok: false, message: "当前预设下 memory-rag 已静默。" };
        return store.withStoreLock(async () => {
          throwIfAborted(exec?.signal);
          const section = String(args?.section ?? "").trim();
          const text = String(args?.content ?? "").trim();
          if (section === "" || text === "") return { ok: false, message: "section 与 content 都不能为空。" };
          let eventAt;
          try {
            eventAt = eventAtOf(args?.eventAt);
          } catch (error) {
            return { ok: false, message: String(error?.message ?? error) };
          }
          const currentStore = store.getStore();
          const activeDuplicate = currentStore.chunks.find(
            (chunk) => chunk.status !== "superseded" && chunk.section === section && chunk.text === text,
          );
          if (activeDuplicate) {
            return { ok: true, id: activeDuplicate.id, message: `已存在相同条目（id=${activeDuplicate.id}），未重复写入。` };
          }
          const baseId = sha(`${section}\u0000${text}`).slice(0, 12);
          const existing = currentStore.chunks.find((chunk) => chunk.id === baseId);
          if (existing && existing.status === "superseded") {
            const activeTip = store.findActiveDescendant(existing);
            if (activeTip) {
              return {
                ok: false,
                id: activeTip.id,
                message: `相同内容只存在于历史版本（id=${baseId}，当前版本 id=${activeTip.id}）；请用 memory_rag_update 更新当前版本，或用 memory_rag_history 查看。`,
              };
            }
          }
          const id = existing ? store.uniqueChunkId(section, text, `readd:${Date.now()}`) : baseId;
          const now = Date.now();
          const entry = normalizeChunk({
            id,
            section,
            text,
            createdAt: now,
            updatedAt: now,
            eventAt,
            sourceSessionId: sourceSessionOf(exec),
            tags: tagsOf(args?.tags),
            status: "active",
            revision: 1,
            supersedes: null,
            supersededBy: null,
          });
          // 空间已经过期时只落原文，不 embed：否则新向量会混进旧签名的库。
          if (store.adoptCurrentSpaceForWrite() || store.getStore().stale) {
            const liveStore = store.getStore();
            const before = store.snapshotChunks();
            liveStore.chunks.push(plainChunk(entry));
            try {
              await store.saveStore();
            } catch (error) {
              liveStore.chunks = before;
              return { ok: false, message: `写入失败：${error?.message ?? error}` };
            }
            return {
              ok: true,
              id,
              message: `已写入「${section}」（id=${id}）原文；当前向量空间为 ${liveStore.model}，检索需先点「重建索引」。`,
            };
          }
          try {
            const [embedded] = await embedChunks([entry], { signal: exec?.signal });
            throwIfAborted(exec?.signal);
            const liveStore = store.getStore();
            const before = store.snapshotChunks();
            liveStore.chunks.push(embedded);
            try {
              await store.saveStore();
            } catch (error) {
              liveStore.chunks = before;
              throw error;
            }
            const suffix = liveStore.stale ? "（注意：当前库的向量已过期，请点「重建索引」让全库回到同一模型）" : "";
            return { ok: true, id, message: `已写入「${section}」（id=${id}），库中共 ${liveStore.chunks.length} 条。${suffix}` };
          } catch (error) {
            if (isAbortError(error, exec?.signal)) throw error;
            return { ok: false, message: `写入失败：${error?.message ?? error}` };
          }
        });
      },
    }),

    defineTool({
      name: "memory_rag_update",
      host: "independent",
      description:
        "Replace the text of ONE existing active memory entry, located by id. Use this to merge reinforcement " +
        "into an existing entry or to rewrite a conclusion that no longer holds — prefer this over adding " +
        "a near-duplicate. The old revision is retained as superseded; the vector is recomputed on write.",
      parameters: {
        id: { type: "string", required: true, description: "条目 id（memory_rag_search 结果里给出）。" },
        content: { type: "string", required: true, description: "新的条目正文（整条替换）。" },
        section: { type: "string", description: "可选：同时调整章节。" },
        eventAt: {
          type: "string",
          description: "可选：该记忆对应的事件日期（ISO 8601 或 YYYY-MM-DD）；不传则沿用旧值。",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "可选：替换标签列表；不传则沿用旧值。",
        },
      },
      output: simpleOutput((v) => v?.message ?? "Updated."),
      async execute(args, exec) {
        await store.ready();
        throwIfAborted(exec?.signal);
        if (!getConfig().enabled) return { ok: false, message: "memory-rag 已停用。" };
        if (isSilent(exec?.agent?.session)) return { ok: false, message: "当前预设下 memory-rag 已静默。" };
        return store.withStoreLock(async () => {
          throwIfAborted(exec?.signal);
          const id = String(args?.id ?? "").trim();
          const text = String(args?.content ?? "").trim();
          const currentStore = store.getStore();
          const index = currentStore.chunks.findIndex((chunk) => chunk.id === id);
          if (index < 0) return { ok: false, message: `找不到 id=${id} 的条目。` };
          if (text === "") return { ok: false, message: "content 不能为空。" };
          let current = currentStore.chunks[index];
          if (current.status === "superseded") {
            return {
              ok: false,
              id,
              message: `id=${id} 已是历史版本（被 ${current.supersededBy || "未知版本"} 取代）；请更新当前 active 版本。`,
            };
          }
          const section =
            typeof args?.section === "string" && args.section.trim() !== "" ? args.section.trim() : current.section;
          let nextEventAt = current.eventAt;
          if (args?.eventAt !== undefined) {
            try {
              nextEventAt = eventAtOf(args.eventAt);
            } catch (error) {
              return { ok: false, message: String(error?.message ?? error) };
            }
          }
          const nextTags = args?.tags !== undefined ? tagsOf(args.tags) : current.tags;
          const sameContent = section === current.section && text === current.text;
          const sameMeta = nextEventAt === current.eventAt && JSON.stringify(nextTags) === JSON.stringify(current.tags);
          if (sameContent && sameMeta) return { ok: true, id, message: `内容未变化（id=${id}）。` };

          // 若目标正文与其他 active 条目冲突则拒绝；若只与 superseded 历史版本重名，允许加版本盐回滚。
          if (!sameContent) {
            const activeConflict = currentStore.chunks.find(
              (chunk) => chunk.id !== current.id && chunk.status !== "superseded" && chunk.section === section && chunk.text === text,
            );
            if (activeConflict) {
              return { ok: false, id: activeConflict.id, message: `目标内容已存在（id=${activeConflict.id}），未写入版本链。` };
            }
          }

          // 空间过期时只改原文，不 embed：否则新向量会混进旧签名的库。
          const stale = store.adoptCurrentSpaceForWrite() || store.getStore().stale;
          const liveStore = store.getStore();
          current = liveStore.chunks[index];
          const now = Date.now();

          // 只改 metadata、正文与章节都没变：不制造无意义的版本。
          if (sameContent) {
            const before = store.snapshotChunks();
            current.eventAt = nextEventAt;
            current.tags = nextTags;
            current.updatedAt = now;
            current.sourceSessionId = current.sourceSessionId ?? sourceSessionOf(exec);
            try {
              await store.saveStore();
              return { ok: true, id: current.id, message: `已更新「${section}」（id=${current.id}）的元数据。` };
            } catch (error) {
              liveStore.chunks = before;
              return { ok: false, message: `更新失败：${error?.message ?? error}` };
            }
          }

          const revision = (Number.isInteger(current.revision) ? current.revision : 1) + 1;
          const rawNextId = sha(`${section}\u0000${text}`).slice(0, 12);
          const nextId = liveStore.chunks.some((chunk) => chunk.id === rawNextId)
            ? store.uniqueChunkId(section, text, `rev:${revision}`)
            : rawNextId;
          const newEntry = normalizeChunk({
            id: nextId,
            section,
            text,
            createdAt: now,
            updatedAt: now,
            eventAt: nextEventAt,
            sourceSessionId: sourceSessionOf(exec) ?? current.sourceSessionId,
            tags: nextTags,
            status: "active",
            revision,
            supersedes: current.id,
            supersededBy: null,
          });
          try {
            const prepared =
              stale || liveStore.stale ? plainChunk(newEntry) : (await embedChunks([newEntry], { signal: exec?.signal }))[0];
            throwIfAborted(exec?.signal);
            const before = store.snapshotChunks();
            current.status = "superseded";
            current.supersededBy = nextId;
            current.updatedAt = now;
            liveStore.chunks.push(prepared);
            try {
              await store.saveStore();
            } catch (error) {
              liveStore.chunks = before;
              throw error;
            }
            return {
              ok: true,
              id: nextId,
              message: `已更新「${section}」：v${revision}（新 id=${nextId}）；旧版本 v${revision - 1} 保留为 superseded。`,
            };
          } catch (error) {
            if (isAbortError(error, exec?.signal)) throw error;
            return { ok: false, message: `更新失败：${error?.message ?? error}` };
          }
        });
      },
    }),

    defineTool({
      name: "memory_rag_history",
      host: "independent",
      description:
        "Show the revision chain for ONE memory entry. Use it when the user asks what changed, " +
        "when a conclusion was replaced, or why an old fact is no longer retrieved.",
      parameters: {
        id: { type: "string", required: true, description: "任意一个版本的条目 id。" },
      },
      output: simpleOutput((v) => v?.message ?? "No history."),
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        await store.ready();
        throwIfAborted(exec?.signal);
        if (!getConfig().enabled) return { ok: false, message: "memory-rag 已停用。" };
        if (isSilent(exec?.agent?.session)) return { ok: false, message: "当前预设下 memory-rag 已静默。" };
        const id = String(args?.id ?? "").trim();
        const chunks = store.getStore().chunks;
        const target = chunks.find((chunk) => chunk.id === id);
        if (!target) return { ok: false, message: `找不到 id=${id} 的条目。` };
        const byId = new Map(chunks.map((chunk) => [chunk.id, chunk]));
        const seen = new Set();
        let root = target;
        while (root.supersedes && byId.has(root.supersedes) && !seen.has(root.id)) {
          seen.add(root.id);
          root = byId.get(root.supersedes);
        }
        const chain = [];
        const walked = new Set();
        let current = root;
        while (current && !walked.has(current.id)) {
          walked.add(current.id);
          chain.push(current);
          if (!current.supersededBy || !byId.has(current.supersededBy)) break;
          current = byId.get(current.supersededBy);
        }
        chain.sort((a, b) => (a.revision || 1) - (b.revision || 1));
        const body = chain
          .map((chunk) => {
            const status = chunk.status === "superseded" ? `superseded → ${chunk.supersededBy || "?"}` : "active";
            const date = formatMemoryDate(memoryTime(chunk)) || "日期未知";
            const source = chunk.sourceSessionId ? ` · src:${chunk.sourceSessionId}` : "";
            return `- v${chunk.revision || 1} [${status}] id=${chunk.id} · ${date}${source}\n  ${chunk.text}`;
          })
          .join("\n");
        return { ok: true, id, message: `版本链（${chain.length} 个版本）：\n${body}` };
      },
    }),

    defineTool({
      name: "memory_rag_delete",
      host: "independent",
      description:
        "Delete ONE memory entry by id. Irreversible: the entry is removed from the store. " +
        "Call memory_rag_search first to confirm the exact id and content.",
      parameters: {
        id: { type: "string", required: true, description: "要删除的条目 id。" },
      },
      output: simpleOutput((v) => v?.message ?? "Deleted."),
      async execute(args, exec) {
        await store.ready();
        throwIfAborted(exec?.signal);
        if (!getConfig().enabled) return { ok: false, message: "memory-rag 已停用。" };
        if (isSilent(exec?.agent?.session)) return { ok: false, message: "当前预设下 memory-rag 已静默。" };
        return store.withStoreLock(async () => {
          throwIfAborted(exec?.signal);
          const id = String(args?.id ?? "").trim();
          const currentStore = store.getStore();
          const index = currentStore.chunks.findIndex((c) => c.id === id);
          if (index < 0) return { ok: false, message: `找不到 id=${id} 的条目。` };
          store.adoptCurrentSpaceForWrite();
          const liveStore = store.getStore();
          const before = store.snapshotChunks();
          const [removed] = liveStore.chunks.splice(index, 1);
          // 修复版本链前后指针，避免删掉中间节点或末节点留下悬空引用。
          const prev = removed.supersedes ? liveStore.chunks.find((c) => c.id === removed.supersedes) : null;
          const next = removed.supersededBy ? liveStore.chunks.find((c) => c.id === removed.supersededBy) : null;
          if (prev) prev.supersededBy = next ? next.id : null;
          if (next) next.supersedes = prev ? prev.id : null;
          try {
            await store.saveStore();
            return { ok: true, id, message: `已删除「${removed.section}」（剩余 ${liveStore.chunks.length} 条）。` };
          } catch (error) {
            liveStore.chunks = before;
            return { ok: false, message: `删除失败：${error?.message ?? error}` };
          }
        });
      },
    }),

    defineTool({
      name: "memory_rag_search",
      host: "independent",
      description:
        "Hybrid semantic + keyword search over the memory store. Relevant entries are already injected automatically " +
        "each turn; use this only when you need a different angle, a wider net, an explicit time range, " +
        "history versions, or the exact id before updating or deleting an entry.",
      parameters: {
        query: { type: "string", required: true, description: "检索用的自然语言描述。" },
        limit: { type: "number", description: "返回条数，默认 8。" },
        since: { type: "string", description: "可选：起始日期（ISO 或 YYYY-MM-DD），按 eventAt 优先、否则 createdAt 过滤。" },
        until: { type: "string", description: "可选：结束日期（ISO 或 YYYY-MM-DD，包含当天）。" },
        includeSuperseded: {
          type: "boolean",
          description: "可选：true 时把历史版本也纳入检索，默认只搜 active。",
        },
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            ok: { type: "boolean", required: true },
            message: { type: "string", required: true },
          },
        },
        render: (_args, value) => [{ type: "text", text: value?.message ?? "No results." }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        await store.ready();
        throwIfAborted(exec?.signal);
        if (!getConfig().enabled) return { ok: false, message: "memory-rag 已停用。" };
        if (isSilent(exec?.agent?.session)) return { ok: false, message: "当前预设下 memory-rag 已静默。" };
        const query = String(args?.query ?? "").trim();
        if (query === "") return { ok: false, message: "query 不能为空。" };
        const limit = Number.isFinite(args?.limit) ? Math.max(1, Math.min(30, Math.trunc(args.limit))) : 8;
        try {
          const hits = await retriever.retrieve(query, limit, {
            since: args?.since,
            until: args?.until,
            includeSuperseded: args?.includeSuperseded === true,
            signal: exec?.signal,
          });
          if (hits.length === 0) return { ok: true, message: "没有匹配条目。" };
          const body = hits
            .map((h) => {
              const tags = Array.isArray(h.tags) && h.tags.length ? ` · tags=${h.tags.join(",")}` : "";
              const status = h.status === "superseded" ? "superseded" : "active";
              return `- (id=${h.id} · ${Number(h.score).toFixed(4)} · ${h.stage} · ${(h.matchedBy || []).join("+")} · ${hitMeta(h)}${tags} · ${status}) [${h.section}] ${h.text}`;
            })
            .join("\n");
          return { ok: true, message: `命中 ${hits.length} 条：\n${body}` };
        } catch (error) {
          if (isAbortError(error, exec?.signal)) throw error;
          return { ok: false, message: `检索失败：${error?.message ?? error}` };
        }
      },
    }),
  ];

  const toolNames = definitions.map((def) => def.name);

  if (typeof ctx.tools?.include === "function") {
    if (typeof AgentToolRegistry !== "function") {
      throw new Error("宿主包 @deepseek-ai/dsh-tools/pipeline 缺少 AgentToolRegistry；memory-rag 无法注册按 Agent 可见的工具");
    }
    const registry = new AgentToolRegistry();
    const mount = () => {
      const disposers = definitions.map((def) => registry.register(def));
      const uninclude = ctx.tools.include(registry);
      return () => {
        if (typeof uninclude === "function") uninclude();
        for (const dispose of disposers) {
          if (typeof dispose === "function") dispose();
        }
      };
    };
    if (typeof ctx.effect === "function") {
      ctx.effect(mount, "memory-rag: tools");
    } else {
      mount();
    }
    return {
      registry,
      toolNames,
      syncAgent(agent) {
        if (!agent) return;
        registry.set(agent, isSilent(agent.session) ? [] : toolNames);
      },
    };
  }

  // 离线最小测试夹具仅提供单参 ctx.tools.register(def) 时回退；不再传递 DSH v0.3.0 已移除的 { when }。
  for (const def of definitions) {
    ctx.tools.register(def);
  }
  return {
    registry: null,
    toolNames,
    syncAgent() {},
  };
}
