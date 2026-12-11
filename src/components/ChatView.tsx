import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import type {
  AuditRow,
  ChatDeltaPayload,
  ChatDonePayload,
  ChatErrorPayload,
  ChatMessageRow,
  ChatStatusPayload,
  ContextUsage,
  ModelInfo,
  Session,
  SourceRow,
  ToolApproval,
  ToolEventPayload,
  ToolRunRow,
  RagIndexedPayload,
  ToolActivity,
  PickedAttachment,
} from "../types";
import Sidebar from "./Sidebar";
import ChatMessage from "./Message";
import Composer from "./Composer";
import ModelPicker from "./ModelPicker";
import ConfirmDialog from "./ConfirmDialog";

interface Props {
  models: ModelInfo[];
  providerLabels: Record<string, string>;
  onModelsChanged: () => void;
}

const MODEL_STORAGE_KEY = "legamind.lastModel";

function formatTokens(value: number): string {
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

export default function ChatView(props: Props) {
  const [sessions, setSessions] = createSignal<Session[]>([]);
  const [activeId, setActiveId] = createSignal<string | null>(null);
  const [messages, setMessages] = createSignal<ChatMessageRow[]>([]);
  const [modelId, setModelId] = createSignal("");
  const [requestId, setRequestId] = createSignal<string | null>(null);
  const [streamText, setStreamText] = createSignal("");
  const [statusText, setStatusText] = createSignal<string | null>(null);
  const [commandBusy, setCommandBusy] = createSignal(false);
  const [webEnabled, setWebEnabled] = createSignal(true);
  const [goalOpen, setGoalOpen] = createSignal(false);
  const [goalObjective, setGoalObjective] = createSignal("");
  const [goalCriteria, setGoalCriteria] = createSignal("");
  const [goalMaxRounds, setGoalMaxRounds] = createSignal(3);
  const [goalPaused, setGoalPaused] = createSignal(false);
  type GoalState = {
    objective: string;
    criteria: string;
    round: number;
    max: number;
    status: "running" | "paused" | "done" | "error";
    report: string;
  };
  const GOAL_KEY = "legamind.goal.v1";
  const [goal, setGoal] = createSignal<GoalState | null>(null);
  // Не удаляем сохранённую цель до завершения попытки восстановления в onMount.
  const [goalRestored, setGoalRestored] = createSignal(false);
  // Цель переживает перезапуск: сохраняем в localStorage, при загрузке — пауза.
  createEffect(() => {
    const state = goal();
    if (!state) {
      if (goalRestored()) localStorage.removeItem(GOAL_KEY);
      return;
    }
    try {
      localStorage.setItem(
        GOAL_KEY,
        JSON.stringify({ ...state, sessionId: activeId() ?? "" }),
      );
    } catch {
      // хранилище недоступно — работаем без персистентности
    }
  });
  const [sourcesByMessage, setSourcesByMessage] = createSignal<Record<string, SourceRow[]>>({});
  const [approval, setApproval] = createSignal<ToolApproval | null>(null);
  const [toolRuns, setToolRuns] = createSignal<ToolRunRow[] | null>(null);
  const [auditRows, setAuditRows] = createSignal<AuditRow[]>([]);
  const [rollbackOpen, setRollbackOpen] = createSignal(false);
  const [ragEnabled, setRagEnabled] = createSignal(true);
  const [indexStats, setIndexStats] = createSignal<{ chunks: number; files: number } | null>(null);
  const [undoOpen, setUndoOpen] = createSignal(false);
  const [toolsLive, setToolsLive] = createSignal<ToolActivity[]>([]);
  const [toolsByMessage, setToolsByMessage] = createSignal<Record<string, ToolActivity[]>>({});
  const [approvalRemember, setApprovalRemember] = createSignal(false);
  const [attachments, setAttachments] = createSignal<PickedAttachment[]>([]);
  const autoIndexed = new Set<string>();
  let projectMenu: HTMLDetailsElement | undefined;
  const [context, setContext] = createSignal<ContextUsage | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  const [notice, setNotice] = createSignal<string | null>(null);
  const [editingId, setEditingId] = createSignal<string | null>(null);
  const [editText, setEditText] = createSignal("");
  let scroller: HTMLDivElement | undefined;
  let stickToBottom = true;
  let restoringScroll = false;
  let restoreTimer: number | undefined;
  const scrollKey = (id: string) => `legamind.scroll.${id}`;

  const busy = () => requestId() !== null;
  const activeSession = createMemo(() => sessions().find((s) => s.id === activeId()) ?? null);

  const lastUserId = createMemo(() => {
    const list = messages().filter((m) => m.role === "user");
    return list.length > 0 ? list[list.length - 1].id : null;
  });
  const lastAssistantId = createMemo(() => {
    const list = messages().filter((m) => m.role === "assistant");
    return list.length > 0 ? list[list.length - 1].id : null;
  });

  const modelLabel = (id: string | null) => {
    if (!id) return "Ассистент";
    const found = props.models.find((m) => m.id === id);
    return found?.label ?? id;
  };

  const defaultModel = () => {
    const stored = localStorage.getItem(MODEL_STORAGE_KEY);
    if (stored && props.models.some((m) => m.id === stored)) return stored;
    const preferred = props.models.find((m) => m.id === "local/qwen3-14b");
    const local = props.models.find((m) => m.kind === "local");
    return preferred?.id ?? local?.id ?? props.models[0]?.id ?? "";
  };

  const refreshSessions = async () => {
    setSessions(await api.sessionsList());
  };

  const refreshContext = async () => {
    const id = activeId();
    const model = modelId();
    if (!id || !model) {
      setContext(null);
      return;
    }
    try {
      setContext(await api.contextUsage(id, model));
    } catch {
      setContext(null);
    }
  };

  const loadSources = async (id: string) => {
    try {
      const list = await api.sourcesList(id);
      const grouped: Record<string, SourceRow[]> = {};
      for (const source of list) {
        (grouped[source.message_id] ??= []).push(source);
      }
      setSourcesByMessage(grouped);
    } catch {
      setSourcesByMessage({});
    }
  };

  const workdirName = () => {
    const path = activeSession()?.workdir;
    if (!path) return "Выбрать папку";
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? "Папка";
  };

  const trustLabel = () => {
    switch (activeSession()?.trust ?? "workspace") {
      case "read_only":
        return "только чтение";
      case "full":
        return "полный доступ";
      default:
        return "рабочая папка";
    }
  };

  const reasoningOptions = () => {
    const model = props.models.find((m) => m.id === modelId());
    if (!model) return [] as { value: string; label: string }[];
    if (model.kind === "local") {
      return model.thinks
        ? [
            { value: "off", label: "Без размышлений" },
            { value: "on", label: "С размышлениями" },
          ]
        : [];
    }
    if (model.efforts.length > 0) {
      const labels: Record<string, string> = {
        low: "Низкое",
        high: "Среднее",
        max: "Максимальное",
      };
      return [
        { value: "off", label: "Без размышлений" },
        ...model.efforts.map((level) => ({ value: level, label: labels[level] ?? level })),
      ];
    }
    return [
      { value: "off", label: "Без размышлений" },
      { value: "low", label: "Низкое" },
      { value: "high", label: "Среднее" },
      { value: "max", label: "Максимальное" },
    ];
  };

  const updatePolicy = async (patch: { mode?: string; trust?: string; reasoning?: string }) => {
    const id = activeId();
    if (!id) return;
    try {
      const session = await api.sessionSetPolicy(id, patch);
      setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
      setNotice("Настройки сессии обновлены");
    } catch (err) {
      setError(String(err));
    }
  };

  const changeTrust = (value: string) => {
    if (
      value === "full" &&
      !window.confirm(
        "Полный доступ: модель сможет изменять, создавать и удалять любые файлы и настройки этой машины. Включить?",
      )
    ) {
      setSessions((prev) => [...prev]);
      return;
    }
    void updatePolicy({ trust: value });
  };

  const refreshIndexStats = async () => {
    const id = activeId();
    if (!id) {
      setIndexStats(null);
      return;
    }
    try {
      setIndexStats(await api.ragStatus(id));
    } catch {
      setIndexStats(null);
    }
  };

  const chooseWorkdir = async () => {
    const id = activeId();
    if (!id) {
      setError("Сначала создайте сессию");
      return;
    }
    let path: string | null = null;
    try {
      path = await api.pickFolder();
    } catch {
      path = null;
    }
    if (!path) {
      const manual = window.prompt(
        "Путь к рабочей папке проекта (создастся, если её нет):",
        activeSession()?.workdir ?? "",
      );
      if (!manual || !manual.trim()) return;
      path = manual.trim();
    }
    try {
      const session = await api.sessionSetWorkdir(id, path, true);
      setSessions((prev) => prev.map((s) => (s.id === session.id ? session : s)));
      setNotice("Рабочая папка выбрана, строю индекс…");
      try {
        const stats = await api.ragReindex(id);
        setIndexStats(stats);
        setNotice(`Индекс готов: ${stats.chunks} фрагментов из ${stats.files} файлов`);
        void api.watchWorkdir(id).catch(() => {});
      } catch (err) {
        setNotice(`Рабочая папка: ${session.workdir}. Индекс не построен: ${String(err)}`);
      }
    } catch (err) {
      setError(String(err));
    }
  };

  const openWorkdir = async () => {
    const path = activeSession()?.workdir;
    if (!path) return;
    try {
      await api.openPath(path);
    } catch (err) {
      setError(String(err));
    }
  };

  const openToolHistory = async () => {
    const id = activeId();
    if (!id) return;
    try {
      setToolRuns(await api.toolRunsList(id, 20));
      setAuditRows(await api.auditList(id, 30));
    } catch (err) {
      setError(String(err));
    }
  };

  const performRollback = async () => {
    setRollbackOpen(false);
    const id = activeId();
    if (!id) return;
    try {
      setNotice(await api.toolRollbackSession(id));
      await openToolHistory();
      await refreshContext();
    } catch (err) {
      setError(String(err));
    }
  };

  const undoLastChange = () => setUndoOpen(true);

  const performUndo = async () => {
    setUndoOpen(false);
    const id = activeId();
    if (!id) return;
    try {
      setNotice(await api.toolUndoLast(id));
    } catch (err) {
      setError(String(err));
    }
  };

  const indexProject = async () => {
    const id = activeId();
    if (!id) return;
    try {
      setNotice("Индексирую рабочую папку…");
      const stats = await api.ragReindex(id);
      setIndexStats(stats);
      setNotice(`Индекс готов: ${stats.chunks} фрагментов из ${stats.files} файлов`);
    } catch (err) {
      setError(String(err));
    }
  };

  const closeProjectMenu = () => projectMenu?.removeAttribute("open");

  const toggleRag = async () => {
    try {
      const next = !ragEnabled();
      setRagEnabled(await api.ragSetEnabled(next));
      setNotice(next ? "RAG включён" : "RAG выключен");
    } catch (err) {
      setError(String(err));
    }
  };

  const embedProject = async () => {
    const id = activeId();
    if (!id) return;
    setNotice("Векторизую проект…");
    try {
      const stats = await api.ragEmbedProject(id);
      setNotice(
        `Векторы: ${stats.embedded} из ${stats.total} · ${stats.model || "модель не выбрана"}`,
      );
    } catch (err) {
      setNotice(null);
      setError(String(err));
    }
  };

  const clearPermissions = async () => {
    const id = activeId();
    if (!id) return;
    try {
      await api.sessionPermissionsClear(id);
      setNotice("Разрешения на действия в этой сессии сброшены");
    } catch (err) {
      setError(String(err));
    }
  };

  const toggleWeb = async () => {
    try {
      const config = await api.webConfigSet({ enabled: !webEnabled() });
      setWebEnabled(config.enabled);
      setNotice(
        config.enabled
          ? "Интернет включён: перед ответом модель получит результаты поиска"
          : "Интернет выключен",
      );
    } catch (err) {
      setError(String(err));
    }
  };

  const ensureIndex = async (id: string, workdir: string | null) => {
    if (!workdir || !ragEnabled() || autoIndexed.has(id)) return;
    autoIndexed.add(id);
    try {
      const stats = await api.ragStatus(id);
      setIndexStats(stats);
      if (stats.chunks === 0) {
        const built = await api.ragReindex(id);
        setIndexStats(built);
        setNotice(
          `Индекс построен автоматически: ${built.chunks} фрагментов из ${built.files} файлов`,
        );
      }
    } catch {
      // Фоновая индексация не должна мешать работе чата.
    }
  };

  const focusMessage = (messageId: string) => {
    window.setTimeout(() => {
      const element = document.getElementById(`msg-${messageId}`);
      if (!element) return;
      element.scrollIntoView({ behavior: "smooth", block: "center" });
      element.classList.add("flash");
      window.setTimeout(() => element.classList.remove("flash"), 2200);
    }, 200);
  };

  const openSession = async (id: string, messageId?: string) => {
    const previous = activeId();
    if (previous && previous !== id && scroller && !restoringScroll) {
      localStorage.setItem(scrollKey(previous), String(scroller.scrollTop));
    }
    if (previous !== id) {
      restoringScroll = true;
      const raw = localStorage.getItem(scrollKey(id));
      const saved = raw === null ? null : Math.max(0, Number(raw) || 0);
      if (restoreTimer) window.clearTimeout(restoreTimer);
      const apply = () => {
        if (!scroller || activeId() !== id) return;
        scroller.scrollTop = saved === null ? scroller.scrollHeight : saved;
        stickToBottom =
          scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 60;
        restoringScroll = false;
      };
      restoreTimer = window.setTimeout(apply, 350);
      window.setTimeout(() => {
        if (restoringScroll) apply();
      }, 1000);
    }
    setActiveId(id);
    setError(null);
    setToolsLive([]);
    setToolsByMessage({});
    setMessages(await api.messagesList(id));
    const toolRows = await api.messageTools(id);
    const grouped: Record<string, ToolActivity[]> = {};
    toolRows.forEach((row, index) => {
      const list = grouped[row.message_id] ?? [];
      list.push({
        id: `${row.message_id}-${index}`,
        tool: row.tool,
        path: row.path,
        summary: row.summary,
        detail: row.output,
        ok: row.ok,
        status: "done",
      });
      grouped[row.message_id] = list;
    });
    setToolsByMessage(grouped);
    await loadSources(id);
    const session = sessions().find((s) => s.id === id);
    if (session && props.models.some((m) => m.id === session.model_id)) {
      setModelId(session.model_id);
    }
    await refreshContext();
    void ensureIndex(id, session?.workdir ?? null);
    if (session?.workdir) {
      void api.watchWorkdir(id).catch(() => {});
    } else {
      void api.unwatchWorkdir().catch(() => {});
    }
    if (messageId) focusMessage(messageId);
  };

  // Сессии для command palette и переход из неё.
  createEffect(() => {
    window.dispatchEvent(new CustomEvent("legamind:sessions", { detail: sessions() }));
  });
  const onPaletteSession = (event: Event) => {
    const id = (event as CustomEvent<string>).detail;
    if (id) void openSession(id);
  };
  window.addEventListener("legamind:open-session", onPaletteSession);
  onCleanup(() => window.removeEventListener("legamind:open-session", onPaletteSession));

  onMount(() => {
    const onHotkey = (event: KeyboardEvent) => {
      if (event.altKey && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        const list = sessions();
        if (list.length === 0) return;
        const current = list.findIndex((item) => item.id === activeId());
        const step = event.key === "ArrowDown" ? 1 : -1;
        const next = list[(current + step + list.length) % list.length];
        if (next) void openSession(next.id);
        return;
      }
      if (event.altKey && event.key.toLowerCase() === "c") {
        event.preventDefault();
        window.dispatchEvent(new Event("legamind:focus-composer"));
      }
    };
    window.addEventListener("keydown", onHotkey);
    onCleanup(() => window.removeEventListener("keydown", onHotkey));
  });

  const importChat = async () => {
    try {
      const picked = await open({
        multiple: false,
        filters: [{ name: "Чат", extensions: ["json", "md", "markdown", "txt"] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const result = await api.importChat(picked);
      await refreshSessions();
      await openSession(result.session_id);
      setNotice(`Импортировано ${result.messages} сообщений: ${result.title}`);
    } catch (err) {
      setError(String(err));
    }
  };

  const setSessionFolder = async (id: string, folder: string) => {
    await api.sessionsSetFolder(id, folder);
    await refreshSessions();
  };

  const createSession = async () => {
    const chosen = modelId() || defaultModel();
    if (!chosen) {
      setError("Нет доступных моделей");
      return;
    }
    const session = await api.sessionsCreate(chosen);
    setSessions([session, ...sessions()]);
    setActiveId(session.id);
    setMessages([]);
    setContext(null);
    setError(null);
  };

  const renameSession = async (id: string, title: string) => {
    await api.sessionsRename(id, title);
    await refreshSessions();
  };

  const pinSession = async (id: string, pinned: boolean) => {
    try {
      await api.sessionPin(id, pinned);
      await refreshSessions();
    } catch (err) {
      setError(String(err));
    }
  };

  const deleteSession = async (id: string) => {
    const rid = requestId();
    if (rid && activeId() === id) await api.chatStop(rid);
    await api.sessionsDelete(id);
    const rest = sessions().filter((s) => s.id !== id);
    setSessions(rest);
    if (activeId() === id) {
      if (rest.length > 0) {
        await openSession(rest[0].id);
      } else {
        setActiveId(null);
        setMessages([]);
        setContext(null);
      }
    }
  };

  const beginStream = (id: string, removed: string[] = []) => {
    if (removed.length > 0) {
      setMessages((prev) => prev.filter((m) => !removed.includes(m.id)));
    }
    setRequestId(id);
    setStreamText("");
    setStatusText(null);
    setError(null);
    setToolsLive([]);
    setApprovalRemember(false);
  };

  const runCommand = async (raw: string) => {
    const id = activeId();
    if (!id) {
      setError("Сначала создайте сессию");
      return;
    }
    const chosen = modelId() || defaultModel();
    setCommandBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.chatCommand(id, chosen, raw);
      if (result.kind === "clear") {
        setMessages([]);
        setContext(null);
        setNotice(result.text);
      } else if (result.kind === "compact") {
        setMessages(result.message ? [result.message] : []);
        setNotice(result.text);
        await refreshContext();
      } else {
        setNotice(result.text);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setCommandBusy(false);
    }
  };

  const send = async (text: string) => {
    const trimmed = text.trim();
    if (trimmed.startsWith("/")) {
      await runCommand(trimmed);
      return;
    }    setError(null);
    setNotice(null);
    stickToBottom = true;
    let session = activeSession();
    if (!session) {
      const chosen = modelId() || defaultModel();
      if (!chosen) {
        setError("Выберите модель и создайте сессию");
        return;
      }
      session = await api.sessionsCreate(chosen);
      setSessions((prev) => [session!, ...prev]);
      setActiveId(session.id);
      setMessages([]);
    }
    const chosen = modelId() || defaultModel();
    try {
      const start = await api.chatSend(
        session.id,
        text,
        chosen,
        attachments().map((file) => ({
          name: file.name,
          path: file.path,
          content: file.content,
          data_url: file.data_url,
        })),
      );
      setAttachments([]);
      setMessages((prev) => [...prev, start.message]);
      beginStream(start.request_id);
      if (session.title === "Новая сессия") {
        const title = text.length > 48 ? text.slice(0, 48) + "…" : text;
        await api.sessionsRename(session.id, title);
        await refreshSessions();
      }
    } catch (err) {
      setError(String(err));
    }
  };

  const goalPrompt = (state: {
    objective: string;
    criteria: string;
    round: number;
    max: number;
  }) =>
    `[РЕЖИМ ЦЕЛИ]\nЦель: ${state.objective}\nКритерии готовности: ${state.criteria || "определи сам и зафиксируй"}\nРаунд ${state.round} из ${state.max}.\n` +
    `Выполни следующий конкретный шаг по цели. Если доступны инструменты и рабочая папка — используй их, не выдумывай содержимое файлов.\n` +
    `Если все критерии уже выполнены, начни ответ со слова GOAL_DONE и дай короткий отчёт: что сделано, чем подтверждено, что осталось.\n` +
    `Иначе закончи ответ строкой NEXT: <что делать в следующем раунде>.`;

  const startGoal = () => {
    const objective = goalObjective().trim();
    if (!objective) {
      setError("Опишите цель");
      return;
    }
    const max = Math.min(10, Math.max(1, goalMaxRounds()));
    const state = {
      objective,
      criteria: goalCriteria().trim(),
      round: 1,
      max,
      status: "running" as const,
      report: "",
    };
    setGoal(state);
    setGoalPaused(false);
    setGoalOpen(false);
    void send(goalPrompt(state));
  };

  const advanceGoal = async (force = false) => {
    const state = goal();
    const id = activeId();
    if (!state || !id || state.status === "done" || state.status === "error") return;
    if (goalPaused() && !force) {
      setGoal({ ...state, status: "paused" });
      return;
    }
    try {
      const list = await api.messagesList(id);
      const lastAssistant = [...list].reverse().find((message) => message.role === "assistant");
      const last = lastAssistant?.content ?? "";
      if (last.includes("GOAL_DONE")) {
        setGoal({ ...state, status: "done", report: last });
        return;
      }
      if (state.round >= state.max) {
        setGoal({
          ...state,
          status: "done",
          report: last || state.report || "Достигнут лимит раундов.",
        });
        return;
      }
      const next = {
        ...state,
        round: state.round + 1,
        status: "running" as const,
        report: last.slice(-1200),
      };
      setGoal(next);
      setGoalPaused(false);
      await send(goalPrompt(next));
    } catch (err) {
      setError(String(err));
      setGoal({ ...state, status: "error" });
    }
  };

  const pauseGoal = () => {
    setGoalPaused(true);
    const state = goal();
    if (state) setGoal({ ...state, status: "paused" });
  };

  const resumeGoal = () => {
    const state = goal();
    if (!state) return;
    setGoalPaused(false);
    setGoal({ ...state, status: "running" });
    void advanceGoal(true);
  };

  const stopGoal = () => {
    setGoal(null);
    setGoalPaused(false);
    setGoalOpen(false);
  };

  const attachFile = async () => {
    if (attachments().length >= 2) {
      setNotice("Можно приложить не больше двух файлов");
      return;
    }
    try {
      const file = await api.pickTextAttachment();
      if (file) setAttachments((prev) => [...prev, file]);
    } catch (err) {
      setError(String(err));
    }
  };

  const stop = async () => {
    const current = approval();
    if (current) {
      setApproval(null);
      try {
        await api.toolApprove(current.approval_id, false);
      } catch {
        /* подтверждение уже истекло */
      }
    }
    const id = requestId();
    if (id) await api.chatStop(id);
  };

  const regenerate = async () => {
    const id = activeId();
    if (!id || busy()) return;
    const chosen = modelId() || defaultModel();
    try {
      const start = await api.chatRegenerate(id, chosen);
      beginStream(start.request_id, start.removed_ids);
    } catch (err) {
      setError(String(err));
    }
  };

  const rate = async (message: ChatMessageRow, rating: number) => {
    let note: string | null = null;
    if (rating < 0) {
      const answer = window.prompt(
        "Что было не так? Правило сохранится и будет учитываться в ответах (можно оставить пустым):",
        "",
      );
      if (answer === null) return;
      note = answer.trim() || null;
    }
    try {
      await api.feedbackSet(message.id, message.session_id, rating, note);
      setNotice(
        rating > 0
          ? "Спасибо, оценка сохранена"
          : note
            ? "Правило сохранено — смотрите экран «Обучение»"
            : "Оценка сохранена",
      );
    } catch (err) {
      setError(String(err));
    }
  };

  const startEdit = (message: ChatMessageRow) => {
    setEditingId(message.id);
    setEditText(message.content);
    setError(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditText("");
  };

  const saveEdit = async () => {
    const id = activeId();
    const messageId = editingId();
    if (!id || !messageId) return;
    const text = editText().trim();
    if (!text) return;
    const chosen = modelId() || defaultModel();
    try {
      const start = await api.chatEditAndResend(id, messageId, text, chosen);
      setMessages((prev) => [...prev.filter((m) => !start.removed_ids.includes(m.id)), start.message]);
      beginStream(start.request_id, []);
      cancelEdit();
    } catch (err) {
      setError(String(err));
    }
  };

  onMount(async () => {
    setModelId(defaultModel());
    try {
      const config = await api.webConfigGet();
      setWebEnabled(config.enabled);
    } catch {
      // Конфиг интернета недоступен — остаётся значение по умолчанию.
    }
    await refreshSessions();
    const list = await api.sessionsList();
    if (list.length > 0) {
      await openSession(list[0].id);
    }

    // Восстановление цели после перезапуска приложения: панель в паузе,
    // авто-продолжение только по явному нажатию «Продолжить».
    try {
      const raw = localStorage.getItem(GOAL_KEY);
      if (raw) {
        const stored = JSON.parse(raw) as Partial<GoalState> & { sessionId?: string };
        const valid =
          typeof stored.objective === "string" &&
          stored.objective.trim() !== "" &&
          typeof stored.round === "number" &&
          typeof stored.max === "number" &&
          stored.status !== "done";
        if (valid) {
          if (stored.sessionId && list.some((s) => s.id === stored.sessionId)) {
            await openSession(stored.sessionId);
          }
          setGoal({
            objective: stored.objective!,
            criteria: stored.criteria ?? "",
            round: stored.round!,
            max: stored.max!,
            status: "paused",
            report: stored.report ?? "",
          });
          setGoalPaused(true);
          setGoalOpen(true);
        } else {
          localStorage.removeItem(GOAL_KEY);
        }
      }
    } catch {
      localStorage.removeItem(GOAL_KEY);
    } finally {
      setGoalRestored(true);
    }

    const unlisteners: UnlistenFn[] = [];
    unlisteners.push(
      await listen<ChatDeltaPayload>("chat:delta", (event) => {
        if (event.payload.session_id !== activeId()) return;
        setStatusText(null);
        setStreamText((prev) => prev + event.payload.delta);
      }),
    );
    unlisteners.push(
      await listen<ChatStatusPayload>("chat:status", (event) => {
        if (event.payload.session_id !== activeId()) return;
        const { phase, label, device, seconds } = event.payload;
        if (phase === "loading") {
          setStatusText(`Загружаю ${label ?? "модель"}${device ? ` на ${device}` : ""}…`);
        } else if (phase === "ready") {
          setStatusText(
            `Модель готова${seconds ? ` за ${seconds.toFixed(1)} с` : ""}, генерирую…`,
          );
        } else if (phase === "connecting") {
          setStatusText(`Подключаюсь к ${label ?? "провайдеру"}…`);
        } else {
          setStatusText(null);
        }
      }),
    );
    unlisteners.push(
      await listen<ChatDonePayload>("chat:done", async (event) => {
        if (event.payload.session_id !== activeId()) {
          await refreshSessions();
          return;
        }
        setMessages((prev) => [...prev, event.payload.message]);
        const finishedTools = toolsLive();
        if (finishedTools.length > 0) {
          setToolsByMessage((prev) => ({
            ...prev,
            [event.payload.message.id]: finishedTools,
          }));
        }
        setToolsLive([]);
        setRequestId(null);
        setStreamText("");
        setStatusText(null);
        setApproval(null);
        if (event.payload.context) setContext(event.payload.context);
        if (event.payload.stopped) setNotice("Генерация остановлена");
        await loadSources(event.payload.session_id);
        await refreshSessions();
        props.onModelsChanged();
        if (!event.payload.stopped) void advanceGoal();
      }),
    );
    unlisteners.push(
      await listen<ChatErrorPayload>("chat:error", (event) => {
        if (event.payload.session_id !== activeId()) return;
        setError(event.payload.error);
        setToolsLive([]);
        setRequestId(null);
        setStreamText("");
        setStatusText(null);
        const state = goal();
        if (state && state.status === "running") {
          setGoal({ ...state, status: "error" });
        }
      }),
    );

    // M6: инструменты — подтверждение записи, статусы и карточки.
    unlisteners.push(
      await listen<ToolApproval>("tool:approval", (event) => {
        if (event.payload.session_id !== activeId()) return;
        setApproval(event.payload);
        setApprovalRemember(false);
        setStatusText("Жду подтверждения записи файла…");
        setToolsLive((prev) =>
          prev.map((item, index) =>
            index === prev.length - 1 && item.status === "running"
              ? {
                  ...item,
                  status: "pending",
                  detail: event.payload.diff ?? event.payload.command ?? item.detail,
                }
              : item,
          ),
        );
      }),
    );
    unlisteners.push(
      await listen<ToolEventPayload>("tool:call", (event) => {
        if (event.payload.session_id !== activeId()) return;
        const suffix = event.payload.path ? ` · ${event.payload.path}` : "";
        setStatusText(`Инструмент: ${event.payload.tool}${suffix}`);
        setToolsLive((prev) => [
          ...prev,
          {
            id: `${event.payload.request_id}-${prev.length}-${Date.now()}`,
            tool: event.payload.tool,
            path: event.payload.path,
            summary: null,
            detail: null,
            ok: true,
            status: "running",
          },
        ]);
      }),
    );
    unlisteners.push(
      await listen<ToolEventPayload>("tool:done", (event) => {
        if (event.payload.session_id !== activeId()) return;
        setStatusText(null);
        if (event.payload.summary) setNotice(event.payload.summary);
        setToolsLive((prev) => {
          const index = [...prev]
            .reverse()
            .findIndex(
              (item) => item.tool === event.payload.tool && item.status !== "done",
            );
          if (index < 0) return prev;
          const real = prev.length - 1 - index;
          return prev.map((item, position) =>
            position === real
              ? {
                  ...item,
                  status: "done",
                  ok: event.payload.ok,
                  summary: event.payload.summary ?? item.summary,
                  detail: event.payload.detail ?? item.detail,
                }
              : item,
          );
        });
      }),
    );

    unlisteners.push(
      await listen<RagIndexedPayload>("rag:indexed", (event) => {
        setIndexStats({ chunks: event.payload.chunks, files: event.payload.files });
      }),
    );

    // Ctrl+N из App: создать новую сессию.
    const newSession = () => createSession();
    window.addEventListener("legamind:new-session", newSession);
    onCleanup(() => window.removeEventListener("legamind:new-session", newSession));

    // Действия проекта из command palette.
    const paletteIndex = () => void indexProject();
    const paletteHistory = () => void openToolHistory();
    const paletteRag = () => void toggleRag();
    window.addEventListener("legamind:project-index", paletteIndex);
    window.addEventListener("legamind:tool-history", paletteHistory);
    window.addEventListener("legamind:rag-toggle", paletteRag);
    onCleanup(() => {
      window.removeEventListener("legamind:project-index", paletteIndex);
      window.removeEventListener("legamind:tool-history", paletteHistory);
      window.removeEventListener("legamind:rag-toggle", paletteRag);
    });

    onCleanup(() => {
      void api.unwatchWorkdir().catch(() => {});
    });

    onCleanup(() => unlisteners.forEach((fn) => fn()));

    api
      .ragGetEnabled()
      .then(setRagEnabled)
      .catch(() => {});
  });

  // Запоминаем позицию при переключении сессии и восстанавливаем её после загрузки.
  // Автопрокрутка вниз только если пользователь уже внизу.
  createEffect(() => {
    messages();
    streamText();
    if (!scroller || !activeId()) return;
    if (restoringScroll) return;
    if (stickToBottom) scroller.scrollTop = scroller.scrollHeight;
  });

  // Модели приходят асинхронно: выбираем модель, когда список появился.
  createEffect(() => {
    const list = props.models;
    if (list.length === 0) return;
    const current = modelId();
    if (!current || !list.some((m) => m.id === current)) {
      setModelId(defaultModel());
    }
  });

  // Индикатор контекста пересчитываем после каждого изменения истории.
  let contextTimer: number | undefined;
  createEffect(() => {
    activeId();
    modelId();
    messages().length;
    if (busy()) return;
    if (contextTimer) window.clearTimeout(contextTimer);
    contextTimer = window.setTimeout(() => {
      void refreshContext();
    }, 250);
  });
  onCleanup(() => {
    if (contextTimer) window.clearTimeout(contextTimer);
  });

  const chooseModel = (id: string) => {
    setModelId(id);
    localStorage.setItem(MODEL_STORAGE_KEY, id);
  };

  const contextTitle = () => {
    const usage = context();
    if (!usage) return "";
    return `Контекст: ${usage.used} из ${usage.limit} токенов, под ответ оставлено ${usage.reserve}. Обрезано сообщений: ${usage.dropped}.`;
  };

  return (
    <div class="chat-layout">
      <Sidebar
        sessions={sessions()}
        activeId={activeId()}
        onSelect={(id, messageId) => openSession(id, messageId)}
        onCreate={createSession}
        onImport={() => void importChat()}
        onRename={renameSession}
        onDelete={deleteSession}
        onPin={pinSession}
        onFolder={(id, folder) => void setSessionFolder(id, folder)}
      />
      <section class="chat-main">
        <header class="chat-head">
          <ModelPicker
            models={props.models}
            providerLabels={props.providerLabels}
            value={modelId()}
            onChange={chooseModel}
            disabled={busy()}
          />
          <Show when={context()}>
            <span
              class="context-chip"
              classList={{ warn: (context()!.used + context()!.reserve) / context()!.limit > 0.8 }}
              title={contextTitle()}
            >
              {formatTokens(context()!.used)} / {formatTokens(context()!.limit)}
            </span>
          </Show>
          <button
            classList={{ btn: true, small: true, active: webEnabled() }}
            title="Интернет: поиск перед ответом и источники"
            onClick={toggleWeb}
          >
            🌐 {webEnabled() ? "онлайн" : "офлайн"}
          </button>
          <span class="muted small">
            {activeSession() ? activeSession()!.title : "Сессия не выбрана"}
          </span>
        </header>

        <div class="chat-controls">
          <div class="project-chip">
            <button
              class="btn small"
              title={activeSession()?.workdir ?? "Выбрать рабочую папку проекта"}
              onClick={chooseWorkdir}
            >
              📁 {workdirName()}
            </button>
            <Show
              when={activeSession()?.workdir}
              fallback={<span class="muted small">папка не выбрана — инструменты выключены</span>}
            >
              <select
                class="btn small trust-select"
                value={activeSession()?.trust ?? "workspace"}
                title="Уровень доступа модели к файлам"
                onChange={(event) => changeTrust(event.currentTarget.value)}
              >
                <option value="read_only">🔒 Только чтение</option>
                <option value="workspace">🔧 Рабочая папка</option>
                <option value="full">⚠ Полный доступ</option>
              </select>
            </Show>
          </div>

          <button
            class="btn small"
            title="Автономное выполнение цели по раундам"
            onClick={() => setGoalOpen((value) => !value)}
          >
            🎯 {goal() ? `Цель ${goal()!.round}/${goal()!.max}` : "Цель"}
          </button>

          <Show when={reasoningOptions().length > 1}>
            <select
              class="btn small"
              value={activeSession()?.reasoning ?? reasoningOptions()[0].value}
              title="Глубина рассуждений модели"
              onChange={(event) => void updatePolicy({ reasoning: event.currentTarget.value })}
            >
              <For each={reasoningOptions()}>
                {(option) => <option value={option.value}>{option.label}</option>}
              </For>
            </select>
          </Show>

          <details class="menu">
            <summary class="btn small" title="Режим, обдумывание и доступ к файлам">
              ⚙ Параметры
            </summary>
            <div class="menu-items params-panel">
              <label class="field">
                <span>Режим работы</span>
                <select
                  value={activeSession()?.mode ?? "chat"}
                  onChange={(e) => updatePolicy({ mode: e.currentTarget.value })}
                >
                  <option value="chat">Общение</option>
                  <option value="plan">Планирование</option>
                  <option value="build">Создание</option>
                  <option value="review">Ревью</option>
                </select>
              </label>
              <p class="hint">
                Общение — обычный ответ; Планирование — только план; Создание — готовый
                результат; Ревью — критика и риски.
              </p>

              <Show when={reasoningOptions().length > 1}>
                <label class="field">
                  <span>Обдумывание</span>
                  <select
                    value={activeSession()?.reasoning ?? reasoningOptions()[0].value}
                    onChange={(e) => updatePolicy({ reasoning: e.currentTarget.value })}
                  >
                    <For each={reasoningOptions()}>
                      {(option) => (
                        <option
                          value={option.value}
                          selected={
                            option.value ===
                            (activeSession()?.reasoning ?? reasoningOptions()[0].value)
                          }
                        >
                          {option.label}
                        </option>
                      )}
                    </For>
                  </select>
                </label>
                <p class="hint">Чем выше уровень, тем точнее, но медленнее ответ.</p>
              </Show>

              <label class="field">
                <span>Доступ к файлам</span>
                <select
                  value={activeSession()?.trust ?? "workspace"}
                  onChange={(e) => changeTrust(e.currentTarget.value)}
                >
                  <option value="read_only">Только чтение</option>
                  <option value="workspace">Рабочая папка</option>
                  <option value="full">Полный доступ</option>
                </select>
              </label>
              <p class="hint">
                Только чтение — без изменений; Рабочая папка — правки внутри проекта; Полный
                доступ — любые пути (каждая запись подтверждается).
              </p>
            </div>
          </details>

          <details
            class="menu"
            ref={projectMenu}
            onToggle={(event) => {
              if (event.currentTarget.open) void refreshIndexStats();
            }}
          >
            <summary class="btn small">Проект ▾</summary>
            <div class="menu-items">
              <div class="menu-note muted small">
                {indexStats()
                  ? `Индекс: фрагментов ${indexStats()!.chunks}, файлов ${indexStats()!.files}`
                  : "Индекс не построен"}
              </div>
              <button
                onClick={() => {
                  closeProjectMenu();
                  void openWorkdir();
                }}
              >
                📁 Открыть папку
              </button>
              <button
                onClick={() => {
                  closeProjectMenu();
                  void indexProject();
                }}
              >
                📚 Индексировать
              </button>
              <button
                onClick={() => {
                  closeProjectMenu();
                  void openToolHistory();
                }}
              >
                🧰 История инструментов
              </button>
              <button
                onClick={() => {
                  closeProjectMenu();
                  void undoLastChange();
                }}
              >
                ↩ Отменить изменение
              </button>
              <button
                onClick={() => {
                  closeProjectMenu();
                  void toggleRag();
                }}
              >
                RAG: {ragEnabled() ? "включён" : "выключен"}
              </button>
              <button
                onClick={() => {
                  closeProjectMenu();
                  void embedProject();
                }}
              >
                🧠 Векторизовать проект
              </button>
              <button
                onClick={() => {
                  closeProjectMenu();
                  void clearPermissions();
                }}
              >
                🔓 Сбросить разрешения
              </button>
            </div>
          </details>
        </div>

        <Show when={error()}>
          <div class="banner error">
            {error()}
            <button class="icon-btn" onClick={() => setError(null)}>
              ✕
            </button>
          </div>
        </Show>
        <Show when={notice()}>
          <div class="banner info">
            {notice()}
            <button class="icon-btn" onClick={() => setNotice(null)}>
              ✕
            </button>
          </div>
        </Show>

        <Show when={props.models.length === 0}>
          <div class="banner info">
            Нет доступных моделей. Подключите облачного провайдера или добавьте локальную
            модель.
            <button
              class="btn small"
              onClick={() =>
                window.dispatchEvent(
                  new CustomEvent("legamind:navigate", { detail: "providers" }),
                )
              }
            >
              Провайдеры
            </button>
            <button
              class="btn small"
              onClick={() =>
                window.dispatchEvent(new CustomEvent("legamind:navigate", { detail: "models" }))
              }
            >
              Модели
            </button>
          </div>
        </Show>
        <Show when={commandBusy()}>
          <div class="banner info">Выполняю команду…</div>
        </Show>

        <Show when={goalOpen() || goal()}>
          <section class="card goal-panel">
            <header class="row space-between">
              <strong>🎯 Цель</strong>
              <button class="icon-btn" onClick={() => setGoalOpen(false)}>
                ✕
              </button>
            </header>
            <Show
              when={goal()}
              fallback={
                <div class="stack">
                  <label class="field">
                    <span>Что нужно сделать</span>
                    <textarea
                      rows={3}
                      value={goalObjective()}
                      onInput={(event) => setGoalObjective(event.currentTarget.value)}
                      placeholder="Например: довести проект до сборки и зелёных тестов"
                    />
                  </label>
                  <label class="field">
                    <span>Критерии готовности</span>
                    <textarea
                      rows={2}
                      value={goalCriteria()}
                      onInput={(event) => setGoalCriteria(event.currentTarget.value)}
                      placeholder="cargo test проходит, приложение запускается, отчёт готов"
                    />
                  </label>
                  <div class="row">
                    <label class="field">
                      <span>Максимум раундов</span>
                      <input
                        type="number"
                        min="1"
                        max="10"
                        value={goalMaxRounds()}
                        onInput={(event) =>
                          setGoalMaxRounds(Number(event.currentTarget.value) || 3)
                        }
                      />
                    </label>
                    <button class="btn primary" onClick={startGoal}>
                      Запустить цель
                    </button>
                  </div>
                </div>
              }
            >
              <div class="stack">
                <div class="row space-between">
                  <span class="goal-status">
                    {goal()!.status === "running" && "▶ Выполняется"}
                    {goal()!.status === "paused" && "⏸ Пауза"}
                    {goal()!.status === "done" && "✅ Готово"}
                    {goal()!.status === "error" && "⚠ Ошибка"}
                    {" · раунд "}
                    {goal()!.round}/{goal()!.max}
                  </span>
                  <span class="muted small">
                    {goal()!.status === "running"
                      ? "Следующий раунд запустится автоматически"
                      : ""}
                  </span>
                </div>
                <p class="muted small goal-objective">{goal()!.objective}</p>
                <Show when={goal()!.report}>
                  <pre class="goal-report">{goal()!.report}</pre>
                </Show>
                <div class="row">
                  <Show when={goal()!.status === "running"}>
                    <button class="btn ghost" onClick={pauseGoal}>
                      ⏸ Пауза
                    </button>
                  </Show>
                  <Show when={goal()!.status === "paused"}>
                    <button class="btn primary" onClick={resumeGoal}>
                      ▶ Продолжить
                    </button>
                  </Show>
                  <Show when={goal()!.status === "done" || goal()!.status === "error"}>
                    <button
                      class="btn"
                      onClick={() => {
                        setGoal(null);
                        setGoalOpen(true);
                      }}
                    >
                      Новая цель
                    </button>
                  </Show>
                  <button class="btn danger" onClick={stopGoal}>
                    Остановить
                  </button>
                </div>
              </div>
            </Show>
          </section>
        </Show>

        <div
          class="messages"
          ref={scroller}
          onScroll={(event) => {
            const element = event.currentTarget;
            const id = activeId();
            if (id && !restoringScroll) {
              localStorage.setItem(scrollKey(id), String(element.scrollTop));
            }
            if (!restoringScroll) {
              stickToBottom =
                element.scrollHeight - element.scrollTop - element.clientHeight < 60;
            }
          }}
        >
          <Show when={messages().length === 0 && !busy()}>
            <div class="empty">
              <h2>Legamind</h2>
              <p class="muted">
                Локальные модели OpenVINO и облачные провайдеры в одном окне. Начните с трёх
                шагов — или просто напишите сообщение.
              </p>
              <div class="onboarding">
                <div class="step">
                  <span class="step-num">1</span>
                  <div>
                    <strong>Выберите рабочую папку</strong>
                    <p class="muted small">
                      Нажмите <b>«📁 Выбрать папку»</b> в шапке чата. Модель будет читать и менять
                      файлы только в ней.
                    </p>
                  </div>
                </div>
                <div class="step">
                  <span class="step-num">2</span>
                  <div>
                    <strong>Проиндексируйте проект</strong>
                    <p class="muted small">
                      Поиск по файлам (RAG) помогает модели отвечать по вашему коду.
                    </p>
                    <button
                      class="btn small"
                      disabled={!activeSession()?.workdir}
                      onClick={() => void indexProject()}
                    >
                      📚 Индексировать
                    </button>
                  </div>
                </div>
                <div class="step">
                  <span class="step-num">3</span>
                  <div>
                    <strong>Напишите задачу</strong>
                    <p class="muted small">
                      Например: «Прочитай notes.md и предложи три улучшения». Действия с файлами
                      подтверждаются кнопкой.
                    </p>
                  </div>
                </div>
              </div>
              <p class="muted small">Подсказка: «запомни: …» сохраняет факт в память.</p>
            </div>
          </Show>
          <For each={messages()}>
            {(message) => (
              <ChatMessage
                message={message}
                modelLabel={modelLabel}
                sources={sourcesByMessage()[message.id]}
                tools={toolsByMessage()[message.id]}
                actions={
                  !busy() && editingId() === null ? (
                    <>
                      <Show when={message.role === "assistant"}>
                        <button class="icon-btn" title="Полезный ответ" onClick={() => rate(message, 1)}>
                          👍
                        </button>
                        <button
                          class="icon-btn"
                          title="Плохой ответ — можно превратить в правило"
                          onClick={() => rate(message, -1)}
                        >
                          👎
                        </button>
                      </Show>
                      <Show when={message.id === lastAssistantId()}>
                        <button
                          class="btn tiny"
                          title="Удалить ответ и сгенерировать заново"
                          onClick={regenerate}
                        >
                          Перегенерировать
                        </button>
                      </Show>
                      <Show when={message.id === lastUserId()}>
                        <button
                          class="btn tiny"
                          title="Изменить сообщение и отправить заново"
                          onClick={() => startEdit(message)}
                        >
                          Изменить
                        </button>
                      </Show>
                    </>
                  ) : undefined
                }
              />
            )}
          </For>
          <Show when={busy()}>
            <ChatMessage
              message={{
                id: "streaming",
                session_id: activeId() ?? "",
                role: "assistant",
                content: streamText() || statusText() || "…",
                model_id: modelId(),
                tokens: null,
                created_at: new Date().toISOString(),
              }}
              modelLabel={modelLabel}
              streaming
              tools={toolsLive()}
            />
          </Show>
        </div>

        <Show
          when={editingId() !== null}
          fallback={
            <Composer
              busy={busy()}
              disabled={commandBusy()}
              onSend={send}
              onStop={stop}
              attachments={attachments()}
              onAttach={attachFile}
              onRemoveAttachment={(index) =>
                setAttachments((prev) => prev.filter((_, position) => position !== index))
              }
            />
          }
        >
          <div class="composer edit-composer">
            <textarea
              rows={3}
              value={editText()}
              onInput={(e) => setEditText(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void saveEdit();
                }
                if (e.key === "Escape") cancelEdit();
              }}
            />
            <div class="composer-actions">
              <button class="btn primary" onClick={() => void saveEdit()} disabled={!editText().trim()}>
                Сохранить и отправить
              </button>
              <button class="btn ghost" onClick={cancelEdit}>
                Отмена
              </button>
            </div>
          </div>
        </Show>
      </section>

      <Show when={approval()}>
        <div class="modal-overlay">
          <div class="modal">
            <header class="modal-head">
              <strong>
                {approval()!.kind === "command"
                  ? "Выполнить команду"
                  : approval()!.kind === "delete"
                    ? `Удалить файл: ${approval()!.relative ?? approval()!.path ?? ""}`
                    : approval()!.kind === "move"
                      ? `Переместить: ${approval()!.relative ?? ""} → ${approval()!.target ?? ""}`
                      : `${approval()!.is_new ? "Создать файл" : "Изменить файл"}: ${
                          approval()!.relative ?? approval()!.path ?? ""
                        }`}
              </strong>
              <Show when={approval()!.kind !== "command"}>
                <span class="muted small">{approval()!.bytes} байт</span>
              </Show>
            </header>
            <Show
              when={approval()!.kind === "command"}
              fallback={
                <Show
                  when={approval()!.kind === "move"}
                  fallback={
                    <>
                      <div class="muted small mono">{approval()!.path}</div>
                      <pre class="diff-view">
                        <For each={(approval()!.diff ?? "").split("\n")}>
                          {(line) => (
                            <div
                              classList={{
                                "diff-line": true,
                                add: line.startsWith("+"),
                                del: line.startsWith("-"),
                              }}
                            >
                              {line || " "}
                            </div>
                          )}
                        </For>
                      </pre>
                    </>
                  }
                >
                  <div class="move-view">
                    {approval()!.relative} → {approval()!.target}
                  </div>
                </Show>
              }
            >
              <pre class="command-view">{approval()!.command}</pre>
              <div class="muted small mono">cwd: {approval()!.cwd}</div>
            </Show>
            <Show when={approval()!.warning}>
              <div class="banner error">{approval()!.warning}</div>
            </Show>
            <label class="inline">
              <input
                type="checkbox"
                checked={approvalRemember()}
                onChange={(event) => setApprovalRemember(event.currentTarget.checked)}
              />
              Больше не спрашивать про такие действия в этой сессии
            </label>
            <div class="modal-actions">
              <button
                class="btn primary"
                onClick={async () => {
                  const current = approval();
                  const remember = approvalRemember();
                  setApproval(null);
                  setApprovalRemember(false);
                  if (current) await api.toolApprove(current.approval_id, true, remember);
                }}
              >
                {approval()?.kind === "command"
                  ? "Выполнить"
                  : approval()?.kind === "delete"
                    ? "Удалить"
                    : approval()?.kind === "move"
                      ? "Переместить"
                      : "Разрешить запись"}
              </button>
              <button
                class="btn ghost"
                onClick={async () => {
                  const current = approval();
                  setApproval(null);
                  setApprovalRemember(false);
                  if (current) await api.toolApprove(current.approval_id, false);
                }}
              >
                Отклонить
              </button>
            </div>
          </div>
        </div>
      </Show>

      <ConfirmDialog
        open={undoOpen()}
        title="Отменить последнее изменение?"
        message="Файл вернётся к версии до последней правки (для созданного файла — будет удалён)."
        confirmLabel="Отменить изменение"
        onConfirm={() => void performUndo()}
        onCancel={() => setUndoOpen(false)}
      />

      <Show when={toolRuns()}>
        <div class="modal-overlay" onClick={() => setToolRuns(null)}>
          <div class="modal" onClick={(event) => event.stopPropagation()}>
            <header class="modal-head">
              <strong>История инструментов</strong>
              <button class="icon-btn" onClick={() => setToolRuns(null)}>
                ✕
              </button>
            </header>
            <div class="tool-history">
              <For each={toolRuns()!}>
                {(run) => (
                  <div class="tool-run">
                    <div class="row space-between">
                      <strong>
                        {run.ok ? "✓" : "✗"} {run.tool}
                      </strong>
                      <span class="muted small">{run.created_at.slice(11, 19)}</span>
                    </div>
                    <Show when={run.path}>
                      <div class="muted small mono">{run.path}</div>
                    </Show>
                    <div class="small">{run.summary ?? ""}</div>
                  </div>
                )}
              </For>
              <Show when={toolRuns()!.length === 0}>
                <p class="muted small">Пока пусто — модель ещё не вызывала инструменты.</p>
              </Show>
            </div>
            <Show when={auditRows().length > 0}>
              <div class="audit-history">
                <strong>Журнал действий</strong>
                <For each={auditRows()}>
                  {(row) => (
                    <div class="audit-row">
                      <span class="audit-action">{row.action}</span>
                      <span class="muted small mono">{row.detail}</span>
                    </div>
                  )}
                </For>
              </div>
            </Show>
            <div class="row">
              <button class="btn ghost" onClick={() => setRollbackOpen(true)}>
                ↩ Откатить все изменения
              </button>
            </div>
          </div>
        </div>
      </Show>

      <ConfirmDialog
        open={rollbackOpen()}
        title="Откатить все изменения сессии?"
        message="Файлы, изменённые инструментами в этой сессии, вернутся к состоянию до правок. Отменённые ранее изменения не трогаются."
        confirmLabel="Откатить"
        onConfirm={() => void performRollback()}
        onCancel={() => setRollbackOpen(false)}
      />
    </div>
  );
}
