import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import {
  api,
  type FeishuAssistantConfig,
  type FeishuAssistantStatus,
  type FeishuCustomMcpServer,
  type FeishuCustomSkill,
  type FeishuDetectedMcp,
} from "../api/client";
import { reportActivity } from "../activity";
import { useStatusNotify, useToast } from "../components/toast";
import { toErrorMessage } from "../errors";
import "../styles/feishu-assistant.css";
import { Button, Field, PageHeader, StatusBanner } from "../ui";

const EMPTY_CONFIG: FeishuAssistantConfig = {
  app_id: "",
  app_secret: "",
  allowed_open_ids: "",
  default_search_dir: "",
  cmd_timeout: 600,
  local_ai_cli_cmd: 'agy -p "{prompt}"',
  local_ai_model: "gemini-4-hydrogen-medium",
  browser_cdp_url: "",
  browser_headless: false,
  browser_channel: "",
  llm_base_url: "https://api.deepseek.com/v1",
  llm_api_key: "",
  llm_model: "deepseek-chat",
  custom_skills: [],
  custom_mcp_servers: [],
  auto_start: false,
};

const EMPTY_SKILL: FeishuCustomSkill = {
  name: "",
  trigger: "",
  description: "",
  prompt: "",
  source_path: "",
};

function parseSkillMarkdown(raw: string, filename: string): FeishuCustomSkill {
  const trimmed = raw.trim();
  let name = filename.replace(/\.(md|txt)$/i, "").trim() || "custom-skill";
  let description = "";
  let body = trimmed;

  const fmMatch = trimmed.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (fmMatch) {
    const frontmatter = fmMatch[1];
    body = fmMatch[2].trim();
    const nameMatch = frontmatter.match(/^name:\s*(.+)$/m);
    const descMatch = frontmatter.match(/^description:\s*(.+)$/m);
    if (nameMatch) {
      name = nameMatch[1].trim().replace(/^["']|["']$/g, "");
    }
    if (descMatch) {
      description = descMatch[1].trim().replace(/^["']|["']$/g, "");
    }
  }

  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  const trigger = `/${slug || "skill"}`;
  return { name, trigger, description, prompt: body, source_path: "" };
}

function formatUptime(startedAt?: number | null): string | null {
  if (startedAt == null || !Number.isFinite(startedAt)) return null;
  const startMs = startedAt < 1e12 ? startedAt * 1000 : startedAt;
  const sec = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
  if (sec < 60) return `已运行 ${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `已运行 ${min}m ${sec % 60}s`;
  const hour = Math.floor(min / 60);
  return `已运行 ${hour}h ${min % 60}m`;
}

export default function FeishuAssistantPage({
  pageActive = true,
}: {
  pageActive?: boolean;
}) {
  const setStatus = useStatusNotify();
  const toast = useToast();
  const [statusData, setStatusData] = useState<FeishuAssistantStatus | null>(null);
  const [form, setForm] = useState<FeishuAssistantConfig>(EMPTY_CONFIG);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [showSecret, setShowSecret] = useState(false);
  const [rightTab, setRightTab] = useState<"logs" | "skills" | "mcp" | "guide">("logs");
  const [cliSetupOpen, setCliSetupOpen] = useState(false);
  const [logFilter, setLogFilter] = useState("");
  const [skillFilter, setSkillFilter] = useState("");
  const [detectedMcps, setDetectedMcps] = useState<FeishuDetectedMcp[]>([]);
  const [mcpLoading, setMcpLoading] = useState(false);
  const [mcpFilter, setMcpFilter] = useState("");
  const [mcpEditorOpen, setMcpEditorOpen] = useState(false);
  const [mcpDraftName, setMcpDraftName] = useState("");
  const [mcpDraftCmd, setMcpDraftCmd] = useState("");
  const [mcpDraftArgs, setMcpDraftArgs] = useState("");
  const [mcpDraftEnv, setMcpDraftEnv] = useState("");
  const [cliStatus, setCliStatus] = useState<{
    cli_available: boolean;
    cli_path: string;
    cli_kind: string;
  } | null>(null);
  const [cliChecking, setCliChecking] = useState(false);
  const [cliInstalling, setCliInstalling] = useState(false);
  const [models, setModels] = useState<Array<{ id: string; name: string }>>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [skillEditingIdx, setSkillEditingIdx] = useState<number | null>(null);
  const [skillDraft, setSkillDraft] = useState<FeishuCustomSkill>(EMPTY_SKILL);
  const skillFileInputRef = useRef<HTMLInputElement | null>(null);
  const logBoxRef = useRef<HTMLPreElement | null>(null);
  const syncedOnceRef = useRef(false);

  const fetchStatus = useCallback(
    async (notifyError = false) => {
      try {
        const res = await api.feishuAssistantStatus();
        setStatusData(res);
        if (!syncedOnceRef.current) {
          setForm(res.config);
          setDirty(false);
          syncedOnceRef.current = true;
        }
      } catch (e) {
        if (notifyError) {
          const msg = toErrorMessage(e, "获取飞书助手状态失败");
          setStatus(msg);
          toast.push(msg, "err");
        }
      }
    },
    [setStatus, toast],
  );

  const extractCliExecutable = (cmd: string) => {
    const trimmed = cmd.trim();
    if (!trimmed) return "";
    const match = trimmed.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
    return (match?.[1] || match?.[2] || match?.[3] || "").trim();
  };

  const refreshCliStatus = useCallback(
    async (cmdTemplate?: string) => {
      setCliChecking(true);
      setModelsLoading(true);
      try {
        const exe = extractCliExecutable(cmdTemplate ?? form.local_ai_cli_cmd);
        const res = await api.adbBugCliStatus(exe);
        setCliStatus({
          cli_available: res.cli_available,
          cli_path: res.cli_path,
          cli_kind: res.cli_kind,
        });
        if (res.cli_available) {
          try {
            const mRes = await api.adbBugModels(exe);
            if (mRes.models?.length) {
              setModels(mRes.models);
            }
          } catch {
            // ignore model fetch error
          }
        }
      } catch {
        setCliStatus(null);
      } finally {
        setCliChecking(false);
        setModelsLoading(false);
      }
    },
    [form.local_ai_cli_cmd],
  );

  async function installAgyCli() {
    if (cliInstalling) return;
    setCliInstalling(true);
    try {
      const res = await api.adbBugCliInstall();
      if (res.cli_available) {
        toast.push(`agy CLI 安装成功：${res.cli_path}`, "ok");
        await refreshCliStatus(form.local_ai_cli_cmd);
      } else {
        toast.push("安装脚本已执行，请点击「检测」确认", "ok");
      }
    } catch (e) {
      toast.push(`安装失败：${toErrorMessage(e)}`, "err");
    } finally {
      setCliInstalling(false);
    }
  }

  async function openCliLoginTerminal() {
    try {
      const exe = extractCliExecutable(form.local_ai_cli_cmd);
      await api.adbBugCliLogin(exe);
      toast.push("已打开终端窗口，请在终端中完成登录认证", "ok");
    } catch (e) {
      toast.push(toErrorMessage(e), "err");
    }
  }

  function copyInstallCmd() {
    const cmd = "irm https://antigravity.google/cli/install.ps1 | iex";
    void navigator.clipboard
      ?.writeText(cmd)
      .then(() => toast.push("已复制 PowerShell 安装命令", "ok"))
      .catch(() => toast.push("复制失败，请手动复制", "err"));
  }

  const refreshMcpList = useCallback(async () => {
    setMcpLoading(true);
    try {
      const res = await api.feishuAssistantMcpList();
      setDetectedMcps(res.detected || []);
    } catch {
      setDetectedMcps([]);
    } finally {
      setMcpLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchStatus(true);
  }, [fetchStatus]);

  useEffect(() => {
    const running = Boolean(statusData?.running);
    reportActivity("feishu:service", running, running ? "飞书 AI 服务运行中" : "");
  }, [statusData?.running]);

  useEffect(() => {
    return () => {
      reportActivity("feishu:service", false);
    };
  }, []);

  useEffect(() => {
    if (!pageActive) return;
    void fetchStatus(!syncedOnceRef.current);
    void refreshCliStatus();
    void refreshMcpList();
    const timer = window.setInterval(() => {
      void fetchStatus(false);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [pageActive, fetchStatus, refreshCliStatus, refreshMcpList]);

  useEffect(() => {
    const el = logBoxRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [statusData?.logs]);

  function updateField<K extends keyof FeishuAssistantConfig>(
    key: K,
    val: FeishuAssistantConfig[K],
  ) {
    setForm((prev) => ({ ...prev, [key]: val }));
    setDirty(true);
  }

  async function onSaveConfig() {
    setBusy(true);
    try {
      const res = await api.feishuAssistantSaveConfig(form);
      setStatusData(res);
      setForm(res.config);
      setDirty(false);
      setStatus("飞书 AI 助手配置已保存");
      toast.push("飞书 AI 助手配置已保存", "ok");
    } catch (e) {
      const msg = toErrorMessage(e, "保存 AI 助手配置失败");
      setStatus(msg);
      toast.push(msg, "err");
    } finally {
      setBusy(false);
    }
  }

  async function onStart() {
    setBusy(true);
    try {
      if (dirty) {
        await api.feishuAssistantSaveConfig(form);
        setDirty(false);
      }
      const res = await api.feishuAssistantStart();
      setStatusData(res);
      setStatus("飞书 AI 助手已启动");
      toast.push("飞书 AI 助手长连接已启动", "ok");
    } catch (e) {
      const msg = toErrorMessage(e, "启动飞书 AI 助手失败");
      setStatus(msg);
      toast.push(msg, "err");
    } finally {
      setBusy(false);
    }
  }

  async function onStop() {
    setBusy(true);
    try {
      const res = await api.feishuAssistantStop();
      setStatusData(res);
      setStatus("飞书 AI 助手已停止");
      toast.push("飞书 AI 助手已停止", "ok");
    } catch (e) {
      const msg = toErrorMessage(e, "停止飞书 AI 助手失败");
      setStatus(msg);
      toast.push(msg, "err");
    } finally {
      setBusy(false);
    }
  }

  async function onClearLogs() {
    try {
      const res = await api.feishuAssistantClearLogs();
      setStatusData(res);
    } catch (e) {
      setStatus(toErrorMessage(e, "清空日志失败"));
    }
  }

  function startAddSkill() {
    setSkillDraft({ ...EMPTY_SKILL });
    setSkillEditingIdx(-1);
  }

  function startEditSkill(idx: number) {
    const target = (form.custom_skills || [])[idx];
    if (!target) return;
    setSkillDraft({ ...target });
    setSkillEditingIdx(idx);
  }

  function cancelSkillEditor() {
    setSkillEditingIdx(null);
    setSkillDraft({ ...EMPTY_SKILL });
  }

  function commitSkillDraft() {
    let trigger = skillDraft.trigger.trim();
    const prompt = skillDraft.prompt.trim();
    const sourcePath = (skillDraft.source_path || "").trim();
    if (!trigger || (!prompt && !sourcePath)) {
      toast.push("请填写 AI 触发命令（如 /daily）与 Skill 提示词或本地文件路径", "err");
      return;
    }
    if (!trigger.startsWith("/")) trigger = "/" + trigger;
    const item: FeishuCustomSkill = {
      name: skillDraft.name.trim() || trigger.slice(1),
      trigger,
      description: skillDraft.description.trim(),
      prompt,
      source_path: sourcePath,
    };
    const next = [...(form.custom_skills || [])];
    if (skillEditingIdx === -1 || skillEditingIdx == null) {
      next.push(item);
    } else {
      next[skillEditingIdx] = item;
    }
    updateField("custom_skills", next);
    cancelSkillEditor();
    toast.push("已加入列表，请点击上方「保存配置」生效", "ok");
  }

  function deleteSkill(idx: number) {
    const next = (form.custom_skills || []).filter((_, i) => i !== idx);
    updateField("custom_skills", next);
    if (skillEditingIdx === idx) cancelSkillEditor();
  }

  async function onImportSkillFile(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    if (!files.length) return;
    try {
      if (files.length === 1) {
        const text = await files[0].text();
        const parsed = parseSkillMarkdown(text, files[0].name);
        const electronPath = (files[0] as File & { path?: string }).path || "";
        if (electronPath) parsed.source_path = electronPath;
        setSkillDraft(parsed);
        setSkillEditingIdx(-1);
        setRightTab("skills");
        return;
      }
      const existing = [...(form.custom_skills || [])];
      let added = 0;
      for (const f of files) {
        const text = await f.text();
        const parsed = parseSkillMarkdown(text, f.name);
        const electronPath = (f as File & { path?: string }).path || "";
        if (electronPath) parsed.source_path = electronPath;
        if (!parsed.prompt.trim()) continue;
        const idx = existing.findIndex(
          (s) => s.trigger.toLowerCase() === parsed.trigger.toLowerCase(),
        );
        if (idx >= 0) {
          existing[idx] = parsed;
        } else {
          existing.push(parsed);
        }
        added += 1;
      }
      if (added > 0) {
        updateField("custom_skills", existing);
        setRightTab("skills");
        toast.push(`已批量导入 ${added} 个 AI Skill，请点击「保存配置」生效`, "ok");
      }
    } catch (err) {
      toast.push(toErrorMessage(err, "读取 Skill 文件失败"), "err");
    }
  }

  function addCustomMcp() {
    const name = mcpDraftName.trim();
    const command = mcpDraftCmd.trim();
    if (!name || !command) {
      toast.push("请填写 MCP 名称与启动命令（command）", "err");
      return;
    }
    const args = mcpDraftArgs.trim()
      ? mcpDraftArgs.trim().split(/\s+/).filter(Boolean)
      : [];
    const env: Array<{ name: string; value: string }> = [];
    const rawEnv = mcpDraftEnv.trim();
    if (rawEnv) {
      try {
        const parsed = JSON.parse(rawEnv) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (k.trim()) env.push({ name: k.trim(), value: String(v ?? "") });
          }
        }
      } catch {
        toast.push('环境变量请填写合法 JSON，例如 {"API_KEY":"xxx"}', "err");
        return;
      }
    }
    const next: FeishuCustomMcpServer[] = [
      ...(form.custom_mcp_servers || []).filter(
        (m) => m.name.toLowerCase() !== name.toLowerCase(),
      ),
      { name, command, args, env, enabled: true },
    ];
    updateField("custom_mcp_servers", next);
    setMcpDraftName("");
    setMcpDraftCmd("");
    setMcpDraftArgs("");
    setMcpDraftEnv("");
    setMcpEditorOpen(false);
    toast.push("已加入自定义 MCP，请点击顶部「保存配置」生效", "ok");
  }

  function toggleCustomMcp(idx: number) {
    const next = (form.custom_mcp_servers || []).map((m, i) =>
      i === idx ? { ...m, enabled: !m.enabled } : m,
    );
    updateField("custom_mcp_servers", next);
  }

  function deleteCustomMcp(idx: number) {
    const next = (form.custom_mcp_servers || []).filter((_, i) => i !== idx);
    updateField("custom_mcp_servers", next);
  }

  async function openMcpAuth(cmdLine: string) {
    try {
      const res = await api.feishuAssistantMcpAuth(cmdLine);
      toast.push(res.message, "ok");
    } catch (e) {
      toast.push(toErrorMessage(e, "打开 MCP 授权终端失败"), "err");
    }
  }

  async function onCopyLogs() {
    if (!filteredLogs.length) return;
    try {
      await navigator.clipboard.writeText(filteredLogs.join("\n"));
      toast.push(`已复制 ${filteredLogs.length} 条日志`, "ok");
    } catch {
      toast.push("复制日志失败，请手动选中复制", "err");
    }
  }

  const running = !!statusData?.running;
  const hasCreds = !!(form.app_id.trim() && form.app_secret.trim());
  const allLogs = statusData?.logs ?? [];
  const logCount = allLogs.length;
  const trimmedFilter = logFilter.trim().toLowerCase();
  const filteredLogs = useMemo(
    () =>
      trimmedFilter
        ? allLogs.filter((line) => line.toLowerCase().includes(trimmedFilter))
        : allLogs,
    [allLogs, trimmedFilter],
  );
  const allSkills = form.custom_skills || [];
  const allCustomMcps = form.custom_mcp_servers || [];
  const trimmedMcpFilter = mcpFilter.trim().toLowerCase();
  const filteredDetectedMcps = useMemo(
    () =>
      trimmedMcpFilter
        ? detectedMcps.filter(
            (m) =>
              m.name.toLowerCase().includes(trimmedMcpFilter) ||
              m.target.toLowerCase().includes(trimmedMcpFilter),
          )
        : detectedMcps,
    [detectedMcps, trimmedMcpFilter],
  );
  const filteredCustomMcps = useMemo(
    () =>
      trimmedMcpFilter
        ? allCustomMcps
            .map((m, idx) => ({ m, idx }))
            .filter(
              ({ m }) =>
                m.name.toLowerCase().includes(trimmedMcpFilter) ||
                m.command.toLowerCase().includes(trimmedMcpFilter) ||
                (m.args || []).join(" ").toLowerCase().includes(trimmedMcpFilter),
            )
        : allCustomMcps.map((m, idx) => ({ m, idx })),
    [allCustomMcps, trimmedMcpFilter],
  );
  const trimmedSkillFilter = skillFilter.trim().toLowerCase();
  const filteredSkills = useMemo(
    () =>
      trimmedSkillFilter
        ? allSkills
            .map((sk, idx) => ({ sk, idx }))
            .filter(
              ({ sk }) =>
                sk.name.toLowerCase().includes(trimmedSkillFilter) ||
                sk.trigger.toLowerCase().includes(trimmedSkillFilter) ||
                sk.description.toLowerCase().includes(trimmedSkillFilter),
            )
        : allSkills.map((sk, idx) => ({ sk, idx })),
    [allSkills, trimmedSkillFilter],
  );
  const uptimeText = running ? formatUptime(statusData?.started_at) : null;

  return (
    <div className="panel">
      <div className="feishu-page">
        <PageHeader
          title="飞书 AI 助手"
          description="通过飞书长连接接入本机 AI Agent，在飞书中直接开展多轮对话、执行智能任务、分析图片文件与调用 AI Skill"
        />

        <div className="feishu-toolbar">
          <div className="feishu-status-group">
            <span className={`feishu-pill ${running ? "is-running" : ""}`}>
              <span className="feishu-pill-dot" />
              {running ? "AI 助手运行中" : "AI 助手未启动"}
            </span>
            <span className={`feishu-pill ${hasCreds ? "is-running" : ""}`}>
              {hasCreds ? "飞书凭证已配" : "待配飞书凭证"}
            </span>
            <span className={`feishu-pill ${cliStatus?.cli_available ? "is-running" : ""}`}>
              {cliStatus?.cli_available
                ? `AI CLI: ${cliStatus.cli_kind}`
                : "待装 AI CLI"}
            </span>
            {uptimeText ? (
              <span className="feishu-pill">{uptimeText}</span>
            ) : null}
            {dirty ? (
              <span className="feishu-pill is-dirty">
                {running ? "配置已修改（保存后即时生效）" : "配置未保存"}
              </span>
            ) : null}
          </div>
          <div className="feishu-actions">
            <Button
              variant="default"
              disabled={busy}
              onClick={() => void onSaveConfig()}
            >
              保存配置
            </Button>
            {!running ? (
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void onStart()}
              >
                启动 AI 助手
              </Button>
            ) : (
              <Button
                variant="danger"
                disabled={busy}
                onClick={() => void onStop()}
              >
                停止 AI 助手
              </Button>
            )}
          </div>
        </div>

        {statusData?.last_error ? (
          <StatusBanner tone="error">
            AI 服务异常：{statusData.last_error}
          </StatusBanner>
        ) : null}

        <div className="feishu-grid">
          <div className="feishu-col">
            <section className="feishu-card feishu-card-primary">
              <div className="feishu-card-head">
                <div className="feishu-card-title-wrap">
                  <span className="feishu-step-badge">步骤 1</span>
                  <h3 className="feishu-card-title">飞书 AI 机器人凭证</h3>
                </div>
                <span className="feishu-card-sub">
                  {running ? "运行中已锁定凭证（停止后可修改）" : "加密保存在本地配置中"}
                </span>
              </div>
              <div className="feishu-form-stack">
                <Field
                  label="飞书 App ID"
                  hint="在飞书开放平台「凭证与基础信息」中获取"
                  type="text"
                  disabled={running}
                  value={form.app_id}
                  onChange={(e) => updateField("app_id", e.target.value)}
                  placeholder="cli_xxxxxxxxxxxxxxxx"
                />
                <div className="feishu-secret-wrap">
                  <Field
                    label="飞书 App Secret"
                    hint="用于建立飞书长连接与收发 AI 消息"
                    type={showSecret ? "text" : "password"}
                    disabled={running}
                    value={form.app_secret}
                    onChange={(e) => updateField("app_secret", e.target.value)}
                    placeholder="xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setShowSecret((v) => !v)}
                    style={{ marginBottom: 20 }}
                  >
                    {showSecret ? "隐藏" : "显示"}
                  </Button>
                </div>
                <Field
                  label="授权访问的 Open ID 白名单"
                  hint="多个用英文逗号分隔；首次留空并在飞书发任意消息给 AI 即可返回你的 open_id"
                  type="text"
                  value={form.allowed_open_ids}
                  onChange={(e) => updateField("allowed_open_ids", e.target.value)}
                  placeholder="ou_xxxxxxxxxxxxxxxx"
                />
                <label className="feishu-check">
                  <input
                    type="checkbox"
                    checked={form.auto_start}
                    onChange={(e) => updateField("auto_start", e.target.checked)}
                  />
                  <span>随 ToolBox 启动自动开启飞书 AI 助手</span>
                </label>
              </div>
            </section>

            <section className="feishu-card feishu-card-primary">
              <div className="feishu-card-head">
                <div className="feishu-card-title-wrap">
                  <span className="feishu-step-badge">步骤 2</span>
                  <h3 className="feishu-card-title">本地 AI Agent 引擎与模型</h3>
                </div>
                <span className="feishu-card-sub">
                  支持 agy / claude / gemini / codex
                </span>
              </div>
              <div className="feishu-form-stack">
                <div className="feishu-cli-status-row">
                  <span
                    className={`feishu-pill ${cliStatus?.cli_available ? "is-running" : ""}`}
                  >
                    <span className="feishu-pill-dot" />
                    {cliStatus?.cli_available
                      ? `AI CLI 已就绪 · ${cliStatus.cli_kind}`
                      : "未检测到本地 AI CLI"}
                  </span>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={cliChecking}
                    onClick={() => void refreshCliStatus(form.local_ai_cli_cmd)}
                  >
                    {cliChecking ? "检测中..." : "重新检测"}
                  </Button>
                </div>
                {cliStatus?.cli_available && cliStatus.cli_path ? (
                  <div className="feishu-cli-path">
                    引擎路径：{cliStatus.cli_path}
                  </div>
                ) : null}
                <div className="feishu-secret-wrap">
                  <label className="ui-field">
                    <span className="ui-field-label">AI 模型选择（可选）</span>
                    <select
                      className="field"
                      value={form.local_ai_model}
                      onChange={(e) =>
                        updateField("local_ai_model", e.target.value)
                      }
                    >
                      <option value="">自动（默认 gemini-4-hydrogen-medium）</option>
                      {form.local_ai_model &&
                      !models.some((m) => m.id === form.local_ai_model) ? (
                        <option value={form.local_ai_model}>
                          {form.local_ai_model}
                        </option>
                      ) : null}
                      {models.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name || m.id}
                        </option>
                      ))}
                    </select>
                    <span className="ui-field-hint">
                      指定飞书 AI 对话与 Skill 执行使用的底层模型
                    </span>
                  </label>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={modelsLoading}
                    onClick={() => void refreshCliStatus(form.local_ai_cli_cmd)}
                    style={{ marginBottom: 20 }}
                  >
                    {modelsLoading ? "加载中..." : "刷新模型"}
                  </Button>
                </div>
                <div className="feishu-form-row-2">
                  <Field
                    label="本地 AI CLI 启动命令（留空自动检测）"
                    hint="留空自动检测本机 AI CLI；agy 自动走 ACP 通道"
                    type="text"
                    value={form.local_ai_cli_cmd}
                    onChange={(e) => updateField("local_ai_cli_cmd", e.target.value)}
                    placeholder='agy -p "{prompt}"'
                  />
                  <Field
                    label="AI 无变化超时（秒）"
                    hint="有进展不计时，10~7200，默认 600（10 分钟）"
                    type="number"
                    min={10}
                    max={7200}
                    value={form.cmd_timeout}
                    onChange={(e) =>
                      updateField("cmd_timeout", Number(e.target.value) || 600)
                    }
                  />
                </div>
                <div className="feishu-subpanel">
                  <div className="feishu-subpanel-head">
                    <div className="feishu-subpanel-title">
                      {cliStatus?.cli_available
                        ? "环境准备：安装更新与账号登录（可选）"
                        : "环境准备：未检测到本地 CLI，请先安装与登录"}
                    </div>
                    {cliStatus?.cli_available ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setCliSetupOpen((v) => !v)}
                      >
                        {cliSetupOpen ? "收起" : "展开"}
                      </Button>
                    ) : null}
                  </div>
                  {!cliStatus?.cli_available || cliSetupOpen ? (
                    <>
                      <div className="feishu-cli-actions">
                        <Button
                          variant={cliStatus?.cli_available ? "default" : "primary"}
                          size="sm"
                          disabled={cliInstalling}
                          loading={cliInstalling}
                          onClick={() => void installAgyCli()}
                        >
                          {cliInstalling
                            ? "正在安装 agy..."
                            : cliStatus?.cli_available
                              ? "更新 / 重装 agy CLI"
                              : "一键安装 agy CLI"}
                        </Button>
                        <Button
                          size="sm"
                          disabled={!cliStatus?.cli_available}
                          onClick={() => void openCliLoginTerminal()}
                        >
                          打开终端登录 AI 账号
                        </Button>
                        <Button size="sm" variant="ghost" onClick={copyInstallCmd}>
                          复制安装命令
                        </Button>
                      </div>
                      <div className="feishu-guide-note">
                        首次使用请先安装并点击「打开终端登录 AI 账号」完成认证；手动安装命令：
                        <div className="feishu-cli-cmd-box">
                          irm https://antigravity.google/cli/install.ps1 | iex
                        </div>
                      </div>
                    </>
                  ) : null}
                </div>
              </div>
            </section>
          </div>

          <div className="feishu-col">
            <section className="feishu-card feishu-card-grow">
              <div className="feishu-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === "logs"}
                  className={`feishu-tab-btn ${rightTab === "logs" ? "is-active" : ""}`}
                  onClick={() => setRightTab("logs")}
                >
                  <span>AI 运行日志</span>
                  <span className="feishu-tab-count">{logCount}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === "skills"}
                  className={`feishu-tab-btn ${rightTab === "skills" ? "is-active" : ""}`}
                  onClick={() => setRightTab("skills")}
                >
                  <span>AI Skill 快捷指令</span>
                  <span className="feishu-tab-count">{allSkills.length}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === "mcp"}
                  className={`feishu-tab-btn ${rightTab === "mcp" ? "is-active" : ""}`}
                  onClick={() => setRightTab("mcp")}
                >
                  <span>MCP 服务</span>
                  <span className="feishu-tab-count">
                    {detectedMcps.length + allCustomMcps.length}
                  </span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={rightTab === "guide"}
                  className={`feishu-tab-btn ${rightTab === "guide" ? "is-active" : ""}`}
                  onClick={() => setRightTab("guide")}
                >
                  <span>接入说明</span>
                </button>
              </div>

              {rightTab === "logs" ? (
                <>
                  <div className="feishu-skill-toolbar">
                    <input
                      className="field feishu-skill-search"
                      type="text"
                      value={logFilter}
                      onChange={(e) => setLogFilter(e.target.value)}
                      placeholder="过滤 AI 日志..."
                    />
                    <div className="feishu-actions">
                      <span className="feishu-card-sub">
                        {trimmedFilter
                          ? `匹配 ${filteredLogs.length} / ${logCount} 条`
                          : `${logCount} 条`}
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={!filteredLogs.length}
                        onClick={() => void onCopyLogs()}
                      >
                        复制
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void onClearLogs()}
                      >
                        清空
                      </Button>
                    </div>
                  </div>
                  <pre ref={logBoxRef} className="feishu-log-box">
                    {filteredLogs.length
                      ? filteredLogs.join("\n")
                      : logCount
                        ? `没有匹配「${logFilter}」的 AI 运行日志。`
                        : "暂无 AI 运行日志。配置飞书凭证并确认本地 AI CLI 就绪后，点击「启动 AI 助手」。"}
                  </pre>
                </>
              ) : null}

              {rightTab === "skills" ? (
                <>
                  <div className="feishu-skill-toolbar">
                    <input
                      className="field feishu-skill-search"
                      type="text"
                      value={skillFilter}
                      onChange={(e) => setSkillFilter(e.target.value)}
                      placeholder="搜索 Skill 名称或命令..."
                    />
                    <div className="feishu-actions">
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={startAddSkill}
                      >
                        + 添加 Skill
                      </Button>
                      <Button
                        variant="default"
                        size="sm"
                        onClick={() => skillFileInputRef.current?.click()}
                      >
                        导入 SKILL.md
                      </Button>
                      <input
                        ref={skillFileInputRef}
                        type="file"
                        accept=".md,.txt"
                        multiple
                        style={{ display: "none" }}
                        onChange={(e) => void onImportSkillFile(e)}
                      />
                    </div>
                  </div>

                  {skillEditingIdx !== null ? (
                    <div className="feishu-skill-editor">
                      <div className="feishu-skill-row">
                        <Field
                          label="AI 触发命令"
                          type="text"
                          value={skillDraft.trigger}
                          onChange={(e) =>
                            setSkillDraft((prev) => ({
                              ...prev,
                              trigger: e.target.value,
                            }))
                          }
                          placeholder="/daily"
                        />
                        <Field
                          label="AI Skill 名称"
                          type="text"
                          value={skillDraft.name}
                          onChange={(e) =>
                            setSkillDraft((prev) => ({
                              ...prev,
                              name: e.target.value,
                            }))
                          }
                          placeholder="如：日报总结"
                        />
                      </div>
                      <Field
                        label="功能说明（展示在飞书 /help 卡片）"
                        type="text"
                        value={skillDraft.description}
                        onChange={(e) =>
                          setSkillDraft((prev) => ({
                            ...prev,
                            description: e.target.value,
                          }))
                        }
                        placeholder="简述该 AI Skill 的用途"
                      />
                      <Field
                        label="关联本地 SKILL.md 路径（可选，支持改文件热更新）"
                        type="text"
                        value={skillDraft.source_path || ""}
                        onChange={(e) =>
                          setSkillDraft((prev) => ({
                            ...prev,
                            source_path: e.target.value,
                          }))
                        }
                        placeholder="如 E:\AntogravityProject\SKILL\gota-release\SKILL.md"
                      />
                      <label className="ui-field">
                        <span className="ui-field-label">
                          AI Skill 提示词 / 指令模板（可用 {"{args}"} 接收命令参数）
                        </span>
                        <textarea
                          className="field feishu-skill-textarea"
                          value={skillDraft.prompt}
                          onChange={(e) =>
                            setSkillDraft((prev) => ({
                              ...prev,
                              prompt: e.target.value,
                            }))
                          }
                          placeholder="输入交给本地 AI Agent 执行的完整提示词内容..."
                        />
                      </label>
                      <div className="feishu-actions">
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={commitSkillDraft}
                        >
                          确认添加
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={cancelSkillEditor}
                        >
                          取消
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  {filteredSkills.length ? (
                    <div className="feishu-skill-list">
                      {filteredSkills.map(({ sk, idx }) => (
                        <div
                          key={`${sk.trigger}-${idx}`}
                          className="feishu-skill-item"
                        >
                          <div className="feishu-skill-info">
                            <div className="feishu-skill-head">
                              <span className="feishu-cmd-code">
                                {sk.trigger}
                              </span>
                              <span className="feishu-skill-name">
                                {sk.name}
                              </span>
                            </div>
                            {sk.description ? (
                              <span
                                className="feishu-cmd-desc"
                                title={sk.description}
                              >
                                {sk.description}
                              </span>
                            ) : null}
                          </div>
                          <div className="feishu-actions">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => startEditSkill(idx)}
                            >
                              编辑
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => deleteSkill(idx)}
                            >
                              删除
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="feishu-guide-note">
                      {allSkills.length
                        ? `没有匹配「${skillFilter}」的 AI Skill。`
                        : "暂未添加自定义 AI Skill。支持单选或按住 Ctrl 批量导入多个 SKILL.md 文件，导入后记得点击顶部「保存配置」。"}
                    </div>
                  )}
                </>
              ) : null}

              {rightTab === "mcp" ? (
                <div className="feishu-form-stack">
                  <div className="feishu-skill-toolbar">
                    <input
                      className="field feishu-skill-search"
                      type="text"
                      value={mcpFilter}
                      onChange={(e) => setMcpFilter(e.target.value)}
                      placeholder="查找 MCP 名称或命令..."
                    />
                    <div className="feishu-actions">
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={mcpLoading}
                        onClick={() => void refreshMcpList()}
                      >
                        {mcpLoading ? "探测中..." : "刷新"}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => setMcpEditorOpen((v) => !v)}
                      >
                        {mcpEditorOpen ? "收起表单" : "+ 添加 MCP"}
                      </Button>
                    </div>
                  </div>

                  {mcpEditorOpen ? (
                    <div className="feishu-skill-editor">
                      <div className="feishu-skill-row">
                        <Field
                          label="MCP 名称"
                          type="text"
                          value={mcpDraftName}
                          onChange={(e) => setMcpDraftName(e.target.value)}
                          placeholder="如：filesystem"
                        />
                        <Field
                          label="启动命令 (command)"
                          type="text"
                          value={mcpDraftCmd}
                          onChange={(e) => setMcpDraftCmd(e.target.value)}
                          placeholder="如：npx.cmd 或 python"
                        />
                      </div>
                      <Field
                        label="命令参数 (args，空格分隔)"
                        type="text"
                        value={mcpDraftArgs}
                        onChange={(e) => setMcpDraftArgs(e.target.value)}
                        placeholder="-y @modelcontextprotocol/server-filesystem D:\Work"
                      />
                      <Field
                        label="环境变量（可选 JSON）"
                        type="text"
                        value={mcpDraftEnv}
                        onChange={(e) => setMcpDraftEnv(e.target.value)}
                        placeholder='{"TOKEN":"xxx"}'
                      />
                      <div className="feishu-actions">
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={addCustomMcp}
                        >
                          确认添加
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => setMcpEditorOpen(false)}
                        >
                          取消
                        </Button>
                      </div>
                    </div>
                  ) : null}

                  <div className="feishu-skill-list">
                    {filteredDetectedMcps.map((m) => (
                      <div key={`det-${m.name}`} className="feishu-skill-item">
                        <div className="feishu-skill-info">
                          <div className="feishu-skill-head">
                            <span className="feishu-cmd-code">{m.name}</span>
                            <span className="feishu-step-badge">{m.source}</span>
                            <span className="feishu-card-sub">
                              {m.type === "plugin" ? "插件" : m.type} ·{" "}
                              {m.status === "enabled"
                                ? "已启用"
                                : m.status === "disabled"
                                  ? "已停用"
                                  : m.status === "installed"
                                    ? "已安装"
                                    : m.status}
                            </span>
                          </div>
                          {m.target ? (
                            <span className="feishu-cmd-desc" title={m.target}>
                              {m.target}
                            </span>
                          ) : null}
                        </div>
                        {m.raw_cmd ? (
                          <div className="feishu-actions">
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => void openMcpAuth(m.raw_cmd || "")}
                            >
                              终端授权 / 调试
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    ))}
                    {filteredCustomMcps.map(({ m, idx }) => (
                      <div key={`cus-${m.name}-${idx}`} className="feishu-skill-item">
                        <div className="feishu-skill-info">
                          <div className="feishu-skill-head">
                            <span className="feishu-cmd-code">{m.name}</span>
                            <span className="feishu-step-badge">自定义</span>
                            <span className="feishu-card-sub">
                              {m.enabled ? "已启用" : "已停用"}
                            </span>
                          </div>
                          <span
                            className="feishu-cmd-desc"
                            title={`${m.command} ${(m.args || []).join(" ")}`}
                          >
                            {m.command} {(m.args || []).join(" ")}
                          </span>
                        </div>
                        <div className="feishu-actions">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                              void openMcpAuth(
                                `${m.command} ${(m.args || []).join(" ")}`.trim(),
                              )
                            }
                          >
                            授权 / 调试
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => toggleCustomMcp(idx)}
                          >
                            {m.enabled ? "停用" : "启用"}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => deleteCustomMcp(idx)}
                          >
                            删除
                          </Button>
                        </div>
                      </div>
                    ))}
                    {!filteredDetectedMcps.length && !filteredCustomMcps.length ? (
                      <div className="feishu-guide-note">
                        {detectedMcps.length || allCustomMcps.length
                          ? `没有匹配「${mcpFilter}」的 MCP 服务。`
                          : "暂未检测到已安装的 MCP 服务，可点击右上角「+ 添加 MCP」挂载自定义 MCP。"}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {rightTab === "guide" ? (
                <div className="feishu-form-stack">
                  <div className="feishu-guide-note">
                    <strong>1. 飞书开放平台配置</strong>
                    <br />
                    开启「机器人」能力；在「事件与回调」选择「使用长连接接收事件」并添加
                    <code> im.message.receive_v1</code>；在「权限管理」开通{" "}
                    <code>im:message</code> 与 <code>im:resource</code>，最后发布应用版本。
                  </div>
                  <div className="feishu-guide-note">
                    <strong>2. 连续对话与多模态分析</strong>
                    <br />
                    默认按用户保留同一任务的近期上下文（重启不丢失）；发送{" "}
                    <code>/new</code> 或「开启新对话」可清空上下文。直接发截图或日志文件会自动下载并交给本地 AI Agent 分析。
                  </div>
                  <div className="feishu-guide-note">
                    <strong>3. 自定义 AI Skill 触发方式</strong>
                    <br />
                    保存后可在飞书通过触发命令（如 <code>/daily</code>）、直接发送 Skill 名称（如{" "}
                    <code>日报总结</code>），或在 <code>/help</code> 卡片点击对应按钮触发。
                  </div>
                </div>
              ) : null}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
