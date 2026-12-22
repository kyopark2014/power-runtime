import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { api } from "./api";
import { uiError, uiLog } from "./debug";
import { formatBrandTitle } from "./formatBrandTitle";
import { useChatStream } from "./hooks/useChatStream";
import { randomUUID } from "./randomUUID";
import type { AppConfig, Message, Task } from "./types";
import { hasAuthenticatedConfig } from "./types";
import { Sidebar } from "./components/Sidebar";
import { ChatThread } from "./components/ChatThread";
import { ChatInput } from "./components/ChatInput";
import { UserIdModal } from "./components/UserIdModal";
import {
  SIDEBAR_W_DEFAULT,
  clampSidebarWidth,
  getSidebarCollapsed,
  getSidebarWidth,
  setSidebarCollapsed as persistSidebarCollapsed,
  setSidebarWidth as persistSidebarWidth,
} from "./sidebarSettings";

type DrawerKind = "skill" | "mcp" | "model" | "appearance" | null;

function sortTasks(tasks: Task[]): Task[] {
  return [...tasks].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime();
  });
}

/** Most recently updated task, ignoring pin order (for entry / delete fallback). */
function mostRecentlyUpdatedTask(tasks: Task[]): Task | null {
  if (tasks.length === 0) return null;
  return [...tasks].sort(
    (a, b) =>
      new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime(),
  )[0];
}

function titleFromPrompt(prompt: string): string {
  return prompt.trim().slice(0, 50) || "New task";
}

function buildNewTaskDefaults(config: AppConfig) {
  return {
    model_name: config.default_model,
    skills: config.default_skills ?? [],
    mcp_servers: config.default_mcp_servers ?? [],
    guardrail_enabled: config.default_guardrail_enabled ?? false,
    memory_enabled: config.default_memory_enabled ?? true,
  };
}

function buildDraftTask(config: AppConfig): Task {
  return {
    id: "",
    user_id: "",
    title: "New task",
    runtime_session_id: "",
    model_name: config.default_model ?? "",
    skills: config.default_skills ?? [],
    mcp_servers: config.default_mcp_servers ?? [],
    guardrail_enabled: config.default_guardrail_enabled ?? false,
    memory_enabled: config.default_memory_enabled ?? true,
    pinned: false,
    created_at: "",
    updated_at: "",
  };
}

function applyPatchToConfigDefaults(
  config: AppConfig,
  patch: Partial<Task>,
): AppConfig {
  return {
    ...config,
    ...(patch.model_name !== undefined
      ? { default_model: patch.model_name }
      : {}),
    ...(patch.skills !== undefined ? { default_skills: patch.skills } : {}),
    ...(patch.mcp_servers !== undefined
      ? { default_mcp_servers: patch.mcp_servers }
      : {}),
    ...(patch.guardrail_enabled !== undefined
      ? { default_guardrail_enabled: patch.guardrail_enabled }
      : {}),
    ...(patch.memory_enabled !== undefined
      ? { default_memory_enabled: patch.memory_enabled }
      : {}),
  };
}

/** Keep optimistic `pending-*` ids when server rows match, to avoid remount flicker. */
function stabilizeMessageKeys(prev: Message[], next: Message[]): Message[] {
  if (prev.length === 0) return next;
  const used = new Set<string>();
  return next.map((msg) => {
    const match = prev.find(
      (p) =>
        !used.has(p.id) &&
        p.id.startsWith("pending") &&
        p.role === msg.role &&
        p.content === msg.content,
    );
    if (!match) return msg;
    used.add(match.id);
    return { ...msg, id: match.id };
  });
}

export default function App() {
  const [userId, setUserId] = useState<string | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [tasksReady, setTasksReady] = useState(false);
  const [drawer, setDrawer] = useState<DrawerKind>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => getSidebarCollapsed());
  const [isMobileViewport, setIsMobileViewport] = useState(
    () => window.innerWidth <= 768,
  );
  const [sidebarWidth, setSidebarWidth] = useState(() => getSidebarWidth());
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;
  const { getStreamForTask, sendMessage } = useChatStream();
  const creatingTaskRef = useRef<Promise<Task> | null>(null);
  const skipNextMessageLoadRef = useRef(false);
  const loadingTaskIdRef = useRef<string | null>(null);
  const tasksBootstrappedForUserRef = useRef<string | null>(null);
  const activeTaskIdRef = useRef<string | null>(null);

  const selectedTask = tasks.find((t) => t.id === activeTaskId) ?? null;
  const isComposingNewTask =
    tasksReady && activeTaskId === null && hasAuthenticatedConfig(config);
  const draftTask = useMemo(
    () => (isComposingNewTask && config ? buildDraftTask(config) : null),
    [
      isComposingNewTask,
      config,
      config?.default_model,
      config?.default_skills,
      config?.default_mcp_servers,
      config?.default_guardrail_enabled,
      config?.default_memory_enabled,
    ],
  );
  const activeTask = selectedTask ?? draftTask;
  const activeStream = getStreamForTask(activeTaskId);

  useEffect(() => {
    activeTaskIdRef.current = activeTaskId;
  }, [activeTaskId]);

  const loadMessages = useCallback(async (taskId: string) => {
    uiLog("messages:load start", { taskId });
    const { messages: rows } = await api.getMessages(taskId);
    uiLog("messages:load complete", { taskId, count: rows.length, roles: rows.map((m) => m.role) });
    setMessages((prev) => stabilizeMessageKeys(prev, rows));
  }, []);

  const refreshTasks = useCallback(async () => {
    const { tasks: rows } = await api.listTasks();
    setTasks(sortTasks(rows));
    return sortTasks(rows);
  }, []);

  const refreshConfig = useCallback(async () => {
    const latest = await api.getConfig();
    setConfig(latest);
    return latest;
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const cfg = await api.getConfig();
        setConfig(cfg);
        const session = await api.getSession();
        const id = session?.user_id?.trim();
        if (id) {
          setUserId(id);
        }
      } catch (err) {
        uiError("boot failed", err);
        setBootError(err instanceof Error ? err.message : String(err));
      } finally {
        setAuthReady(true);
      }
    })();
  }, []);

  useEffect(() => {
    if (!config?.projectName || !userId) return;
    document.title = formatBrandTitle(config.projectName, userId);
  }, [config?.projectName, userId]);

  useEffect(() => {
    if (!userId || !hasAuthenticatedConfig(config)) return;
    if (tasksBootstrappedForUserRef.current === userId) return;

    let cancelled = false;

    (async () => {
      const rows = await refreshTasks();
      if (cancelled) return;

      if (rows.length === 0) {
        setActiveTaskId(null);
        setMessages([]);
        setMessagesLoading(false);
      } else {
        const latest = mostRecentlyUpdatedTask(rows)!;
        setMessages([]);
        setMessagesLoading(true);
        loadingTaskIdRef.current = latest.id;
        setActiveTaskId(latest.id);
      }
      if (!cancelled) {
        tasksBootstrappedForUserRef.current = userId;
        setTasksReady(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [userId, config, refreshTasks, loadMessages]);

  useEffect(() => {
    if (!activeTaskId) {
      setMessagesLoading(false);
      return;
    }
    if (skipNextMessageLoadRef.current) {
      skipNextMessageLoadRef.current = false;
      setMessagesLoading(false);
      return;
    }

    const taskId = activeTaskId;
    loadingTaskIdRef.current = taskId;
    setMessagesLoading(true);
    setMessages([]);

    let cancelled = false;
    (async () => {
      try {
        await loadMessages(taskId);
      } catch (err) {
        if (!cancelled) uiError("task:select failed", err);
      } finally {
        if (!cancelled && loadingTaskIdRef.current === taskId) {
          setMessagesLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeTaskId, loadMessages]);

  useEffect(() => {
    if (!sidebarOpen) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setSidebarOpen(false);
    }
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = "";
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [sidebarOpen]);

  useEffect(() => {
    function onResize() {
      const mobile = window.innerWidth <= 768;
      setIsMobileViewport(mobile);
      if (!mobile) setSidebarOpen(false);
    }
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const onSidebarResizeStart = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = sidebarWidthRef.current;
    setSidebarResizing(true);
    document.body.classList.add("is-resizing-sidebar");

    const onMove = (ev: PointerEvent) => {
      const next = clampSidebarWidth(startW + (ev.clientX - startX));
      sidebarWidthRef.current = next;
      setSidebarWidth(next);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.classList.remove("is-resizing-sidebar");
      setSidebarResizing(false);
      persistSidebarWidth(sidebarWidthRef.current);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }, []);

  const onSidebarResizeReset = useCallback(() => {
    setSidebarWidth(SIDEBAR_W_DEFAULT);
    persistSidebarWidth(SIDEBAR_W_DEFAULT);
  }, []);

  const hideDesktopSidebar = useCallback(() => {
    setSidebarCollapsed(true);
    persistSidebarCollapsed(true);
  }, []);

  const showDesktopSidebar = useCallback(() => {
    setSidebarCollapsed(false);
    persistSidebarCollapsed(false);
  }, []);

  const handleMenuClick = useCallback(() => {
    if (window.innerWidth > 768) {
      showDesktopSidebar();
      return;
    }
    setSidebarOpen(true);
  }, [showDesktopSidebar]);

  async function handleLogin(id: string) {
    setBootError(null);
    try {
      await api.setSession(id);
      await refreshConfig();
      setUserId(id.trim());
    } catch (err) {
      setBootError(err instanceof Error ? err.message : String(err));
    }
  }

  async function handleLogout() {
    setBootError(null);
    const projectName = config?.projectName;
    try {
      await api.clearSession();
    } catch (err) {
      uiError("logout failed", err);
    }
    tasksBootstrappedForUserRef.current = null;
    creatingTaskRef.current = null;
    setUserId(null);
    setTasks([]);
    setActiveTaskId(null);
    setMessages([]);
    setDrawer(null);
    try {
      await refreshConfig();
    } catch (err) {
      uiError("config refresh after logout failed", err);
      setConfig((prev) => (prev ? { projectName: prev.projectName } : null));
    }
    if (projectName) {
      document.title = formatBrandTitle(projectName);
    }
  }

  function handleNewTask() {
    if (!hasAuthenticatedConfig(config)) return;
    loadingTaskIdRef.current = null;
    setMessagesLoading(false);
    setActiveTaskId(null);
    setMessages([]);
    setDrawer(null);
  }

  function handleSelectTask(id: string) {
    if (!tasks.some((task) => task.id === id)) {
      void api
        .getTask(id)
        .then((task) => {
          setTasks((prev) =>
            sortTasks([task, ...prev.filter((row) => row.id !== id)]),
          );
        })
        .catch((err) => {
          uiError("task:select failed", err);
        });
    }
    setSidebarOpen(false);
    if (id !== activeTaskId) {
      loadingTaskIdRef.current = id;
      setMessages([]);
      setMessagesLoading(true);
    }
    setActiveTaskId(id);
  }

  async function handlePatchTask(taskId: string, patch: Partial<Task>) {
    if (!taskId) {
      setConfig((prev) =>
        prev ? applyPatchToConfigDefaults(prev, patch) : prev,
      );
      const proxy = mostRecentlyUpdatedTask(tasks);
      if (proxy) {
        await handlePatchTask(proxy.id, patch);
      }
      return;
    }
    const updated = await api.patchTask(taskId, patch);
    setTasks((prev) => sortTasks(prev.map((t) => (t.id === updated.id ? updated : t))));
  }

  async function handleDeleteTask(taskId: string) {
    await api.deleteTask(taskId);
    const rows = await refreshTasks();
    if (activeTaskId !== taskId) return;
    if (rows.length > 0) {
      const latest = mostRecentlyUpdatedTask(rows)!;
      loadingTaskIdRef.current = latest.id;
      setMessages([]);
      setMessagesLoading(true);
      setActiveTaskId(latest.id);
      return;
    }
    loadingTaskIdRef.current = null;
    setMessagesLoading(false);
    setActiveTaskId(null);
    setMessages([]);
  }

  async function ensureTaskForSend(): Promise<string | null> {
    if (activeTaskId) return activeTaskId;
    if (!hasAuthenticatedConfig(config)) return null;

    try {
      if (!creatingTaskRef.current) {
        creatingTaskRef.current = api
          .createTask(buildNewTaskDefaults(config))
          .finally(() => {
            creatingTaskRef.current = null;
          });
      }
      const task = await creatingTaskRef.current;
      setTasks((prev) => {
        if (prev.some((t) => t.id === task.id)) return prev;
        return sortTasks([task, ...prev]);
      });
      skipNextMessageLoadRef.current = true;
      // dispatchSend checks this ref right after we return, before the effect syncs it.
      activeTaskIdRef.current = task.id;
      setActiveTaskId(task.id);
      return task.id;
    } catch (err) {
      uiError("task:create failed", err);
      return null;
    }
  }

  async function handleRagUploadComplete(message: string) {
    if (!activeTaskId) return;
    const notice: Message = {
      id: `rag-upload-${randomUUID()}`,
      task_id: activeTaskId,
      role: "assistant",
      content: message,
      images: [],
      tool_events: [],
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, notice]);
  }

  async function handleSend(prompt: string, files: string[] = []) {
    const taskId = await ensureTaskForSend();
    if (!taskId) {
      uiError("chat:send skipped — no active task");
      return;
    }
    const displayPrompt =
      prompt.trim() ||
      (files.length > 0
        ? files.every((f) => f.startsWith("/mnt/workspace/"))
          ? "첨부한 파일을 분석해주세요."
          : "첨부한 이미지를 분석해주세요."
        : "");
    uiLog("chat:handleSend", { taskId, prompt: displayPrompt, files });
    const optimistic: Message = {
      id: `pending-${randomUUID()}`,
      task_id: taskId,
      role: "user",
      content: displayPrompt,
      images: files,
      tool_events: [],
      created_at: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimistic]);
    setTasks((prev) =>
      sortTasks(
        prev.map((task) =>
          task.id === taskId && (task.title === "New task" || !task.title)
            ? {
                ...task,
                title: titleFromPrompt(displayPrompt),
                updated_at: new Date().toISOString(),
              }
            : task,
        ),
      ),
    );

    await sendMessage(
      taskId,
      displayPrompt,
      async (final) => {
        // Only update the open thread if the user is still viewing this task.
        if (activeTaskIdRef.current === taskId) {
          if (final && (final.content || final.tool_events.length > 0)) {
            setMessages((prev) => [
              ...prev,
              {
                id: `pending-assistant-${randomUUID()}`,
                task_id: taskId,
                role: "assistant",
                content: final.content,
                images: final.images,
                tool_events: final.tool_events,
                created_at: new Date().toISOString(),
              },
            ]);
          }
          await loadMessages(taskId);
        }
        await refreshTasks();
      },
      files,
    );
  }

  function handleNewTaskAndCloseSidebar() {
    handleNewTask();
    setSidebarOpen(false);
  }

  // Wait for session check before showing login — otherwise a saved cookie
  // briefly flashes the User ID modal, then the main app.
  if (!authReady) {
    return <div className="boot-loading">불러오는 중…</div>;
  }

  if (!userId) {
    return (
      <UserIdModal
        onSubmit={handleLogin}
        error={bootError}
        projectName={config?.projectName}
      />
    );
  }

  return (
    <div
      className={`app-shell${sidebarOpen ? " sidebar-open" : ""}${sidebarCollapsed ? " sidebar-collapsed" : ""}${sidebarResizing ? " is-resizing-sidebar" : ""}`}
      style={{ ["--sidebar-width" as string]: `${sidebarWidth}px` }}
    >
      {sidebarOpen && (
        <button
          type="button"
          className="sidebar-backdrop"
          aria-label="메뉴 닫기"
          onClick={() => setSidebarOpen(false)}
        />
      )}
      <Sidebar
        userId={userId}
        tasks={tasks}
        activeTask={activeTask}
        config={config}
        drawer={drawer}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        onNewTask={handleNewTaskAndCloseSidebar}
        onSelectTask={handleSelectTask}
        onOpenDrawer={setDrawer}
        onCloseDrawer={() => setDrawer(null)}
        onPatchTask={handlePatchTask}
        onDeleteTask={handleDeleteTask}
        onLogout={handleLogout}
        sidebarResizing={sidebarResizing}
        onSidebarResizeStart={onSidebarResizeStart}
        onSidebarResizeReset={onSidebarResizeReset}
        onCollapse={hideDesktopSidebar}
      />
      <div className="main-panel">
        <ChatThread
          messages={messages}
          loading={messagesLoading}
          streaming={activeStream.streaming}
          streamText={activeStream.streamText}
          streamEvents={activeStream.streamEvents}
          taskTitle={activeTask?.title ?? "New task"}
          onMenuClick={handleMenuClick}
            sidebarHidden={!isMobileViewport && sidebarCollapsed}
          footer={
            <ChatInput
              disabled={!activeTask || messagesLoading || activeStream.streaming}
              onSend={handleSend}
              onRagUploadComplete={handleRagUploadComplete}
            />
          }
        />
      </div>
    </div>
  );
}
