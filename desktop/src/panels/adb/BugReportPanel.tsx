import { useEffect, useRef, useState } from "react";
import { api } from "../../api/client";
import { toErrorMessage } from "../../errors";
import { Button } from "../../ui";
import Modal from "../../components/Modal";
import { useToast } from "../../components/toast";
import "../../styles/panels/bugreport.css";

type Props = {
  deviceSn: string;
  deviceOnline?: boolean;
  active?: boolean;
};

type UserHit = {
  user_key: string;
  name: string;
  name_en?: string;
  email?: string;
};

type VersionHit = {
  id: string;
  name: string;
};

type ProjectHit = {
  id: string;
  name: string;
  software_engineer?: { user_key: string; name: string; email?: string } | null;
};

type TestCaseHit = {
  id: string;
  name: string;
  detail?: string;
};

type ModelOption = {
  id: string;
  name: string;
};

type BugDraft = {
  title: string;
  priority: "P0" | "P1" | "P2" | "P3";
  priorityReason: string;
  reproducibility: string;
  reproducibilityReason: string;
  swVersion: string;
  swVersionId: string;
  importProject: string;
  testCaseId: string;
  testCaseName: string;
  testCaseKind: "test_cases" | "using_test_case";
  testPlanId: string;
  testPlanName: string;
  assignee: string;
  assigneeUserKey: string;
  reporter: string;
  reporterUserKey: string;
  expectedResult: string;
  actualResult: string;
  description: string;
  outDir: string;
  bugreportStatus: "running" | "done" | "failed" | "skipped";
  bugreportError: string;
  bugreportSizeMb: string;
  attachmentPath: string;
  attachBugreport: boolean;
  logcatPath: string;
  attachLogcat: boolean;
  eventsLogPath: string;
  windowDumpPath: string;
  attachScreenshot: boolean;
  attachEventsLog: boolean;
  attachWindowDump: boolean;
  hasScreenshot: boolean;
  screenshotPath: string;
  hasWindowDump: boolean;
  cliUsed: string;
  dirFiles: Array<{
    name: string;
    path: string;
    size_bytes: number;
    recommended: boolean;
    reason?: string;
    checked: boolean;
  }>;
};

const PRIORITY_VALUE_MAP: Record<"P0" | "P1" | "P2" | "P3", string> = {
  P0: "option_1",
  P1: "option_2",
  P2: "option_3",
  P3: "option_4",
};

const QUICK_SYMPTOMS = [
  "应用闪退 / Crash",
  "页面卡死 / ANR 无响应",
  "弱网或接口超时异常",
  "遥控器按键无响应 / 焦点丢失",
  "UI 错位或文案显示异常",
];

const REPRODUCIBILITY_OPTIONS = [
  "100% - 始终复现 (Always Reproducible)",
  "80%-99% - 频繁复现 (Frequently Reproducible)",
  "30%-80% - 间歇性复现 (Intermittent Reproducible)",
  "低于 30% - 偶尔复现 (Rarely Reproducible)",
  "仅一次（Once）",
  "不稳定复现 (Unreliable)",
  "待进一步确认 (Unable to Reproduce)",
  "无法复现 (Not Reproducible)",
];

const DEFAULT_MODEL_ID = "gemini-4-hydrogen-medium";
const CUSTOM_MODEL_SENTINEL = "__custom__";

const DEFAULT_AGY_MODELS: ModelOption[] = [
  { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { id: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { id: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { id: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { id: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { id: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { id: "gemini-3.8-flash-medium", name: "Gemini 3.8 Flash (Medium)" },
  { id: "gemini-3.8-flash-high", name: "Gemini 3.8 Flash (High)" },
  { id: "gemini-3.8-flash-low", name: "Gemini 3.8 Flash (Low)" },
];

export default function BugReportPanel({
  deviceSn,
  deviceOnline = true,
  active = true,
}: Props) {
  const toast = useToast();

  const [cliStatus, setCliStatus] = useState<{
    cli_available: boolean;
    cli_path: string;
    cli_kind: string;
    skill_path: string;
    skill_exists: boolean;
  } | null>(null);
  const [cliChecking, setCliChecking] = useState(false);
  const [cliInstalling, setCliInstalling] = useState(false);
  const [backendMissing, setBackendMissing] = useState(false);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [customCliCmd, setCustomCliCmd] = useState(() => {
    try {
      return localStorage.getItem("adb.bugCliCmd") || "";
    } catch {
      return "";
    }
  });
  const [skipBugreport, setSkipBugreport] = useState(() => {
    try {
      return localStorage.getItem("adb.bugSkipReport") === "1";
    } catch {
      return false;
    }
  });
  const [aiSource, setAiSource] = useState<"auto" | "cli" | "cloud">(() => {
    try {
      const v = localStorage.getItem("adb.bugAiSource");
      if (v === "cli" || v === "cloud" || v === "auto") return v;
    } catch {}
    return "auto";
  });

  const [models, setModels] = useState<ModelOption[]>(DEFAULT_AGY_MODELS);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [selectedModel, setSelectedModel] = useState(() => {
    try {
      return localStorage.getItem("adb.bugModel") || DEFAULT_MODEL_ID;
    } catch {
      return DEFAULT_MODEL_ID;
    }
  });
  const [customModelMode, setCustomModelMode] = useState(false);

  const [userDesc, setUserDesc] = useState("");
  const [descError, setDescError] = useState("");
  const descInputRef = useRef<HTMLTextAreaElement | null>(null);
  const [preTestCaseId, setPreTestCaseId] = useState("");
  const [preTestCaseName, setPreTestCaseName] = useState("");
  const [preTestCaseDetail, setPreTestCaseDetail] = useState("");
  const [preTestCaseDetailOpen, setPreTestCaseDetailOpen] = useState(true);
  const [preTestCaseKind, setPreTestCaseKind] = useState<"test_cases" | "using_test_case">("test_cases");
  const [serialMode, setSerialMode] = useState<"" | "latest" | "capture">("");
  const [serialPort, setSerialPort] = useState("");
  const [serialBaud, setSerialBaud] = useState(115200);
  const [serialInfo, setSerialInfo] = useState<{
    latest: { name: string; path: string; size_bytes: number; mtime: string } | null;
    ports: string[];
  }>({ latest: null, ports: [] });
  const [analyzing, setAnalyzing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busySec, setBusySec] = useState(0);

  const [draft, setDraft] = useState<BugDraft | null>(null);
  const [screenshotUrl, setScreenshotUrl] = useState("");
  const [shotZoomOpen, setShotZoomOpen] = useState(false);
  const [confirmedAll, setConfirmedAll] = useState(false);
  const [feishuUserName, setFeishuUserName] = useState("");
  const [createdIssues, setCreatedIssues] = useState<
    Array<{ id: string | number; url: string; title: string }>
  >([]);
  const [historyExpanded, setHistoryExpanded] = useState(false);
  const progressAnchorRef = useRef<HTMLDivElement | null>(null);
  const draftDescRef = useRef<HTMLTextAreaElement | null>(null);

  const [userHits, setUserHits] = useState<UserHit[]>([]);
  const [userPickerField, setUserPickerField] = useState<
    "assignee" | "reporter" | null
  >(null);
  const [userSearching, setUserSearching] = useState(false);
  const userTimerRef = useRef<number | null>(null);
  const userCacheRef = useRef<Map<string, UserHit[]>>(new Map());

  const [versionHits, setVersionHits] = useState<VersionHit[]>([]);
  const [versionOpen, setVersionOpen] = useState(false);
  const [versionSearching, setVersionSearching] = useState(false);
  const versionTimerRef = useRef<number | null>(null);
  const versionCacheRef = useRef<Map<string, VersionHit[]>>(new Map());

  const [projectHits, setProjectHits] = useState<ProjectHit[]>([]);
  const [projectOpen, setProjectOpen] = useState(false);
  const [projectSearching, setProjectSearching] = useState(false);
  const projectTimerRef = useRef<number | null>(null);
  const projectCacheRef = useRef<Map<string, ProjectHit[]>>(new Map());

  const [testCaseHits, setTestCaseHits] = useState<TestCaseHit[]>([]);
  const [testCaseOpen, setTestCaseOpen] = useState(false);
  const [testCaseSearching, setTestCaseSearching] = useState(false);
  const [testCaseError, setTestCaseError] = useState("");
  const testCaseTimerRef = useRef<number | null>(null);
  const testCaseCacheRef = useRef<Map<string, TestCaseHit[]>>(new Map());

  const [testPlanHits, setTestPlanHits] = useState<Array<{ id: string; name: string }>>([]);
  const [testPlanOpen, setTestPlanOpen] = useState(false);
  const [testPlanSearching, setTestPlanSearching] = useState(false);
  const [testPlanError, setTestPlanError] = useState("");
  const testPlanTimerRef = useRef<number | null>(null);
  const testPlanCacheRef = useRef<Map<string, Array<{ id: string; name: string }>>>(new Map());

  const busy = analyzing || submitting;

  function refreshCliAndModels(cliCmdStr = customCliCmd, fetchModels = true) {
    try {
      localStorage.setItem("adb.bugCliCmd", cliCmdStr.trim());
    } catch {}
    setCliChecking(true);
    void api
      .adbBugCliStatus(cliCmdStr.trim())
      .then((res) => {
        setCliStatus(res);
        setBackendMissing(false);
      })
      .catch((err) => {
        setCliStatus(null);
        const msg = toErrorMessage(err);
        if (msg.includes("404") || msg.includes("Not Found")) {
          setBackendMissing(true);
        }
      })
      .finally(() => setCliChecking(false));

    if (!fetchModels) return;
    setModelsLoading(true);
    void api
      .adbBugModels(cliCmdStr.trim())
      .then((res) => {
        if (res.models?.length) setModels(res.models);
      })
      .catch(() => {})
      .finally(() => setModelsLoading(false));
  }

  async function installAgyCli() {
    if (cliInstalling) return;
    setCliInstalling(true);
    try {
      const res = await api.adbBugCliInstall();
      if (res.cli_available) {
        toast.push(`agy CLI 安装成功：${res.cli_path}`, "ok");
        refreshCliAndModels(customCliCmd);
      } else {
        toast.push("安装脚本已执行，请重启终端或点击「检测」确认", "ok");
      }
    } catch (e) {
      toast.push(`安装失败：${toErrorMessage(e)}`, "err");
    } finally {
      setCliInstalling(false);
    }
  }

  async function openCliLoginTerminal() {
    try {
      await api.adbBugCliLogin(customCliCmd.trim());
      toast.push("已打开终端窗口，请在终端中完成 Google 账号登录", "ok");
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

  useEffect(() => {
    if (!active) return;
    refreshCliAndModels(customCliCmd, false);
    void api
      .emmcFeishuConfig()
      .then((cfg) => {
        if (cfg.user_name) setFeishuUserName(cfg.user_name);
      })
      .catch(() => {});
    void api
      .adbBugSerialLatest()
      .then((res) => {
        setSerialInfo({
          latest: res.latest || null,
          ports: res.ports || [],
        });
        if (res.ports?.length) {
          setSerialPort((cur) => cur || res.ports[0]);
        }
      })
      .catch(() => {});
  }, [active]);

  useEffect(() => {
    if (!busy) {
      setBusySec(0);
      return;
    }
    setBusySec(0);
    const t = window.setInterval(() => setBusySec((s) => s + 1), 1000);
    return () => window.clearInterval(t);
  }, [busy]);

  useEffect(() => {
    const shotPath = draft?.screenshotPath || "";
    if (!shotPath) {
      setScreenshotUrl("");
      return;
    }
    let revoked = false;
    let objUrl = "";
    void api
      .adbBugScreenshotBlob(shotPath)
      .then((blob) => {
        if (revoked) return;
        objUrl = URL.createObjectURL(blob);
        setScreenshotUrl(objUrl);
      })
      .catch(() => {
        if (!revoked) setScreenshotUrl("");
      });
    return () => {
      revoked = true;
      if (objUrl) URL.revokeObjectURL(objUrl);
    };
  }, [draft?.screenshotPath]);

  useEffect(() => {
    const dir = draft?.outDir || "";
    const status = draft?.bugreportStatus;
    if (!dir || status !== "running") return;
    let cancelled = false;
    const poll = () => {
      void api
        .adbBugreportStatus(dir)
        .then((res) => {
          if (cancelled) return;
          if (res.status === "done" && res.attachment_path) {
            const mb = res.size_bytes
              ? `${(res.size_bytes / (1024 * 1024)).toFixed(1)} MB`
              : "";
            setDraft((prev) =>
              prev && prev.outDir === dir
                ? {
                    ...prev,
                    bugreportStatus: "done",
                    bugreportError: "",
                    bugreportSizeMb: mb,
                    attachmentPath: res.attachment_path,
                  }
                : prev,
            );
            toast.push(
              `bugreport.zip 抓取完成${mb ? `（${mb}）` : ""}，已自动设为附件`,
              "ok",
            );
          } else if (res.status === "failed" || res.status === "skipped") {
            const errMsg = res.error || "设备未生成 bugreport.zip";
            setDraft((prev) =>
              prev && prev.outDir === dir
                ? {
                    ...prev,
                    bugreportStatus: res.status,
                    bugreportError: res.status === "failed" ? errMsg : "",
                    attachBugreport: false,
                  }
                : prev,
            );
            if (res.status === "failed") {
              toast.push(`bugreport.zip 抓取失败（${errMsg}），将仅上传日志与截图`, "err");
            }
          }
        })
        .catch(() => {});
    };
    poll();
    const timer = window.setInterval(poll, 2000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [draft?.outDir, draft?.bugreportStatus]);

  function searchUsers(
    field: "assignee" | "reporter",
    qText: string,
    immediate = false,
  ) {
    if (userTimerRef.current != null) {
      window.clearTimeout(userTimerRef.current);
      userTimerRef.current = null;
    }
    const kw = qText.trim();
    if (!kw) {
      setUserHits([]);
      setUserPickerField(null);
      setUserSearching(false);
      return;
    }
    setUserPickerField(field);
    const cached = userCacheRef.current.get(kw.toLowerCase());
    if (cached) {
      setUserHits(cached);
      setUserSearching(false);
      return;
    }
    const run = () => {
      setUserSearching(true);
      void api
        .emmcBugUsers(kw)
        .then((res) => {
          const list = res.users || [];
          userCacheRef.current.set(kw.toLowerCase(), list);
          setUserHits(list);
        })
        .catch(() => setUserHits([]))
        .finally(() => setUserSearching(false));
    };
    if (immediate) run();
    else userTimerRef.current = window.setTimeout(run, 240);
  }

  function searchVersions(qText: string, immediate = false) {
    if (versionTimerRef.current != null) {
      window.clearTimeout(versionTimerRef.current);
      versionTimerRef.current = null;
    }
    const kw = qText.trim();
    if (!kw) {
      setVersionHits([]);
      setVersionOpen(false);
      setVersionSearching(false);
      return;
    }
    setVersionOpen(true);
    const cached = versionCacheRef.current.get(kw.toLowerCase());
    if (cached) {
      setVersionHits(cached);
      setVersionSearching(false);
      return;
    }
    const run = () => {
      setVersionSearching(true);
      void api
        .emmcBugVersions(kw)
        .then((res) => {
          const list = res.versions || [];
          versionCacheRef.current.set(kw.toLowerCase(), list);
          setVersionHits(list);
        })
        .catch(() => setVersionHits([]))
        .finally(() => setVersionSearching(false));
    };
    if (immediate) run();
    else versionTimerRef.current = window.setTimeout(run, 240);
  }

  function searchProjects(qText: string, immediate = false) {
    if (projectTimerRef.current != null) {
      window.clearTimeout(projectTimerRef.current);
      projectTimerRef.current = null;
    }
    const kw = qText.trim();
    if (!kw && !deviceSn) {
      setProjectHits([]);
      setProjectOpen(false);
      setProjectSearching(false);
      return;
    }
    setProjectOpen(true);
    const cacheKey = kw ? kw.toLowerCase() : `__dev:${deviceSn}`;
    const cached = projectCacheRef.current.get(cacheKey);
    if (cached) {
      setProjectHits(cached);
      setProjectSearching(false);
      return;
    }
    const run = () => {
      setProjectSearching(true);
      void api
        .adbBugProjects(kw ? { q: kw } : { device: deviceSn })
        .then((res) => {
          const list = res.projects || [];
          projectCacheRef.current.set(cacheKey, list);
          setProjectHits(list);
        })
        .catch(() => setProjectHits([]))
        .finally(() => setProjectSearching(false));
    };
    if (immediate) run();
    else projectTimerRef.current = window.setTimeout(run, 260);
  }

  function extractTestCaseInfo(raw: string): {
    id: string;
    kind: "test_cases" | "using_test_case";
  } {
    const s = raw.trim();
    if (/^\d{6,15}$/.test(s)) return { id: s, kind: "test_cases" };
    const execM = s.match(/\/using_test_case\/(?:detail\/)?(\d{6,15})/);
    if (execM) return { id: execM[1], kind: "using_test_case" };
    const m = s.match(/\/(?:test_cases|detail)\/(\d{6,15})/);
    return m ? { id: m[1], kind: "test_cases" } : { id: "", kind: "test_cases" };
  }

  function resolveTestCaseTitle(
    id: string,
    kind: "test_cases" | "using_test_case",
    isExplicitUrl: boolean,
  ) {
    setTestCaseSearching(true);
    void api
      .adbBugTestCases({ q: id, work_item_type: kind })
      .then(async (res) => {
        let hit = res.test_cases?.[0];
        let finalKind = kind;
        if (!hit && !isExplicitUrl && kind === "test_cases") {
          const fallback = await api
            .adbBugTestCases({ q: id, work_item_type: "using_test_case" })
            .catch(() => null);
          if (fallback?.test_cases?.[0]) {
            hit = fallback.test_cases[0];
            finalKind = "using_test_case";
          }
        }
        if (hit?.name) {
          setDraft((prev) =>
            prev && prev.testCaseId === id
              ? { ...prev, testCaseName: hit.name, testCaseKind: finalKind }
              : prev,
          );
          setPreTestCaseId((curId) => {
            if (curId === id) {
              setPreTestCaseName(hit.name);
              setPreTestCaseDetail(hit.detail || "");
              setPreTestCaseKind(finalKind);
            }
            return curId;
          });
        }
      })
      .catch(() => {})
      .finally(() => setTestCaseSearching(false));
  }

  function searchTestCases(qText: string, immediate = false) {
    if (testCaseTimerRef.current != null) {
      window.clearTimeout(testCaseTimerRef.current);
      testCaseTimerRef.current = null;
    }
    const kw = qText.trim();
    const info = extractTestCaseInfo(kw);
    if (!kw || info.id) {
      setTestCaseHits([]);
      setTestCaseOpen(false);
      setTestCaseSearching(false);
      setTestCaseError("");
      if (info.id) {
        resolveTestCaseTitle(
          info.id,
          info.kind,
          kw.includes("/using_test_case/") || kw.includes("/test_cases/"),
        );
      }
      return;
    }
    setTestCaseOpen(true);
    setTestCaseError("");
    const cacheKey = kw.toLowerCase();
    const cached = testCaseCacheRef.current.get(cacheKey);
    if (cached) {
      setTestCaseHits(cached);
      setTestCaseSearching(false);
      return;
    }
    const run = () => {
      setTestCaseSearching(true);
      void api
        .adbBugTestCases({ q: kw })
        .then((res) => {
          const list = res.test_cases || [];
          testCaseCacheRef.current.set(cacheKey, list);
          setTestCaseHits(list);
          setTestCaseError("");
        })
        .catch((e) => {
          setTestCaseHits([]);
          setTestCaseError(toErrorMessage(e));
        })
        .finally(() => setTestCaseSearching(false));
    };
    if (immediate) run();
    else testCaseTimerRef.current = window.setTimeout(run, 260);
  }

  function extractTestPlanId(raw: string): string {
    const s = raw.trim();
    if (!s) return "";
    const urlM = s.match(/\/detail\/(\d{6,})/i) || s.match(/[?&](?:work_item_id|id)=(\d{6,})/i);
    if (urlM) return urlM[1];
    const hashM = s.match(/^#?(\d{6,})$/);
    if (hashM) return hashM[1];
    return "";
  }

  function searchTestPlans(qText: string, immediate = false, autoMatchOnly = false) {
    if (testPlanTimerRef.current != null) {
      window.clearTimeout(testPlanTimerRef.current);
      testPlanTimerRef.current = null;
    }
    const kw = qText.trim();
    const directId = !autoMatchOnly ? extractTestPlanId(kw) : "";
    if (directId) {
      setTestPlanHits([]);
      setTestPlanOpen(false);
      setTestPlanSearching(false);
      setTestPlanError("");
      setTestPlanSearching(true);
      void api
        .adbBugTestPlans({ q: directId })
        .then((res) => {
          const hit = (res.test_plans || [])[0];
          if (hit) {
            setDraft((prev) =>
              prev && prev.testPlanId === directId
                ? { ...prev, testPlanName: hit.name }
                : prev,
            );
          }
        })
        .catch(() => {})
        .finally(() => setTestPlanSearching(false));
      return;
    }
    const proj = (draft?.importProject || "").trim();
    const swVer = (draft?.swVersion || "").trim();
    if (!autoMatchOnly && !kw && !proj && !swVer) {
      setTestPlanHits([]);
      setTestPlanOpen(false);
      setTestPlanSearching(false);
      setTestPlanError("");
      return;
    }
    if (!autoMatchOnly) {
      setTestPlanOpen(true);
    }
    setTestPlanError("");
    const cacheKey = autoMatchOnly
      ? `auto:${proj.toLowerCase()}|${swVer.toLowerCase()}`
      : `q:${kw.toLowerCase()}|${proj.toLowerCase()}|${swVer.toLowerCase()}`;
    const cached = testPlanCacheRef.current.get(cacheKey);
    if (cached && !autoMatchOnly) {
      setTestPlanHits(cached);
      setTestPlanSearching(false);
      return;
    }
    const run = () => {
      setTestPlanSearching(true);
      void api
        .adbBugTestPlans(
          autoMatchOnly
            ? { import_project: proj, sw_version: swVer }
            : { q: kw, import_project: proj, sw_version: swVer },
        )
        .then((res) => {
          const list = (res.test_plans || []).map((x) => ({
            id: String(x.id),
            name: String(x.name || ""),
          }));
          testPlanCacheRef.current.set(cacheKey, list);
          setTestPlanHits(list);
          setTestPlanError("");
          if (autoMatchOnly) {
            const best = res.best_match || list[0];
            if (best) {
              setDraft((prev) =>
                prev
                  ? {
                      ...prev,
                      testPlanId: String(best.id),
                      testPlanName: String(best.name || ""),
                    }
                  : prev,
              );
              toast.push(`已自动匹配测试计划: ${best.name}`, "ok");
            } else {
              toast.push("未匹配到对应测试计划，可输入关键词手动查找", "info");
            }
          }
        })
        .catch((e) => {
          setTestPlanHits([]);
          const msg = toErrorMessage(e);
          setTestPlanError(msg);
          if (autoMatchOnly) {
            toast.push(`自动匹配测试计划失败: ${msg}`, "err");
          }
        })
        .finally(() => setTestPlanSearching(false));
    };
    if (immediate || autoMatchOnly) run();
    else testPlanTimerRef.current = window.setTimeout(run, 260);
  }

  function scrollToTopProgress() {
    window.requestAnimationFrame(() => {
      progressAnchorRef.current?.scrollIntoView({
        behavior: "smooth",
        block: "start",
      });
    });
  }

  function findPlaceholderItems(text: string): Array<{
    lineNo: number;
    lineText: string;
    start: number;
    end: number;
    token: string;
  }> {
    if (!text) return [];
    const re = /(\[?【?(?:待补充|待确认|请补充|请填写|TODO|TBD)\]?】?)/gi;
    const out: Array<{
      lineNo: number;
      lineText: string;
      start: number;
      end: number;
      token: string;
    }> = [];
    let match: RegExpExecArray | null;
    while ((match = re.exec(text)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const before = text.slice(0, start);
      const lineNo = before.split("\n").length;
      const lineStart = before.lastIndexOf("\n") + 1;
      const lineEndIdx = text.indexOf("\n", end);
      const lineText = text.slice(lineStart, lineEndIdx === -1 ? text.length : lineEndIdx);
      out.push({ lineNo, lineText, start, end, token: match[0] });
    }
    return out;
  }

  function jumpToField(fieldId: string) {
    const wrap = document.getElementById(fieldId);
    if (!wrap) return;
    wrap.scrollIntoView({ behavior: "smooth", block: "center" });
    window.setTimeout(() => {
      const target = wrap.querySelector<HTMLElement>("input, select, textarea");
      target?.focus({ preventScroll: true });
    }, 220);
  }

  function jumpToDescPlaceholder(start: number, end: number, lineNo: number) {
    const el = draftDescRef.current;
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    const applySelection = () => {
      const lh = parseFloat(window.getComputedStyle(el).lineHeight) || 20;
      const targetScroll = Math.max(0, (lineNo - 1) * lh - el.clientHeight / 3);
      el.scrollTop = targetScroll;
      el.focus({ preventScroll: true });
      el.setSelectionRange(start, end);
    };
    window.requestAnimationFrame(applySelection);
    window.setTimeout(applySelection, 240);
  }

  async function runSkillCliAnalyze() {
    if (busy) return;
    if (!deviceSn || !deviceOnline) {
      toast.push("设备未在线，请先确认 ADB 连接", "err");
      return;
    }
    if (
      !userDesc.trim() &&
      !preTestCaseId.trim() &&
      !preTestCaseName.trim()
    ) {
      const msg = "请填写问题简要描述，或先关联一条测试用例";
      setDescError(msg);
      toast.push(msg, "err");
      descInputRef.current?.focus();
      return;
    }
    setDescError("");
    try {
      localStorage.setItem("adb.bugCliCmd", customCliCmd.trim());
      localStorage.setItem("adb.bugModel", selectedModel.trim());
      localStorage.setItem("adb.bugSkipReport", skipBugreport ? "1" : "0");
    } catch {}

    setAnalyzing(true);
    scrollToTopProgress();
    try {
      const res = await api.adbBugAnalyze({
        device_id: deviceSn,
        user_desc: userDesc.trim(),
        package_name: "",
        skip_bugreport: skipBugreport,
        cli_cmd: customCliCmd.trim(),
        model: selectedModel.trim(),
        mode: aiSource,
        test_case_id: preTestCaseId.trim(),
        test_case_name: preTestCaseName.trim(),
        test_case_kind: preTestCaseKind,
        serial_mode: serialMode,
        serial_port: serialMode === "capture" ? serialPort : "",
        serial_baud: serialBaud,
      });
      const d = res.draft;
      let savedAssignee = "";
      let savedReporter = "";
      let savedReporterKey = "";
      try {
        savedAssignee = localStorage.getItem("adb.bugAssignee") || "";
        savedReporter = localStorage.getItem("adb.bugReporter") || "";
        savedReporterKey = localStorage.getItem("adb.bugReporterKey") || "";
      } catch {}

      const swVer = (res.matched_version?.name || d.sw_version || "").trim();
      const swVerId = (res.matched_version?.id || "").trim();
      const projName = (res.matched_project?.name || "").trim();
      const engName = (res.matched_engineer?.name || "").trim();
      const engKey = (res.matched_engineer?.user_key || "").trim();
      const defaultReporter = feishuUserName.trim() || savedReporter;
      const defaultReporterKey = feishuUserName.trim() ? "" : savedReporterKey;

      setConfirmedAll(false);
      const nextDraft: BugDraft = {
        title: d.title || `[Android] ${userDesc.trim().slice(0, 48)}`,
        priority: d.priority || "P1",
        priorityReason: (d.priority_reason || "").trim(),
        reproducibility: (d.reproducibility || "").trim(),
        reproducibilityReason: (d.reproducibility_reason || "").trim(),
        swVersion: swVer,
        swVersionId: swVerId,
        importProject: projName,
        testCaseId: res.test_case_id || preTestCaseId.trim(),
        testCaseName: res.test_case_name || preTestCaseName.trim(),
        testCaseKind: res.test_case_kind || preTestCaseKind,
        testPlanId: (res.matched_test_plan?.id || "").trim(),
        testPlanName: (res.matched_test_plan?.name || "").trim(),
        assignee: engName || savedAssignee,
        assigneeUserKey: engKey,
        reporter: defaultReporter,
        reporterUserKey: defaultReporterKey,
        expectedResult: d.expected_result || "",
        actualResult: d.actual_result || "",
        description: d.description || "",
        outDir: res.out_dir || "",
        bugreportStatus: res.bugreport_status || "skipped",
        bugreportError: "",
        bugreportSizeMb: "",
        attachmentPath:
          res.attachment_path && res.attachment_path !== res.files?.logcat
            ? res.attachment_path
            : "",
        attachBugreport: res.bugreport_status === "running" || res.bugreport_status === "done",
        logcatPath: res.files?.logcat || "",
        attachLogcat: Boolean(res.files?.logcat),
        eventsLogPath: res.files?.events_log || "",
        windowDumpPath: res.files?.window_dump || "",
        attachScreenshot: Boolean(res.files?.screenshot),
        attachEventsLog: false,
        attachWindowDump: false,
        hasScreenshot: Boolean(res.files?.screenshot),
        screenshotPath: res.files?.screenshot || "",
        hasWindowDump: Boolean(res.files?.window_dump),
        cliUsed: res.cli_used || "",
        dirFiles: (res.dir_files || [])
          .filter((f) => !f.name.toLowerCase().startsWith("bugreport"))
          .map((f) => ({
            ...f,
            checked: Boolean(f.recommended),
          })),
      };
      setDraft(nextDraft);

      // 若已匹配到项目名但批查未带出工程师，按单项目再查一次确保带出 Full Stack Engineer - Firmware Development
      if (projName && !engName) {
        void api
          .adbBugProjects({ q: projName })
          .then((pr) => {
            const se = pr.software_engineer;
            if (se?.name) {
              setDraft((prev) =>
                prev && !prev.assigneeUserKey
                  ? { ...prev, assignee: se.name, assigneeUserKey: se.user_key }
                  : prev,
              );
            }
          })
          .catch(() => {});
      }

      if (swVer && !swVerId) {
        const m = swVer.match(/(?:\.|\b)(\d{4,6})(?:[-_.]|\s+release-keys|\s|$)/);
        const vq = m ? m[1] : swVer;
        if (vq) {
          void api
            .emmcBugVersions(vq)
            .then((vr) => {
              const list = vr.versions || [];
              versionCacheRef.current.set(vq.toLowerCase(), list);
              if (list[0]) {
                setDraft((prev) =>
                  prev && !prev.swVersionId
                    ? { ...prev, swVersion: list[0].name, swVersionId: list[0].id }
                    : prev,
                );
              }
            })
            .catch(() => {});
        }
      }
      toast.push("缺陷草稿已生成，请核对后提交", "ok");
    } catch (e) {
      toast.push(`AI 分析失败：${toErrorMessage(e)}`, "err");
    } finally {
      setAnalyzing(false);
    }
  }

  async function submitToFeishu() {
    if (!draft || busy) return;
    if (!draft.title.trim()) {
      toast.push("请填写缺陷标题", "err");
      return;
    }
    if (!draft.priority) {
      toast.push("请选择缺陷优先级（必填）", "err");
      return;
    }
    if (!draft.assignee.trim()) {
      toast.push("请搜索并选择经办人（项目软件工程师）", "err");
      return;
    }
    if (!draft.reporter.trim()) {
      toast.push("请填写或选择问题提出人（必填）", "err");
      return;
    }
    if (!draft.reproducibility.trim()) {
      toast.push("请选择 Reproducibility（复现概率，必填）", "err");
      return;
    }
    if (!draft.swVersion.trim()) {
      toast.push("请填写或选择发现问题软件版本（必填）", "err");
      return;
    }
    if (!draft.importProject.trim()) {
      toast.push("请填写或选择引入项目（必填）", "err");
      return;
    }
    if (
      !draft.actualResult.trim() ||
      !draft.expectedResult.trim() ||
      !draft.description.trim()
    ) {
      toast.push("请确认实际结果、预期结果与详细描述均已填写完整", "err");
      return;
    }
    if (!confirmedAll) {
      toast.push("请先勾选底部「我已核对以上所有信息」确认框", "err");
      return;
    }
    if (draft.attachBugreport && draft.bugreportStatus === "running") {
      toast.push(
        "bugreport.zip 仍在后台抓取中，请稍候完成后再提交（或取消勾选「完整报告」直接提交）",
        "err",
      );
      return;
    }
    setUserPickerField(null);
    setVersionOpen(false);
    setSubmitting(true);
    scrollToTopProgress();
    try {
      const assigneeVal = draft.assignee.trim();
      const reporterVal = draft.reporter.trim();
      try {
        localStorage.setItem("adb.bugAssignee", assigneeVal);
        localStorage.setItem("adb.bugReporter", reporterVal);
        localStorage.setItem("adb.bugReporterKey", draft.reporterUserKey);
      } catch {}

      const checkedDirFiles = draft.dirFiles.filter((f) => f.checked);
      const checkedLogcat = checkedDirFiles.find((f) =>
        f.name.toLowerCase().startsWith("logcat_full"),
      );
      const checkedShot = checkedDirFiles.find((f) =>
        f.name.toLowerCase().startsWith("screenshot"),
      );
      const extraAttachments: string[] = [];
      for (const f of checkedDirFiles) {
        if (f.path === checkedLogcat?.path || f.path === checkedShot?.path) {
          continue;
        }
        extraAttachments.push(f.path);
      }

      const res = await api.adbBugSubmit({
        device_id: deviceSn,
        title: draft.title.trim(),
        description: draft.description,
        expected_result: draft.expectedResult.trim(),
        actual_result: draft.actualResult.trim(),
        import_project: draft.importProject.trim(),
        test_case_id: draft.testCaseId.trim(),
        test_case_name: draft.testCaseName.trim(),
        test_case_kind: draft.testCaseKind,
        test_plan_id: draft.testPlanId.trim(),
        test_plan_name: draft.testPlanName.trim(),
        sw_version: draft.swVersion.trim(),
        sw_version_id: draft.swVersionId,
        assignee: assigneeVal,
        assignee_user_key: draft.assigneeUserKey,
        reporter_name: reporterVal,
        reporter_user_key: draft.reporterUserKey,
        priority: draft.priority,
        priority_value: PRIORITY_VALUE_MAP[draft.priority] || "option_2",
        reproducibility: draft.reproducibility.trim(),
        attachment_path:
          draft.attachBugreport && draft.bugreportStatus === "done"
            ? draft.attachmentPath
            : "",
        logcat_path: draft.dirFiles.length
          ? checkedLogcat?.path || ""
          : draft.attachLogcat
            ? draft.logcatPath
            : "",
        screenshot_path: draft.dirFiles.length
          ? checkedShot?.path || ""
          : draft.attachScreenshot
            ? draft.screenshotPath
            : "",
        extra_attachments: extraAttachments,
      });
      const id = res.work_item_id || "";
      const url = res.issue_url || "";
      setCreatedIssues((prev) => [
        { id, url, title: draft.title.trim() },
        ...prev,
      ]);
      if (res.attachment_errors?.length) {
        toast.push(
          `已创建缺陷${id ? ` #${id}` : ""}，但部分附件上传失败：${res.attachment_errors.join("；")}`,
          "err",
        );
      } else {
        toast.push(`已在飞书项目创建缺陷${id ? ` #${id}` : ""}`, "ok");
      }
    } catch (e) {
      toast.push(`提交飞书缺陷失败：${toErrorMessage(e)}`, "err");
    } finally {
      setSubmitting(false);
    }
  }

  const modelInList = models.some((m) => m.id === selectedModel);
  const selectValue =
    customModelMode || (selectedModel && !modelInList)
      ? CUSTOM_MODEL_SENTINEL
      : selectedModel;

  return (
    <div className="bug-panel">
      <div className="bug-shell">
        <div className="bug-topbar">
          <div className="bug-topbar-meta">
            <h3 className="bug-topbar-title">AI 提 Bug</h3>
            <span className={`bug-badge ${deviceOnline ? "is-ok" : "is-warn"}`}>
              {deviceSn || "未连接"}
              {!deviceOnline ? " · 离线" : ""}
            </span>
            <button
              type="button"
              className="bug-badge is-accent bug-badge-btn"
              onClick={() => setSettingsOpen(true)}
              title={
                cliStatus?.cli_path ||
                "点击配置本地 AI 或切换云端 AI"
              }
            >
              {cliChecking
                ? "AI 检测中…"
                : aiSource === "cloud"
                  ? "云端 AI"
                  : aiSource === "cli"
                    ? `本地 ${cliStatus?.cli_kind || "CLI"}`
                    : cliStatus?.cli_available
                      ? `自动 (${cliStatus.cli_kind})`
                      : "云端 AI"}
            </button>
          </div>

          <div className="bug-stepper">
            <span className={`bug-step-pill ${!draft ? "is-active" : "is-done"}`}>
              1. 采集分析
            </span>
            <span>→</span>
            <span className={`bug-step-pill ${draft ? "is-active" : ""}`}>
              2. 核对提交
            </span>
            <Button
              size="sm"
              disabled={busy}
              onClick={() => setSettingsOpen(true)}
            >
              设置
            </Button>
          </div>
        </div>

        {backendMissing ? (
          <div className="bug-badge is-warn" style={{ padding: "8px 12px", borderRadius: "8px" }}>
            当前运行的后端服务尚未加载 `/adb/device/bug/*` 新接口（404），请重启应用或后端服务。
          </div>
        ) : null}

        <div ref={progressAnchorRef} style={{ scrollMarginTop: 12 }} />

        {busy ? (
          <div
            className="emmc-bug-submitting-banner"
            role="status"
            aria-live="polite"
          >
            <span className="emmc-bug-spinner" aria-hidden="true" />
            <div className="emmc-bug-submitting-text">
              <strong>
                {analyzing
                  ? busySec < 6
                    ? "正在采集设备截图与系统日志…"
                    : busySec < 16
                      ? !skipBugreport
                        ? "正在采集 bugreport 并分析日志…"
                        : "正在分析操作轨迹与异常日志…"
                      : "正在生成缺陷报告草稿…"
                  : busySec < 3
                    ? "正在提交缺陷至飞书项目…"
                    : "正在上传日志与截图附件…"}
              </strong>
              <span>
                已耗时 {busySec}s，切换标签页不影响后台执行
              </span>
            </div>
          </div>
        ) : null}

        {createdIssues.length ? (
          <div className="adb-bug-history">
            {(() => {
              const latest = createdIssues[0];
              const rest = createdIssues.slice(1);
              return (
                <>
                  <div key={`${latest.id}-0`} className="adb-bug-success-banner">
                    <span className="adb-bug-success-title">
                      已创建飞书项目缺陷 <strong>#{String(latest.id)}</strong> ·{" "}
                      {latest.title}
                    </span>
                    <div className="bug-success-actions">
                      {latest.url ? (
                        <a
                          href={latest.url}
                          target="_blank"
                          rel="noreferrer"
                          className="adb-bug-open-link"
                        >
                          在飞书项目中查看 ↗
                        </a>
                      ) : null}
                      {draft ? (
                        <button
                          type="button"
                          className="bug-link-btn"
                          onClick={() => {
                            setDraft(null);
                            setUserDesc("");
                            setConfirmedAll(false);
                          }}
                        >
                          继续提下一单
                        </button>
                      ) : null}
                    </div>
                  </div>
                  {rest.length ? (
                    <div className="adb-bug-history-bar">
                      <button
                        type="button"
                        className="bug-link-btn"
                        onClick={() => setHistoryExpanded((v) => !v)}
                      >
                        {historyExpanded
                          ? `收起历史提单 (${rest.length}) ▴`
                          : `查看历史提单 (共 ${createdIssues.length} 条，已折叠 ${rest.length} 条) ▾`}
                      </button>
                      <button
                        type="button"
                        className="bug-link-btn"
                        onClick={() => {
                          setCreatedIssues([]);
                          setHistoryExpanded(false);
                        }}
                      >
                        清空记录
                      </button>
                    </div>
                  ) : null}
                  {rest.length && historyExpanded ? (
                    <div className="adb-bug-history-more">
                      {rest.map((item, idx) => (
                        <div
                          key={`${item.id}-${idx + 1}`}
                          className="adb-bug-success-banner"
                        >
                          <span className="adb-bug-success-title">
                            已创建飞书项目缺陷 <strong>#{String(item.id)}</strong> ·{" "}
                            {item.title}
                          </span>
                          {item.url ? (
                            <div className="bug-success-actions">
                              <a
                                href={item.url}
                                target="_blank"
                                rel="noreferrer"
                                className="adb-bug-open-link"
                              >
                                在飞书项目中查看 ↗
                              </a>
                            </div>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  ) : null}
                </>
              );
            })()}
          </div>
        ) : null}

        {!draft ? (
          <fieldset className="bug-fieldset" disabled={busy}>
            <div className="bug-card">
              <div className="bug-card-head">
                <h4>
                  问题简要描述 <span className="bug-req">*</span>
                </h4>
                <span className="bug-card-sub">
                  描述或下方「关联用例」填一项即可 · 自动采集截图与{skipBugreport ? "全量日志" : " Bugreport"}
                </span>
              </div>

              <div className="bug-chips">
                {QUICK_SYMPTOMS.map((tag) => (
                  <button
                    key={tag}
                    type="button"
                    className="bug-chip"
                    onClick={() => {
                      setUserDesc((prev) =>
                        prev.trim() ? `${prev.trim()}，${tag}` : tag,
                      );
                      setDescError("");
                    }}
                  >
                    + {tag}
                  </button>
                ))}
              </div>

              <label className="bug-field">
                <textarea
                  ref={descInputRef}
                  className={`field bug-textarea${descError ? " is-invalid" : ""}`}
                  rows={5}
                  value={userDesc}
                  placeholder="请简述遇到的问题现象，例如：在应用列表打开设置页面后闪退（支持 Ctrl+Enter 快速分析）"
                  onChange={(e) => {
                    setUserDesc(e.target.value);
                    if (descError && e.target.value.trim()) setDescError("");
                  }}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                      e.preventDefault();
                      void runSkillCliAnalyze();
                    }
                  }}
                />
                {descError ? (
                  <span className="bug-field-error">{descError}</span>
                ) : null}
              </label>

              <div className="bug-field">
                <span className="bug-field-label">
                  <span>关联测试用例（可选，AI 将结合用例内容优化草稿）</span>
                  {preTestCaseId ? (
                    <span className="bug-badge is-ok">
                      {preTestCaseKind === "using_test_case"
                        ? `已关联执行用例 #${preTestCaseId}`
                        : `已关联 #${preTestCaseId}`}
                    </span>
                  ) : null}
                </span>
                <div className="bug-inline-group">
                  <input
                    className="field"
                    value={preTestCaseName}
                    placeholder="搜索用例名称，或直接粘贴飞书用例 / 执行用例链接、数字 ID（可选）"
                    onFocus={() => {
                      if (preTestCaseName.trim()) {
                        searchTestCases(preTestCaseName, true);
                      }
                    }}
                    onChange={(e) => {
                      const v = e.target.value;
                      const info = extractTestCaseInfo(v);
                      setPreTestCaseName(v);
                      setPreTestCaseId(info.id);
                      setPreTestCaseDetail("");
                      setPreTestCaseKind(info.kind);
                      if (descError && v.trim()) setDescError("");
                      searchTestCases(v);
                    }}
                    onBlur={() => {
                      window.setTimeout(() => setTestCaseOpen(false), 180);
                    }}
                  />
                  {preTestCaseId || preTestCaseName ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setPreTestCaseId("");
                        setPreTestCaseName("");
                        setPreTestCaseDetail("");
                        setPreTestCaseKind("test_cases");
                        setTestCaseOpen(false);
                      }}
                    >
                      清除
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    disabled={testCaseSearching || !preTestCaseName.trim()}
                    loading={testCaseSearching}
                    onClick={() => searchTestCases(preTestCaseName, true)}
                  >
                    查找
                  </Button>
                  {testCaseOpen ? (
                    <div className="emmc-assignee-drop is-down" role="listbox">
                      {testCaseHits.length ? (
                        testCaseHits.map((tc) => (
                          <button
                            key={tc.id}
                            type="button"
                            className="emmc-assignee-opt"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setPreTestCaseId(String(tc.id));
                              setPreTestCaseName(tc.name);
                              setPreTestCaseDetail(tc.detail || "");
                              setPreTestCaseKind("test_cases");
                              setTestCaseOpen(false);
                            }}
                          >
                            <span className="emmc-assignee-name">
                              {tc.name}
                            </span>
                            <span className="emmc-assignee-mail">
                              #{tc.id}
                            </span>
                          </button>
                        ))
                      ) : (
                        <div className="emmc-assignee-empty">
                          {testCaseSearching
                            ? "搜索中…"
                            : testCaseError
                              ? "搜索服务未就绪，可直接粘贴飞书用例链接或数字 ID 关联"
                              : "未找到匹配测试用例"}
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
                {preTestCaseId ? (
                  <div className="bug-tc-preview">
                    <div className="bug-tc-preview-head">
                      <span>用例步骤与详情</span>
                      <button
                        type="button"
                        className="bug-link-btn"
                        onClick={() => setPreTestCaseDetailOpen((v) => !v)}
                      >
                        {preTestCaseDetailOpen ? "收起" : "展开"}
                      </button>
                    </div>
                    {preTestCaseDetailOpen ? (
                      <div className="bug-tc-preview-body">
                        {preTestCaseDetail ? (
                          preTestCaseDetail
                        ) : (
                          <span className="bug-tc-preview-empty">
                            {testCaseSearching
                              ? "正在加载用例步骤与详情…"
                              : "已关联该用例（暂无更多步骤详情）"}
                          </span>
                        )}
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </div>

              <div className="bug-field">
                <span className="bug-field-label">
                  <span>附带串口日志（可选）</span>
                  {serialInfo.latest ? (
                    <span className="bug-card-sub">
                      最近：{serialInfo.latest.name}（{serialInfo.latest.mtime}）
                    </span>
                  ) : null}
                </span>
                <div className="bug-inline-group">
                  <select
                    className="field"
                    value={serialMode}
                    onChange={(e) =>
                      setSerialMode(
                        e.target.value as "" | "latest" | "capture",
                      )
                    }
                  >
                    <option value="">不附带串口日志</option>
                    <option value="latest" disabled={!serialInfo.latest}>
                      {serialInfo.latest
                        ? `引用最近串口日志（${serialInfo.latest.name}）`
                        : "引用最近串口日志（暂无记录）"}
                    </option>
                    <option value="capture" disabled={!serialInfo.ports.length}>
                      {serialInfo.ports.length
                        ? "分析时抓取指定 COM 口（3 秒）"
                        : "抓取指定 COM 口（未检测到串口）"}
                    </option>
                  </select>
                  {serialMode === "capture" ? (
                    <>
                      <select
                        className="field"
                        value={serialPort}
                        onChange={(e) => setSerialPort(e.target.value)}
                      >
                        {serialInfo.ports.map((p) => (
                          <option key={p} value={p}>
                            {p}
                          </option>
                        ))}
                      </select>
                      <select
                        className="field"
                        style={{ maxWidth: 110 }}
                        value={serialBaud}
                        onChange={(e) => setSerialBaud(Number(e.target.value) || 115200)}
                      >
                        {[115200, 921600, 1500000, 9600, 57600].map((b) => (
                          <option key={b} value={b}>
                            {b}
                          </option>
                        ))}
                      </select>
                    </>
                  ) : null}
                </div>
              </div>

              {!deviceSn || !deviceOnline ? (
                <div className="bug-offline-bar">
                  未检测到在线设备，请先在左侧连接可用的 Android TV 设备
                </div>
              ) : null}

              <div className="bug-footer-row">
                <div className="bug-model-inline">
                  <span className="bug-field-label">分析模型</span>
                  <select
                    className="field bug-model-select"
                    value={selectValue}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === CUSTOM_MODEL_SENTINEL) {
                        setCustomModelMode(true);
                        return;
                      }
                      setCustomModelMode(false);
                      setSelectedModel(val);
                      try {
                        localStorage.setItem("adb.bugModel", val);
                      } catch {}
                    }}
                  >
                    <option value="">CLI 默认模型</option>
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                      </option>
                    ))}
                    <option value={CUSTOM_MODEL_SENTINEL}>
                      自定义模型 ID…
                    </option>
                  </select>
                  {selectValue === CUSTOM_MODEL_SENTINEL ? (
                    <input
                      className="field bug-model-custom"
                      value={selectedModel}
                      placeholder="输入模型 ID"
                      onChange={(e) => {
                        const v = e.target.value;
                        setSelectedModel(v);
                        try {
                          localStorage.setItem("adb.bugModel", v.trim());
                        } catch {}
                      }}
                    />
                  ) : null}
                  <button
                    type="button"
                    className="bug-link-btn"
                    disabled={modelsLoading}
                    onClick={() => refreshCliAndModels(customCliCmd)}
                  >
                    {modelsLoading ? "刷新中…" : "刷新"}
                  </button>
                </div>

                <div className="bug-actions-right">
                  <Button
                    variant="primary"
                    disabled={busy || !deviceSn || !deviceOnline}
                    loading={analyzing}
                    onClick={() => void runSkillCliAnalyze()}
                  >
                    {analyzing
                      ? busySec < 6
                        ? `采集日志中 (${busySec}s)...`
                        : `生成草稿中 (${busySec}s)...`
                      : "AI 采集并生成草稿"}
                  </Button>
                </div>
              </div>
            </div>
          </fieldset>
        ) : (
          <fieldset className="bug-fieldset" disabled={busy}>
            <div className={screenshotUrl ? "bug-review-hero" : ""}>
              <div className="bug-card">
                <div className="bug-card-head">
                  <h4>现场采集摘要</h4>
                  <span className="bug-card-sub">
                    请核对以下全部缺陷字段与附件后再提交
                  </span>
                </div>
                <div className="bug-topbar-meta">
                  <span className="bug-badge">设备：{deviceSn || "—"}</span>
                  <span className="bug-badge is-accent">
                    {draft.bugreportStatus === "running"
                      ? "bugreport.zip 正在后台抓取中…"
                      : draft.attachmentPath
                        ? `附件：${draft.attachmentPath.split(/[\\/]/).pop()}${draft.bugreportSizeMb ? ` (${draft.bugreportSizeMb})` : ""}`
                        : "附件：无"}
                  </span>
                  {draft.hasWindowDump ? (
                    <span className="bug-badge is-ok">已采集 UI 控件树</span>
                  ) : null}
                  {selectedModel ? (
                    <span className="bug-badge">模型：{selectedModel}</span>
                  ) : null}
                </div>
                {draft.outDir ? (
                  <div className="adb-bug-capture-dir">
                    <span className="bug-dir-path" title={draft.outDir}>
                      采集目录：<code>{draft.outDir}</code>
                    </span>
                    <button
                      type="button"
                      className="bug-link-btn"
                      onClick={() => {
                        void api
                          .adbBugOpenDir(draft.outDir)
                          .catch((e) => toast.push(toErrorMessage(e), "err"));
                      }}
                    >
                      打开目录
                    </button>
                  </div>
                ) : null}
                {draft.bugreportStatus === "failed" ? (
                  <div className="bug-badge is-warn">
                    bugreport.zip 抓取失败：{draft.bugreportError || "请检查设备连接或空间"}（已改用 logcat_full.txt）
                  </div>
                ) : null}
              </div>

              {screenshotUrl ? (
                <button
                  type="button"
                  className="bug-shot-box bug-shot-btn"
                  onClick={() => setShotZoomOpen(true)}
                  title="点击放大查看设备截图"
                >
                  <span>当前设备截图（点击放大）</span>
                  <img src={screenshotUrl} alt="当前设备截图" />
                </button>
              ) : null}
            </div>

            <div className="bug-card">
              <div className="bug-card-head">
                <h4>基本信息与人员归属</h4>
                <span className="bug-card-sub">
                  带 * 为必填 · 悬停「AI 依据」可查看理由
                </span>
              </div>

              {(() => {
                const descPh = findPlaceholderItems(draft.description);
                const actualPh = findPlaceholderItems(draft.actualResult);
                const expectedPh = findPlaceholderItems(draft.expectedResult);
                const titlePh = findPlaceholderItems(draft.title);
                const missingItems = [
                  (!draft.title.trim() || titlePh.length > 0) && { id: "bug-field-title", label: "缺陷标题" },
                  !draft.priority && { id: "bug-field-priority", label: "优先级" },
                  !draft.reproducibility.trim() && { id: "bug-field-repro", label: "复现概率" },
                  !draft.assignee.trim() && { id: "bug-field-assignee", label: "经办人" },
                  !draft.reporter.trim() && { id: "bug-field-reporter", label: "问题提出人" },
                  !draft.swVersion.trim() && { id: "bug-field-swver", label: "软件版本" },
                  !draft.importProject.trim() && { id: "bug-field-project", label: "引入项目" },
                  (!draft.actualResult.trim() || actualPh.length > 0) && { id: "bug-field-actual", label: "实际结果" },
                  (!draft.expectedResult.trim() || expectedPh.length > 0) && { id: "bug-field-expected", label: "预期结果" },
                  (!draft.description.trim() || descPh.length > 0) && { id: "bug-field-desc", label: "详细描述" },
                ].filter(Boolean) as Array<{ id: string; label: string }>;
                return missingItems.length ? (
                  <div className="bug-missing-summary" role="alert">
                    <span className="bug-missing-summary-title">
                      待补充/核对（{missingItems.length}）：
                    </span>
                    <div className="bug-missing-chips">
                      {missingItems.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className="bug-missing-chip"
                          onClick={() => {
                            if (m.id === "bug-field-desc" && descPh.length > 0) {
                              jumpToDescPlaceholder(descPh[0].start, descPh[0].end, descPh[0].lineNo);
                            } else {
                              jumpToField(m.id);
                            }
                          }}
                        >
                          {m.label} ↗
                        </button>
                      ))}
                    </div>
                  </div>
                ) : null;
              })()}

              {(() => {
                const titlePh = findPlaceholderItems(draft.title);
                const isMiss = !draft.title.trim() || titlePh.length > 0;
                return (
                  <label id="bug-field-title" className={`bug-field${isMiss ? " is-missing" : ""}`}>
                    <span className="bug-field-label">
                      <span>缺陷标题 *</span>
                      {!draft.title.trim() ? (
                        <span className="bug-missing-pill">待补充</span>
                      ) : titlePh.length > 0 ? (
                        <span className="bug-missing-pill">
                          含 {titlePh.length} 处待补充
                        </span>
                      ) : null}
                    </span>
                    <input
                      className="field"
                      value={draft.title}
                      onChange={(e) =>
                        setDraft((prev) =>
                          prev ? { ...prev, title: e.target.value } : prev,
                        )
                      }
                    />
                  </label>
                );
              })()}

              <div className="bug-grid-2">
                <label id="bug-field-priority" className={`bug-field${!draft.priority ? " is-missing" : ""}`}>
                  <span className="bug-field-label">
                    <span>优先级 *</span>
                    {!draft.priority ? (
                      <span className="bug-missing-pill">待补充</span>
                    ) : null}
                    {draft.priorityReason ? (
                      <span
                        className="bug-reason-pill"
                        tabIndex={0}
                        aria-label={draft.priorityReason}
                      >
                        AI 依据
                        <span className="bug-reason-pop" role="tooltip">
                          {draft.priorityReason}
                        </span>
                      </span>
                    ) : null}
                  </span>
                  <select
                    className="field"
                    value={draft.priority}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              priority: e.target.value as
                                | "P0"
                                | "P1"
                                | "P2"
                                | "P3",
                            }
                          : prev,
                      )
                    }
                  >
                    <option value="P0">P0 · 紧急</option>
                    <option value="P1">P1 · 高</option>
                    <option value="P2">P2 · 中</option>
                    <option value="P3">P3 · 低</option>
                  </select>
                </label>

                <label id="bug-field-repro" className={`bug-field${!draft.reproducibility.trim() ? " is-missing" : ""}`}>
                  <span className="bug-field-label">
                    <span>Reproducibility（复现概率）*</span>
                    {!draft.reproducibility.trim() ? (
                      <span className="bug-missing-pill">待补充</span>
                    ) : null}
                    {draft.reproducibilityReason ? (
                      <span
                        className="bug-reason-pill"
                        tabIndex={0}
                        aria-label={draft.reproducibilityReason}
                      >
                        AI 依据
                        <span className="bug-reason-pop" role="tooltip">
                          {draft.reproducibilityReason}
                        </span>
                      </span>
                    ) : null}
                  </span>
                  <select
                    className="field"
                    value={draft.reproducibility}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev
                          ? { ...prev, reproducibility: e.target.value }
                          : prev,
                      )
                    }
                  >
                    <option value="">请选择 Reproducibility…</option>
                    {REPRODUCIBILITY_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>
                        {opt}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="bug-grid-2">
                <div id="bug-field-assignee" className={`bug-field${!draft.assignee.trim() ? " is-missing" : ""}`}>
                  <span className="bug-field-label">
                    <span>经办人（项目软件工程师）*</span>
                    {!draft.assignee.trim() ? (
                      <span className="bug-missing-pill">待补充</span>
                    ) : draft.assigneeUserKey ? (
                      <em className="emmc-bug-matched">已选定</em>
                    ) : null}
                  </span>
                  <div className="bug-inline-group">
                    <input
                      className="field"
                      value={draft.assignee}
                      placeholder="请搜索并选择项目软件工程师"
                      onFocus={() => {
                        if (draft.assignee.trim()) {
                          searchUsers("assignee", draft.assignee, true);
                        }
                      }}
                      onChange={(e) => {
                        const v = e.target.value;
                        setDraft((prev) =>
                          prev
                            ? { ...prev, assignee: v, assigneeUserKey: "" }
                            : prev,
                        );
                        searchUsers("assignee", v);
                      }}
                      onBlur={() => {
                        window.setTimeout(
                          () =>
                            setUserPickerField((cur) =>
                              cur === "assignee" ? null : cur,
                            ),
                          180,
                        );
                      }}
                    />
                    <Button
                      size="sm"
                      disabled={userSearching || !draft.assignee.trim()}
                      loading={userSearching && userPickerField === "assignee"}
                      onClick={() =>
                        searchUsers("assignee", draft.assignee, true)
                      }
                    >
                      查找
                    </Button>
                    {userPickerField === "assignee" ? (
                      <div className="emmc-assignee-drop is-down" role="listbox">
                        {userHits.length ? (
                          userHits.map((u) => (
                            <button
                              key={u.user_key}
                              type="button"
                              className="emmc-assignee-opt"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                setDraft((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        assignee:
                                          u.name || u.email || u.user_key,
                                        assigneeUserKey: u.user_key,
                                      }
                                    : prev,
                                );
                                setUserPickerField(null);
                              }}
                            >
                              <span className="emmc-assignee-name">
                                {u.name || u.user_key}
                              </span>
                              {u.email ? (
                                <span className="emmc-assignee-mail">
                                  {u.email}
                                </span>
                              ) : null}
                            </button>
                          ))
                        ) : (
                          <div className="emmc-assignee-empty">
                            {userSearching ? "搜索中…" : "未找到匹配成员"}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div id="bug-field-reporter" className={`bug-field${!draft.reporter.trim() ? " is-missing" : ""}`}>
                  <span className="bug-field-label">
                    <span>问题提出人 *</span>
                    {!draft.reporter.trim() ? (
                      <span className="bug-missing-pill">待补充</span>
                    ) : draft.reporterUserKey ? (
                      <em className="emmc-bug-matched">已选定</em>
                    ) : null}
                  </span>
                  <div className="bug-inline-group">
                    <input
                      className="field"
                      value={draft.reporter}
                      placeholder="输入姓名或邮箱搜索"
                      onFocus={() => {
                        if (draft.reporter.trim()) {
                          searchUsers("reporter", draft.reporter, true);
                        }
                      }}
                      onChange={(e) => {
                        const v = e.target.value;
                        setDraft((prev) =>
                          prev
                            ? { ...prev, reporter: v, reporterUserKey: "" }
                            : prev,
                        );
                        searchUsers("reporter", v);
                      }}
                      onBlur={() => {
                        window.setTimeout(
                          () =>
                            setUserPickerField((cur) =>
                              cur === "reporter" ? null : cur,
                            ),
                          180,
                        );
                      }}
                    />
                    <Button
                      size="sm"
                      disabled={userSearching || !draft.reporter.trim()}
                      loading={userSearching && userPickerField === "reporter"}
                      onClick={() =>
                        searchUsers("reporter", draft.reporter, true)
                      }
                    >
                      查找
                    </Button>
                    {userPickerField === "reporter" ? (
                      <div className="emmc-assignee-drop is-down" role="listbox">
                        {userHits.length ? (
                          userHits.map((u) => (
                            <button
                              key={u.user_key}
                              type="button"
                              className="emmc-assignee-opt"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                setDraft((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        reporter:
                                          u.name || u.email || u.user_key,
                                        reporterUserKey: u.user_key,
                                      }
                                    : prev,
                                );
                                setUserPickerField(null);
                              }}
                            >
                              <span className="emmc-assignee-name">
                                {u.name || u.user_key}
                              </span>
                              {u.email ? (
                                <span className="emmc-assignee-mail">
                                  {u.email}
                                </span>
                              ) : null}
                            </button>
                          ))
                        ) : (
                          <div className="emmc-assignee-empty">
                            {userSearching ? "搜索中…" : "未找到匹配成员"}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div id="bug-field-swver" className={`bug-field${!draft.swVersion.trim() ? " is-missing" : ""}`}>
                  <span className="bug-field-label">
                    <span>发现问题软件版本 *</span>
                    {!draft.swVersion.trim() ? (
                      <span className="bug-missing-pill">待补充</span>
                    ) : draft.swVersionId ? (
                      <em className="emmc-bug-matched">已选定</em>
                    ) : null}
                  </span>
                  <div className="bug-inline-group">
                    <input
                      className="field"
                      value={draft.swVersion}
                      placeholder="输入构建号或版本名搜索"
                      onFocus={() => {
                        const kw =
                          draft.swVersion.match(
                            /\b(\d{4,6})\b(?:\s+release-keys)?\s*$/,
                          )?.[1] || draft.swVersion.trim();
                        if (kw) searchVersions(kw, true);
                      }}
                      onChange={(e) => {
                        const v = e.target.value;
                        setDraft((prev) =>
                          prev ? { ...prev, swVersion: v, swVersionId: "" } : prev,
                        );
                        searchVersions(v);
                      }}
                      onBlur={() => {
                        window.setTimeout(() => setVersionOpen(false), 180);
                      }}
                    />
                    <Button
                      size="sm"
                      disabled={versionSearching || !draft.swVersion.trim()}
                      loading={versionSearching}
                      onClick={() => searchVersions(draft.swVersion, true)}
                    >
                      查找
                    </Button>
                    {versionOpen ? (
                      <div className="emmc-assignee-drop is-down" role="listbox">
                        {versionHits.length ? (
                          versionHits.map((v) => (
                            <button
                              key={v.id}
                              type="button"
                              className="emmc-assignee-opt"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                setDraft((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        swVersion: v.name,
                                        swVersionId: v.id,
                                      }
                                    : prev,
                                );
                                setVersionOpen(false);
                                void api
                                  .adbBugProjects({ sw_version: v.name })
                                  .then((pr) => {
                                    const p = pr.project;
                                    const se = pr.software_engineer;
                                    if (p?.name) {
                                      setDraft((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              importProject: p.name,
                                              assignee: se?.name || prev.assignee,
                                              assigneeUserKey:
                                                se?.user_key || prev.assigneeUserKey,
                                            }
                                          : prev,
                                      );
                                    }
                                  })
                                  .catch(() => {});
                              }}
                            >
                              <span className="emmc-assignee-name">
                                {v.name}
                              </span>
                            </button>
                          ))
                        ) : (
                          <div className="emmc-assignee-empty">
                            {versionSearching ? "搜索中…" : "未找到匹配版本"}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>

                <div id="bug-field-project" className={`bug-field${!draft.importProject.trim() ? " is-missing" : ""}`}>
                  <span className="bug-field-label">
                    <span>引入项目（选中自动带出软件工程师）*</span>
                    {!draft.importProject.trim() ? (
                      <span className="bug-missing-pill">待补充</span>
                    ) : null}
                  </span>
                  <div className="bug-inline-group">
                    <input
                      className="field"
                      value={draft.importProject}
                      placeholder="自动匹配或输入项目编号（如 26129）搜索"
                      onFocus={() => {
                        searchProjects(draft.importProject, true);
                      }}
                      onChange={(e) => {
                        const v = e.target.value;
                        setDraft((prev) =>
                          prev ? { ...prev, importProject: v } : prev,
                        );
                        searchProjects(v);
                      }}
                      onBlur={() => {
                        window.setTimeout(() => setProjectOpen(false), 180);
                      }}
                    />
                    <Button
                      size="sm"
                      disabled={projectSearching || (!draft.importProject.trim() && !deviceSn)}
                      loading={projectSearching}
                      onClick={() => searchProjects(draft.importProject, true)}
                    >
                      查找
                    </Button>
                    {projectOpen ? (
                      <div className="emmc-assignee-drop is-down" role="listbox">
                        {projectHits.length ? (
                          projectHits.map((p) => (
                            <button
                              key={p.id}
                              type="button"
                              className="emmc-assignee-opt"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                setDraft((prev) => {
                                  if (!prev) return prev;
                                  const se = p.software_engineer;
                                  return {
                                    ...prev,
                                    importProject: p.name,
                                    ...(se?.name
                                      ? {
                                          assignee: se.name,
                                          assigneeUserKey: se.user_key,
                                        }
                                      : {}),
                                  };
                                });
                                setProjectOpen(false);
                              }}
                            >
                              <span className="emmc-assignee-name">
                                {p.name}
                              </span>
                              {p.software_engineer?.name ? (
                                <span className="emmc-assignee-mail">
                                  FW: {p.software_engineer.name}
                                </span>
                              ) : null}
                            </button>
                          ))
                        ) : (
                          <div className="emmc-assignee-empty">
                            {projectSearching ? "搜索中…" : "未找到匹配项目"}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>

              <div className="bug-field">
                <span className="bug-field-label">
                  <span>关联测试用例（可选）</span>
                  {draft.testCaseId ? (
                    <span className="bug-badge is-ok">
                      {draft.testCaseKind === "using_test_case"
                        ? `已关联执行用例 #${draft.testCaseId}`
                        : `已关联 #${draft.testCaseId}`}
                    </span>
                  ) : null}
                </span>
                <div className="bug-inline-group">
                  <input
                    className="field"
                    value={draft.testCaseName}
                    placeholder="输入用例名称搜索，或直接粘贴飞书用例/执行用例链接或数字 ID"
                    onFocus={() => {
                      if (draft.testCaseName.trim()) {
                        searchTestCases(draft.testCaseName, true);
                      }
                    }}
                    onChange={(e) => {
                      const v = e.target.value;
                      const info = extractTestCaseInfo(v);
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              testCaseName: v,
                              testCaseId: info.id,
                              testCaseKind: info.kind,
                            }
                          : prev,
                      );
                      searchTestCases(v);
                    }}
                    onBlur={() => {
                      window.setTimeout(() => setTestCaseOpen(false), 180);
                    }}
                  />
                  {draft.testCaseId || draft.testCaseName ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                testCaseId: "",
                                testCaseName: "",
                                testCaseKind: "test_cases",
                              }
                            : prev,
                        );
                        setTestCaseOpen(false);
                      }}
                    >
                      清除
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    disabled={testCaseSearching || !draft.testCaseName.trim()}
                    loading={testCaseSearching}
                    onClick={() => searchTestCases(draft.testCaseName, true)}
                  >
                    查找
                  </Button>
                  {testCaseOpen ? (
                    <div className="emmc-assignee-drop is-down" role="listbox">
                      {testCaseHits.length ? (
                        testCaseHits.map((tc) => (
                          <button
                            key={tc.id}
                            type="button"
                            className="emmc-assignee-opt"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setDraft((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      testCaseId: String(tc.id),
                                      testCaseName: tc.name,
                                      testCaseKind: "test_cases",
                                    }
                                  : prev,
                              );
                              setTestCaseOpen(false);
                            }}
                          >
                            <span className="emmc-assignee-name">
                              {tc.name}
                            </span>
                            <span className="emmc-assignee-mail">
                              #{tc.id}
                            </span>
                          </button>
                        ))
                      ) : (
                        <div className="emmc-assignee-empty">
                          {testCaseSearching
                            ? "搜索中…"
                            : testCaseError
                              ? "搜索服务未就绪，可直接粘贴飞书用例链接或数字 ID 关联"
                              : "未找到匹配测试用例"}
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="bug-field">
                <span className="bug-field-label">
                  <span>关联测试计划（优先自动匹配，可选）</span>
                  {draft.testPlanId ? (
                    <span className="bug-badge is-ok">
                      已关联 #{draft.testPlanId}
                    </span>
                  ) : null}
                </span>
                <div className="bug-inline-group">
                  <input
                    className="field"
                    value={draft.testPlanName}
                    placeholder="已按项目/版本自动匹配；也可输入计划名称搜索或粘贴链接/ID"
                    onFocus={() => {
                      if (draft.testPlanName.trim() || draft.importProject.trim() || draft.swVersion.trim()) {
                        searchTestPlans(draft.testPlanName, true);
                      }
                    }}
                    onChange={(e) => {
                      const v = e.target.value;
                      const directId = extractTestPlanId(v);
                      setDraft((prev) =>
                        prev
                          ? {
                              ...prev,
                              testPlanName: v,
                              testPlanId: directId,
                            }
                          : prev,
                      );
                      searchTestPlans(v);
                    }}
                    onBlur={() => {
                      window.setTimeout(() => setTestPlanOpen(false), 180);
                    }}
                  />
                  {draft.testPlanId || draft.testPlanName ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                testPlanId: "",
                                testPlanName: "",
                              }
                            : prev,
                        );
                        setTestPlanOpen(false);
                      }}
                    >
                      清除
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={testPlanSearching || (!draft.importProject.trim() && !draft.swVersion.trim())}
                    loading={testPlanSearching}
                    onClick={() => searchTestPlans("", true, true)}
                  >
                    自动匹配
                  </Button>
                  <Button
                    size="sm"
                    disabled={testPlanSearching || (!draft.testPlanName.trim() && !draft.importProject.trim() && !draft.swVersion.trim())}
                    loading={testPlanSearching}
                    onClick={() => searchTestPlans(draft.testPlanName, true)}
                  >
                    查找
                  </Button>
                  {testPlanOpen ? (
                    <div className="emmc-assignee-drop is-down" role="listbox">
                      {testPlanHits.length ? (
                        testPlanHits.map((tp) => (
                          <button
                            key={tp.id}
                            type="button"
                            className="emmc-assignee-opt"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              setDraft((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      testPlanId: String(tp.id),
                                      testPlanName: tp.name,
                                    }
                                  : prev,
                              );
                              setTestPlanOpen(false);
                            }}
                          >
                            <span className="emmc-assignee-name">
                              {tp.name}
                            </span>
                            <span className="emmc-assignee-mail">
                              #{tp.id}
                            </span>
                          </button>
                        ))
                      ) : (
                        <div className="emmc-assignee-empty">
                          {testPlanSearching
                            ? "搜索中…"
                            : testPlanError
                              ? "搜索测试计划失败，可直接粘贴飞书测试计划链接或数字 ID"
                              : "未找到匹配测试计划"}
                        </div>
                      )}
                    </div>
                  ) : null}
                </div>
              </div>
            </div>

            <div className="bug-card">
              <div className="bug-card-head">
                <h4>现象与复现详情</h4>
              </div>
              {(() => {
                const actualPh = findPlaceholderItems(draft.actualResult);
                const expectedPh = findPlaceholderItems(draft.expectedResult);
                const actualMiss = !draft.actualResult.trim() || actualPh.length > 0;
                const expectedMiss = !draft.expectedResult.trim() || expectedPh.length > 0;
                return (
                  <div className="bug-grid-2">
                    <label id="bug-field-actual" className={`bug-field${actualMiss ? " is-missing" : ""}`}>
                      <span className="bug-field-label">
                        <span>实际结果</span>
                        {!draft.actualResult.trim() ? (
                          <span className="bug-missing-pill">待补充</span>
                        ) : actualPh.length > 0 ? (
                          <span className="bug-missing-pill">
                            含 {actualPh.length} 处待补充
                          </span>
                        ) : null}
                      </span>
                      <input
                        className="field"
                        value={draft.actualResult}
                        onChange={(e) =>
                          setDraft((prev) =>
                            prev ? { ...prev, actualResult: e.target.value } : prev,
                          )
                        }
                      />
                    </label>

                    <label id="bug-field-expected" className={`bug-field${expectedMiss ? " is-missing" : ""}`}>
                      <span className="bug-field-label">
                        <span>预期结果</span>
                        {!draft.expectedResult.trim() ? (
                          <span className="bug-missing-pill">待补充</span>
                        ) : expectedPh.length > 0 ? (
                          <span className="bug-missing-pill">
                            含 {expectedPh.length} 处待补充
                          </span>
                        ) : null}
                      </span>
                      <input
                        className="field"
                        value={draft.expectedResult}
                        onChange={(e) =>
                          setDraft((prev) =>
                            prev
                              ? { ...prev, expectedResult: e.target.value }
                              : prev,
                          )
                        }
                      />
                    </label>
                  </div>
                );
              })()}

              {(() => {
                const descPh = findPlaceholderItems(draft.description);
                const descMiss = !draft.description.trim() || descPh.length > 0;
                return (
                  <div id="bug-field-desc" className={`bug-field${descMiss ? " is-missing" : ""}`}>
                    <span className="bug-field-label">
                      <span>详细描述 &amp; 日志摘要</span>
                      {!draft.description.trim() ? (
                        <span className="bug-missing-pill">待补充</span>
                      ) : descPh.length > 0 ? (
                        <span className="bug-missing-pill">
                          含 {descPh.length} 处待补充
                        </span>
                      ) : null}
                    </span>
                    <textarea
                      ref={draftDescRef}
                      className="field bug-textarea"
                      rows={8}
                      value={draft.description}
                      onChange={(e) =>
                        setDraft((prev) =>
                          prev ? { ...prev, description: e.target.value } : prev,
                        )
                      }
                    />
                    {descPh.length > 0 ? (
                      <div className="bug-placeholder-list">
                        <span className="bug-placeholder-head">
                          检测到 {descPh.length} 处待补充占位（点击跳转到对应行并选中）：
                        </span>
                        {descPh.map((ph, idx) => {
                          const pos = ph.lineText.indexOf(ph.token);
                          const prefix = pos >= 0 ? ph.lineText.slice(0, pos) : ph.lineText;
                          const suffix = pos >= 0 ? ph.lineText.slice(pos + ph.token.length) : "";
                          return (
                            <button
                              key={`${ph.start}-${idx}`}
                              type="button"
                              className="bug-placeholder-item"
                              onClick={() => jumpToDescPlaceholder(ph.start, ph.end, ph.lineNo)}
                            >
                              <span className="bug-placeholder-line">
                                L{ph.lineNo}
                              </span>
                              <span className="bug-placeholder-text">
                                {prefix}
                                <mark className="bug-placeholder-mark">
                                  {ph.token}
                                </mark>
                                {suffix}
                              </span>
                              <span className="bug-placeholder-jump">
                                定位 ↗
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                  </div>
                );
              })()}
            </div>

            <div className="bug-card">
              <div className="bug-card-head">
                <h4>附件与提交确认</h4>
                <span className="bug-card-sub">
                  默认上传 bugreport、全量日志与截图；抓取未完成可先取消勾选
                </span>
              </div>
              <div className="bug-attach-grid">
              {draft.bugreportStatus !== "skipped" ? (
                <label
                  className="bug-check"
                  title={
                    draft.attachmentPath
                      ? draft.attachmentPath.split(/[\\/]/).pop()
                      : "bugreport.zip"
                  }
                >
                  <input
                    type="checkbox"
                    checked={draft.attachBugreport}
                    disabled={draft.bugreportStatus === "failed"}
                    onChange={(e) =>
                      setDraft((prev) =>
                        prev
                          ? { ...prev, attachBugreport: e.target.checked }
                          : prev,
                      )
                    }
                  />
                  <span className="bug-file-info">
                    <code>
                      {draft.attachmentPath
                        ? draft.attachmentPath.split(/[\\/]/).pop()
                        : "bugreport_*.zip"}
                    </code>
                    <span className="bug-file-meta">
                      <span>
                        {draft.bugreportStatus === "running"
                          ? "抓取中，可取消勾选跳过"
                          : draft.bugreportStatus === "failed"
                            ? "抓取失败"
                            : draft.bugreportSizeMb || "已完成"}
                      </span>
                      <em className="bug-file-tag">完整报告</em>
                    </span>
                  </span>
                </label>
              ) : null}
              {draft.dirFiles.map((f) => {
                const kb =
                  f.size_bytes >= 1024 * 1024
                    ? `${(f.size_bytes / (1024 * 1024)).toFixed(1)} MB`
                    : `${Math.max(1, Math.round(f.size_bytes / 1024))} KB`;
                return (
                  <label key={f.path} className="bug-check" title={f.name}>
                    <input
                      type="checkbox"
                      checked={f.checked}
                      onChange={(e) =>
                        setDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                dirFiles: prev.dirFiles.map((it) =>
                                  it.path === f.path
                                    ? { ...it, checked: e.target.checked }
                                    : it,
                                ),
                              }
                            : prev,
                        )
                      }
                    />
                    <span className="bug-file-info">
                      <code>{f.name}</code>
                      <span className="bug-file-meta">
                        <span>{kb}</span>
                        {f.reason ? (
                          <em className="bug-file-tag">{f.reason}</em>
                        ) : null}
                      </span>
                    </span>
                  </label>
                );
              })}
              </div>

              <label className="bug-confirm-box">
                <input
                  type="checkbox"
                  checked={confirmedAll}
                  onChange={(e) => setConfirmedAll(e.target.checked)}
                />
                <span>
                  我已核对以上所有缺陷信息（标题、优先级、经办人、提出人、软件版本、描述与附件），确认提交到飞书项目
                </span>
              </label>

              {!deviceSn || !deviceOnline ? (
                <div className="bug-offline-bar">
                  未检测到在线设备，请先在左侧连接可用的 Android TV 设备
                </div>
              ) : null}

              <div className="bug-footer-row">
                <div className="bug-actions-right">
                  <Button
                    disabled={busy}
                    onClick={() => {
                      setDraft(null);
                      setConfirmedAll(false);
                    }}
                  >
                    返回重新分析
                  </Button>
                  <Button
                    variant="primary"
                    disabled={
                      busy ||
                      (draft.attachBugreport && draft.bugreportStatus === "running")
                    }
                    loading={submitting}
                    onClick={() => void submitToFeishu()}
                  >
                    {submitting
                      ? `正在提单 (${busySec}s)...`
                      : draft.attachBugreport && draft.bugreportStatus === "running"
                        ? "等待 bugreport 抓取完成…"
                        : "确认提 Bug"}
                  </Button>
                </div>
              </div>
            </div>
          </fieldset>
        )}
      </div>

      <Modal
        open={settingsOpen}
        size="md"
        onClose={() => setSettingsOpen(false)}
        title="提 Bug 设置"
        footer={
          <Button variant="primary" onClick={() => setSettingsOpen(false)}>
            完成
          </Button>
        }
      >
        <div className="bug-settings-body">
          <label className="bug-field">
            <span className="bug-field-label">
              <span>AI 分析方式</span>
            </span>
            <select
              className="field"
              value={aiSource}
              onChange={(e) => {
                const v = e.target.value as "auto" | "cli" | "cloud";
                setAiSource(v);
                try {
                  localStorage.setItem("adb.bugAiSource", v);
                } catch {}
              }}
            >
              <option value="auto">
                智能选择（优先本地，不可用时自动切换云端）
              </option>
              <option value="cli">仅使用本地 AI</option>
              <option value="cloud">仅使用云端 AI</option>
            </select>
          </label>

          <div className="bug-field">
            <span className="bug-field-label">
              <span>Agent CLI 命令或完整路径（留空自动探测 agy）</span>
            </span>
            <div className="bug-inline-group">
              <input
                className="field"
                value={customCliCmd}
                placeholder="如 agy 或 C:\...\agy.exe"
                onChange={(e) => {
                  const v = e.target.value;
                  setCustomCliCmd(v);
                  try {
                    localStorage.setItem("adb.bugCliCmd", v.trim());
                  } catch {}
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    refreshCliAndModels(customCliCmd);
                  }
                }}
              />
              <Button
                size="sm"
                disabled={cliChecking}
                loading={cliChecking}
                onClick={() => refreshCliAndModels(customCliCmd)}
              >
                检测
              </Button>
            </div>
            {cliStatus?.cli_path ? (
              <span className="bug-card-sub">
                当前生效：<code>{cliStatus.cli_path}</code>
              </span>
            ) : null}
          </div>

          <label className="bug-check">
            <input
              type="checkbox"
              checked={skipBugreport}
              onChange={(e) => {
                const checked = e.target.checked;
                setSkipBugreport(checked);
                try {
                  localStorage.setItem("adb.bugSkipReport", checked ? "1" : "0");
                } catch {}
              }}
            />
            <span>
              跳过完整 <code>adb bugreport</code>（默认关闭，以随缺陷上传{" "}
              <code>bugreport.zip</code>）
            </span>
          </label>

          <div className="bug-cli-guide">
            <div className="bug-cli-guide-head">
              <strong>
                {cliStatus?.cli_available
                  ? "本地 Agent CLI 已就绪"
                  : "本地 CLI 一键安装与登录指引"}
              </strong>
              <span>
                {cliStatus?.cli_available
                  ? "分析时将优先使用本地 CLI，支持直接传入设备截图识图并切换模型"
                  : "未安装时会自动使用云端 AI；如需使用本地 CLI 识图与全部模型，可点击下方一键安装"}
              </span>
            </div>
            <div className="bug-cli-guide-actions">
              <Button
                size="sm"
                variant="primary"
                disabled={cliInstalling}
                loading={cliInstalling}
                onClick={() => void installAgyCli()}
              >
                {cliInstalling
                  ? "正在下载安装 agy…"
                  : cliStatus?.cli_available
                    ? "重新安装 / 更新 agy CLI"
                    : "一键安装 agy CLI"}
              </Button>
              <Button
                size="sm"
                disabled={!cliStatus?.cli_available}
                onClick={() => void openCliLoginTerminal()}
              >
                打开终端登录 agy
              </Button>
              <Button size="sm" onClick={copyInstallCmd}>
                复制安装命令
              </Button>
            </div>
            <ol className="bug-cli-guide-steps">
              <li>
                <strong>安装 CLI</strong>：点击上方「一键安装 agy CLI」，或在 PowerShell 运行：
                <div className="bug-cli-cmd-box">
                  <code>irm https://antigravity.google/cli/install.ps1 | iex</code>
                </div>
                （默认安装到 <code>%LOCALAPPDATA%\agy\bin\agy.exe</code> 并自动加入 <code>PATH</code>）
              </li>
              <li>
                <strong>登录认证</strong>：点击上方「打开终端登录 agy」（或在终端运行 <code>agy</code>），按提示打开浏览器完成 Google 账号登录。
              </li>
              <li>
                <strong>校验可用性</strong>：终端可执行 <code>agy --version</code> 与 <code>agy models</code>；回到本弹窗点击「检测」即可生效。
              </li>
            </ol>
          </div>
        </div>
      </Modal>
      <Modal
        open={shotZoomOpen && Boolean(screenshotUrl)}
        size="lg"
        onClose={() => setShotZoomOpen(false)}
        title="当前设备截图预览"
        footer={
          <Button variant="primary" onClick={() => setShotZoomOpen(false)}>
            关闭
          </Button>
        }
      >
        <div className="bug-shot-zoom-wrap">
          {screenshotUrl ? (
            <img src={screenshotUrl} alt="当前设备截图放大预览" />
          ) : null}
        </div>
      </Modal>
    </div>
  );
}
