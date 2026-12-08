import { useEffect, useMemo, useRef, useState } from "react";
import { toErrorMessage } from "../errors";
import { api } from "../api/client";
import { reportActivity } from "../activity";
import { useDialog } from "../components/dialog";
import { useStatusNotify, useToast } from "../components/toast";
import Modal from "../components/Modal";
import { useStickyLogScroll } from "../hooks/useStickyLogScroll";
import { Button, EmptyState } from "../ui";

type Props = {
  deviceSn: string;
  browseOnly?: boolean;
  /** 设备当前是否在线；断开后禁止启动测试 */
  deviceOnline?: boolean;
  /** 当前页且该会话在前台时才拉步骤和报告 */
  active?: boolean;
  /** 测试运行状态变化（供父级拦截关闭标签等） */
  onRunningChange?: (running: boolean) => void;
  /** 已有测试记录（启动过任务或已有日志）时通知外层，避免断连遮挡结果 */
  onTestedChange?: (tested: boolean) => void;
};

type Step = { id: string; label: string };
type TimeUnit = "minutes" | "hours";
type LogLevelFilter = "all" | "warn" | "error";

function classifyLogLine(line: string): string {
  if (/\bERROR\b/.test(line)) {
    return "is-error";
  }
  if (/\bWARNING\b/.test(line)) {
    return "is-warn";
  }
  if (/\bDEBUG\b/.test(line)) {
    return "is-debug";
  }
  // INFO 行仅在明确表示失败或存在非零失败次数时标红
  if (
    /→\s*Fail\b|任务完成:\s*Fail\b|判定失败|异常重启|(?<!\d)失败\s*(?:[:：]\s*[1-9]\d*|[1-9]\d*)|失败次数[^|\n]*=\s*[1-9]\d*|failed\s+[1-9]\d*/i.test(
      line,
    )
  ) {
    return "is-error";
  }
  if (/收到停止请求|提前结束|跳过|任务已停止/.test(line)) {
    return "is-warn";
  }
  if (
    /→\s*Pass\b|任务完成:\s*Pass\b|开机正常|测试通过|已达设定|已到达最大运行时长|已达设定时长|已达设定次数/.test(
      line,
    )
  ) {
    return "is-highlight";
  }
  if (/──\s*(?:开始|结束)|测试完成/.test(line)) {
    return "is-section";
  }
  return "";
}

function formatConvertedTime(val: number): string {
  if (!Number.isFinite(val) || val < 0) return "";
  const rounded = Math.round(val * 100) / 100;
  return String(rounded);
}

function convertTimeInput(raw: string, from: TimeUnit, to: TimeUnit): string {
  if (from === to) return raw;
  const n = Number.parseFloat(raw.trim());
  if (!Number.isFinite(n) || n < 0) return raw;
  const next = from === "minutes" ? n / 60 : n * 60;
  return formatConvertedTime(next);
}

type HeaderDraft = {
  flow_no: string;
  import_project: string;
  internal_model: string;
  emmc_brand: string;
  emmc_capacity_gb: string;
  read_speed_mbs: string;
  write_speed_mbs: string;
  emmc_model: string;
  sw_test_userdebug: string;
  emmc_spec: string;
  gota_version: string;
  tester: string;
  test_time: string;
  remarks: string;
  ab_upgrade: boolean;
};

const EMPTY_HEADER: HeaderDraft = {
  flow_no: "",
  import_project: "",
  internal_model: "",
  emmc_brand: "",
  emmc_capacity_gb: "",
  read_speed_mbs: "",
  write_speed_mbs: "",
  emmc_model: "",
  sw_test_userdebug: "",
  emmc_spec: "",
  gota_version: "",
  tester: "",
  test_time: "",
  remarks: "",
  ab_upgrade: true,
};

function headerAbOn(
  header: Record<string, string | boolean> | undefined,
): boolean | null {
  if (!header || header.ab_upgrade === undefined || header.ab_upgrade === "") {
    return null;
  }
  const v = header.ab_upgrade;
  if (v === false || v === "false" || v === "0") return false;
  if (v === true || v === "true" || v === "1") return true;
  return Boolean(v);
}

function shortPath(p: string, max = 48): string {
  const s = (p || "").trim();
  if (!s) return "";
  if (s.length <= max) return s;
  return `…${s.slice(-(max - 1))}`;
}

export default function EmmcPanel({
  deviceSn,
  browseOnly,
  deviceOnline = true,
  active = true,
  onRunningChange,
  onTestedChange,
}: Props) {
  const [steps, setSteps] = useState<Step[]>([]);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [flowNo, setFlowNo] = useState(() => {
    try {
      return localStorage.getItem("emmc.lastFlowNo") || "";
    } catch {
      return "";
    }
  });
  const [importProject, setImportProject] = useState("");
  const [swVersion, setSwVersion] = useState("");
  const [jobId, setJobId] = useState("");
  const [logs, setLogs] = useState<string[]>([]);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  runningRef.current = running;
  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [reportPath, setReportPath] = useState("");
  const setStatus = useStatusNotify();
  const toast = useToast();
  const dialog = useDialog();

  const [loopNum, setLoopNum] = useState("1000");
  const [stressMode, setStressMode] = useState<"count" | "minutes">("count");
  const [stressMinutes, setStressMinutes] = useState("60");
  const [stressUnit, setStressUnit] = useState<TimeUnit>("minutes");
  const [iozoneMb, setIozoneMb] = useState("100");
  const [iozoneWriteMin, setIozoneWriteMin] = useState("100");
  const [iozoneReadMin, setIozoneReadMin] = useState("100");
  const [rebootMode, setRebootMode] = useState<"hours" | "count">("hours");
  const [rebootHours, setRebootHours] = useState("1");
  const [rebootUnit, setRebootUnit] = useState<TimeUnit>("hours");
  const [rebootCount, setRebootCount] = useState("10");
  const [bootTimeoutSec, setBootTimeoutSec] = useState("600");
  const [rpmbMin, setRpmbMin] = useState("720");
  const [rpmbUnit, setRpmbUnit] = useState<TimeUnit>("minutes");
  const [otaMode, setOtaMode] = useState<"count" | "minutes">("count");
  const [otaCount, setOtaCount] = useState("500");
  const [otaRetry, setOtaRetry] = useState("3");
  const [otaMaxRun, setOtaMaxRun] = useState("1440");
  const [otaMaxRunUnit, setOtaMaxRunUnit] = useState<TimeUnit>("minutes");
  const [otaTimeout, setOtaTimeout] = useState("10");
  const [otaInterval, setOtaInterval] = useState("10");
  const [otaPath, setOtaPath] = useState("");
  const [stopOnFail, setStopOnFail] = useState(false);
  const [abUpgrade, setAbUpgrade] = useState(true);
  const [headerOpen, setHeaderOpen] = useState(false);
  const [headerBusy, setHeaderBusy] = useState(false);
  const [headerStartPending, setHeaderStartPending] = useState(false);
  const [startLoginOpen, setStartLoginOpen] = useState(false);
  const [headerErr, setHeaderErr] = useState("");
  const [headerDraft, setHeaderDraft] = useState<HeaderDraft>(EMPTY_HEADER);
  const [feishuBusy, setFeishuBusy] = useState(false);
  const [feishuReportUrl, setFeishuReportUrl] = useState("");
  const [feishuUserName, setFeishuUserName] = useState("");
  const [feishuUserOpenId, setFeishuUserOpenId] = useState("");
  const [feishuMsg, setFeishuMsg] = useState("");
  const [oaLoggedIn, setOaLoggedIn] = useState(false);
  const [oaUserName, setOaUserName] = useState("");
  const [oaBusy, setOaBusy] = useState(false);
  const [agentStatus, setAgentStatus] = useState<{
    installed: boolean;
    state: string;
    current_round?: number;
    target_count?: number;
    success_rounds?: number;
    fail_rounds?: number;
    anomaly_count?: number;
    can_self_reboot?: boolean;
    ip?: string;
    adb_tcp_port?: string;
    last_boot_reason?: string;
    stop_reason?: string;
  } | null>(null);
  const feishuLoginCancelRef = useRef(false);
  const feishuPopupRef = useRef<Window | null>(null);
  const [stepResults, setStepResults] = useState<Record<string, string>>({});
  const [bugBusyStep, setBugBusyStep] = useState("");
  const [bugSubmitSec, setBugSubmitSec] = useState(0);

  useEffect(() => {
    if (!bugBusyStep) {
      setBugSubmitSec(0);
      return;
    }
    setBugSubmitSec(0);
    const timer = window.setInterval(() => {
      setBugSubmitSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [bugBusyStep]);
  const [bugAssignee, setBugAssignee] = useState(() => {
    try {
      const saved = localStorage.getItem("emmc.bugAssignee") || "";
      return !saved || saved === "张但红" ? "张旦红" : saved;
    } catch {
      return "张旦红";
    }
  });
  const [userHits, setUserHits] = useState<
    Array<{ user_key: string; name: string; name_en?: string; email?: string }>
  >([]);
  const [userPickerField, setUserPickerField] = useState<
    "assignee" | "reporter" | null
  >(null);
  const [userSearching, setUserSearching] = useState(false);
  const userSearchTimerRef = useRef<number | null>(null);
  const userSearchCacheRef = useRef<
    Map<
      string,
      Array<{ user_key: string; name: string; name_en?: string; email?: string }>
    >
  >(new Map());
  const [versionHits, setVersionHits] = useState<
    Array<{ id: string; name: string }>
  >([]);
  const [versionOpen, setVersionOpen] = useState(false);
  const [versionSearching, setVersionSearching] = useState(false);
  const versionSearchTimerRef = useRef<number | null>(null);
  const versionSearchCacheRef = useRef<
    Map<string, Array<{ id: string; name: string }>>
  >(new Map());
  const [bugDraft, setBugDraft] = useState<{
    step: string;
    stepLabel: string;
    title: string;
    priority: "P0" | "P1" | "P2" | "P3";
    assignee: string;
    assigneeUserKey: string;
    reporter: string;
    reporterUserKey: string;
    expectedResult: string;
    actualResult: string;
    description: string;
    importProject: string;
    flowNo: string;
    swVersion: string;
    swVersionId: string;
  } | null>(null);
  const [bugCreated, setBugCreated] = useState<
    Record<string, { id?: string | number | null; url?: string }>
  >({});
  const [stepProgress, setStepProgress] = useState<
    Record<string, { current: number; total: number; text: string }>
  >({});
  const [backendStressStats, setBackendStressStats] = useState<{
    writePass: number;
    readPass: number;
    checkPass: number;
    writeFail: number;
    readFail: number;
    checkFail: number;
  } | null>(null);
  const [currentStep, setCurrentStep] = useState("");
  const [stepsDone, setStepsDone] = useState(0);
  const [stepsTotal, setStepsTotal] = useState(0);
  const [logLevelFilter, setLogLevelFilter] = useState<LogLevelFilter>("all");
  const [logQuery, setLogQuery] = useState("");
  const logCursorRef = useRef(0);
  const logLines = useMemo(() => {
    const out: string[] = [];
    let suppressIozoneExtraRound = false;
    let iozoneRateSeen = false;
    for (const line of logs) {
      if (/第\s*[23]\s*次\s*iozone读写速度测试正在进行/.test(line)) {
        suppressIozoneExtraRound = true;
        continue;
      }
      if (suppressIozoneExtraRound) {
        if (
          line.includes("平均测试结果:") ||
          line.includes("测试结果:") ||
          line.includes("结果已写入") ||
          line.includes("测试日志图片:")
        ) {
          suppressIozoneExtraRound = false;
        } else {
          continue;
        }
      }
      if (/INFO\s+\{'write_rate':/.test(line)) {
        if (iozoneRateSeen) continue;
        iozoneRateSeen = true;
        continue;
      }
      out.push(
        line
          .replace(/第\s*1\s*次\s*iozone读写速度测试正在进行/, "iozone读写速度测试正在进行")
          .replace("INFO 平均测试结果:", "INFO 测试结果:")
          .replace(/平均\s*write_rate/g, "write_rate"),
      );
    }
    return out;
  }, [logs]);
  const logCounts = useMemo(() => {
    let errors = 0;
    let warns = 0;
    for (const line of logLines) {
      const cls = classifyLogLine(line);
      if (cls === "is-error") errors += 1;
      else if (cls === "is-warn") warns += 1;
    }
    return { errors, warns };
  }, [logLines]);
  const filteredLogLines = useMemo(() => {
    const q = logQuery.trim().toLowerCase();
    return logLines.filter((line) => {
      if (logLevelFilter !== "all") {
        const cls = classifyLogLine(line);
        if (logLevelFilter === "error" && cls !== "is-error") return false;
        if (logLevelFilter === "warn" && cls !== "is-error" && cls !== "is-warn") {
          return false;
        }
      }
      if (q && !line.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [logLines, logLevelFilter, logQuery]);
  const classifiedLogLines = useMemo(
    () =>
      filteredLogLines.map((line) => ({
        line,
        cls: classifyLogLine(line),
      })),
    [filteredLogLines],
  );
  const logText = useMemo(() => filteredLogLines.join("\n"), [filteredLogLines]);
  const logScroll = useStickyLogScroll(logText);

  const snOk = Boolean(deviceSn) && !browseOnly && deviceOnline;
  const editLocked = !snOk || running || starting || stopping;
  const on = useMemo(
    () => ({
      stress: Boolean(selected.stress),
      iozone: Boolean(selected.iozone),
      reboot: Boolean(selected.reboot),
      rpmb: Boolean(selected.rpmb),
      ota: Boolean(selected.ota),
    }),
    [selected],
  );
  const pickedCount = useMemo(
    () => steps.filter((s) => selected[s.id]).length,
    [steps, selected],
  );
  const stressStats = useMemo(() => {
    if (backendStressStats) return backendStressStats;
    let writePass = 0;
    let readPass = 0;
    let checkPass = 0;
    let writeFail = 0;
    let readFail = 0;
    let checkFail = 0;
    let fromSummary = false;
    for (const line of logs) {
      const summary = line.match(
        /成功次数\s+write=(\d+)\s+read=(\d+)\s+check=(\d+)\s*\|\s*失败次数\s+write=(\d+)\s+read=(\d+)\s+check=(\d+)/,
      );
      if (summary) {
        writePass = Number(summary[1]);
        readPass = Number(summary[2]);
        checkPass = Number(summary[3]);
        writeFail = Number(summary[4]);
        readFail = Number(summary[5]);
        checkFail = Number(summary[6]);
        fromSummary = true;
        continue;
      }
      if (fromSummary) continue;
      if (line.includes("DEBUG write successful")) writePass += 1;
      else if (line.includes("ERROR write fail")) writeFail += 1;
      else if (line.includes("DEBUG read successful")) readPass += 1;
      else if (line.includes("ERROR read fail")) readFail += 1;
      else if (line.includes("DEBUG check successful")) checkPass += 1;
      else if (line.includes("ERROR check fail")) checkFail += 1;
    }
    return { writePass, readPass, checkPass, writeFail, readFail, checkFail };
  }, [backendStressStats, logs]);

  const stepsLoadedRef = useRef(false);

  useEffect(() => {
    if (!active || stepsLoadedRef.current) return;
    let cancelled = false;
    void api
      .emmcSteps()
      .then((r) => {
        if (cancelled) return;
        stepsLoadedRef.current = true;
        setSteps((prev) => (prev.length ? prev : r.steps));
        setSelected((prev) => {
          if (Object.keys(prev).length) return prev;
          const init: Record<string, boolean> = {};
          for (const s of r.steps) init[s.id] = s.id !== "ota";
          return init;
        });
      })
      .catch((e: unknown) => {
        if (!cancelled) setStatus(`加载 eMMC 步骤失败：${toErrorMessage(e)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [active, setStatus]);

  const reportLoadedRef = useRef("");

  useEffect(() => {
    const fk = flowNo.trim() || "_default";
    try {
      const raw = localStorage.getItem(`emmc.bugCreated.${fk}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          setBugCreated(parsed);
          return;
        }
      }
    } catch {}
    setBugCreated({});
  }, [flowNo]);

  useEffect(() => {
    if (!active) return;
    const flow = flowNo.trim();
    if (!flow || reportLoadedRef.current === flow) return;
    let cancelled = false;
    void api
      .emmcReport(flow)
      .then((r) => {
        if (cancelled) return;
        reportLoadedRef.current = flow;
        setReportPath(r.path || "");
        setImportProject(String(r.header?.import_project || ""));
        setFeishuReportUrl(r.feishu_report_url || "");
        const ab = headerAbOn(r.header);
        if (ab != null) setAbUpgrade(ab);
      })
      .catch(() => {
        /* 报告尚未创建时保持上次/默认 */
      });
    return () => {
      cancelled = true;
    };
  }, [active, flowNo]);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void api
      .emmcFeishuConfig(flowNo.trim())
      .then((cfg) => {
        if (cancelled) return;
        setFeishuUserName(cfg.user_name || "");
        setFeishuUserOpenId(cfg.user_open_id || "");
        if (flowNo.trim() && cfg.flow_report_url) {
          setFeishuReportUrl(cfg.flow_report_url);
        }
      })
      .catch(() => {
        /* 飞书配置查询失败时保持未登录展示 */
      });
    void api
      .emmcTideOaStatus()
      .then((oa) => {
        if (cancelled) return;
        setOaLoggedIn(Boolean(oa.logged_in));
        setOaUserName(oa.user_name || oa.email || "");
      })
      .catch(() => {
        /* Tide OA 状态查询失败时保持未登录展示 */
      });
    return () => {
      cancelled = true;
    };
  }, [active]);

  useEffect(() => {
    if (!jobId || !running) return;
    let cancelled = false;
    let timer: number | null = null;
    let inFlight = false;
    const schedule = () => {
      if (cancelled) return;
      const delay = document.hidden ? 5000 : !active ? 4000 : 1000;
      timer = window.setTimeout(() => {
        void pollOnce();
      }, delay);
    };
    const pollOnce = async () => {
      if (cancelled || inFlight) return;
      inFlight = true;
      try {
        const r = await api.emmcStatus(jobId, logCursorRef.current);
        if (cancelled) return;
        const incoming = r.logs || [];
        if (typeof r.log_cursor === "number") {
          logCursorRef.current = r.log_cursor;
          if (incoming.length > 0) {
            setLogs((prev) => {
              const merged = prev.concat(incoming);
              return merged.length > 600 ? merged.slice(-600) : merged;
            });
          }
        } else {
          setLogs((prev) =>
            prev.length === incoming.length &&
            prev[0] === incoming[0] &&
            prev[prev.length - 1] === incoming[incoming.length - 1]
              ? prev
              : incoming,
          );
        }
        setRunning(r.running);
        if (!r.running) {
          setStopping(false);
        }
        if (r.report_path) {
          setReportPath((prev) => (prev === r.report_path ? prev : r.report_path));
        }
        if (r.step_results) {
          const next = r.step_results;
          setStepResults((prev) => {
            const keys = Object.keys(next);
            if (
              keys.length === Object.keys(prev).length &&
              keys.every((k) => prev[k] === next[k])
            ) {
              return prev;
            }
            return { ...next };
          });
        }
        if (r.step_progress) {
          const next = r.step_progress;
          setStepProgress((prev) => {
            const keys = Object.keys(next);
            if (
              keys.length === Object.keys(prev).length &&
              keys.every(
                (k) =>
                  prev[k]?.current === next[k]?.current &&
                  prev[k]?.total === next[k]?.total &&
                  prev[k]?.text === next[k]?.text,
              )
            ) {
              return prev;
            }
            return { ...next };
          });
        }
        if (r.stress_stats) {
          const s = r.stress_stats;
          const nextStats = {
            writePass: Number(s.write_pass) || 0,
            readPass: Number(s.read_pass) || 0,
            checkPass: Number(s.check_pass) || 0,
            writeFail: Number(s.write_fail) || 0,
            readFail: Number(s.read_fail) || 0,
            checkFail: Number(s.check_fail) || 0,
          };
          setBackendStressStats((prev) =>
            prev &&
            prev.writePass === nextStats.writePass &&
            prev.readPass === nextStats.readPass &&
            prev.checkPass === nextStats.checkPass &&
            prev.writeFail === nextStats.writeFail &&
            prev.readFail === nextStats.readFail &&
            prev.checkFail === nextStats.checkFail
              ? prev
              : nextStats,
          );
        }
        setCurrentStep(r.current_step || "");
        setStepsDone(Number(r.steps_done) || 0);
        setStepsTotal(Number(r.steps_total) || 0);
        if (!r.running) {
          const rp = r.report_path || "";
          setStatus(
            r.error
              ? r.error
              : r.ok
                ? `完成 Pass · ${shortPath(rp, 40)}`
                : `完成 Fail · ${shortPath(rp, 40)}`,
          );
        }
      } catch {
        /* ignore poll */
      } finally {
        inFlight = false;
        schedule();
      }
    };
    schedule();
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [jobId, running, active]);

  const onRunningChangeRef = useRef(onRunningChange);
  onRunningChangeRef.current = onRunningChange;

  useEffect(() => {
    onRunningChangeRef.current?.(running || starting);
    return () => onRunningChangeRef.current?.(false);
  }, [running, starting]);

  const onTestedChangeRef = useRef(onTestedChange);
  onTestedChangeRef.current = onTestedChange;
  const hasTested = Boolean(jobId) || logs.length > 0;

  useEffect(() => {
    onTestedChangeRef.current?.(hasTested);
    return () => onTestedChangeRef.current?.(false);
  }, [hasTested]);

  useEffect(() => {
    const id = `emmc:${deviceSn || "none"}`;
    const snOkLocal = Boolean(deviceSn) && !browseOnly && deviceOnline;
    if (running && snOkLocal) {
      const short =
        deviceSn.length <= 18 ? deviceSn : `${deviceSn.slice(0, 17)}…`;
      reportActivity(id, true, `eMMC测试 ${short}`);
    } else {
      reportActivity(id, false);
    }
    return () => reportActivity(id, false);
  }, [running, deviceSn, browseOnly, deviceOnline]);

  function parsePosInt(raw: string, label: string): number {
    const n = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} 必须为正整数`);
    return n;
  }

  function parseNonNegInt(raw: string, label: string): number {
    const n = Number.parseInt(raw.trim(), 10);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${label} 必须为非负整数`);
    return n;
  }

  function parsePosFloat(raw: string, label: string): number {
    const n = Number.parseFloat(raw.trim());
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${label} 必须为正数`);
    return n;
  }

  function renderUnitToggle(
    unit: TimeUnit,
    onSwitch: (next: TimeUnit) => void,
    ariaLabel: string,
  ) {
    return (
      <div className="emmc-unit-toggle" role="group" aria-label={ariaLabel}>
        <button
          type="button"
          className={`emmc-unit-btn${unit === "minutes" ? " is-active" : ""}`}
          disabled={editLocked}
          onClick={() => {
            if (unit !== "minutes") onSwitch("minutes");
          }}
        >
          分钟
        </button>
        <button
          type="button"
          className={`emmc-unit-btn${unit === "hours" ? " is-active" : ""}`}
          disabled={editLocked}
          onClick={() => {
            if (unit !== "hours") onSwitch("hours");
          }}
        >
          小时
        </button>
      </div>
    );
  }

  function setAll(checked: boolean) {
    const next: Record<string, boolean> = {};
    for (const s of steps) next[s.id] = checked;
    setSelected(next);
  }

  async function openAny(path: string) {
    const trimmed = path.trim();
    if (!trimmed) {
      setStatus("路径为空");
      return;
    }
    if (/^https?:\/\//i.test(trimmed)) {
      window.open(trimmed, "_blank", "noopener,noreferrer");
      setStatus(`已在浏览器打开 ${shortPath(trimmed)}`);
      return;
    }
    try {
      if (window.toolbox?.openPath) {
        const res = await window.toolbox.openPath(trimmed);
        if (res.ok) {
          setStatus(res.message || `已打开 ${shortPath(trimmed)}`);
          return;
        }
        const msg = res.message || "打开目录失败";
        setStatus(`打开路径失败：${msg}`);
        toast.push(`打开路径失败：${msg}`, "err");
        return;
      }
      const r = await api.openPath(trimmed);
      setStatus(r.message || `已打开 ${shortPath(trimmed)}`);
    } catch (e) {
      const msg = `打开路径失败：${toErrorMessage(e)}`;
      setStatus(msg);
      toast.push(msg, "err");
    }
  }

  async function openReportsDir() {
    try {
      const r = await api.emmcDirs();
      await openAny(r.reports_dir);
    } catch (e) {
      const msg = `打开本地报告目录失败：${toErrorMessage(e)}`;
      setStatus(msg);
      toast.push(msg, "err");
    }
  }

  async function openOnlineReport() {
    const url = feishuReportUrl.trim();
    if (!url) return;
    await openAny(url);
  }

  async function copyFlowLocalToFeishu() {
    const flow = flowNo.trim();
    if (!flow || !reportPath) return;
    if (!feishuUserOpenId) {
      setStatus("请先扫码登录飞书，再复制本地报告到飞书");
      void loginFeishuQr();
      return;
    }
    setFeishuBusy(true);
    setStatus(`正在将流程 ${flow} 的本地报告复制到飞书...`);
    try {
      const r = await api.emmcCopyFlowLocalToFeishu(flow);
      if (r.url) setFeishuReportUrl(r.url);
      const msg = r.url
        ? `已将流程 ${flow} 本地报告复制到飞书：${r.url}`
        : `已将流程 ${flow} 本地报告复制到飞书`;
      setStatus(msg);
      setFeishuMsg(msg);
    } catch (err) {
      setStatus(`复制本地报告到飞书失败：${toErrorMessage(err)}`);
    } finally {
      setFeishuBusy(false);
    }
  }

  async function openLogsDir() {
    try {
      const r = await api.emmcDirs(flowNo.trim() || undefined);
      await openAny(r.logs_dir);
    } catch (e) {
      const msg = `打开日志目录失败：${toErrorMessage(e)}`;
      setStatus(msg);
      toast.push(msg, "err");
    }
  }

  async function openHeaderEditor(forStart = false, testerOverride = "") {
    const flow = flowNo.trim();
    setHeaderStartPending(forStart);
    setHeaderErr("");
    setHeaderBusy(true);
    try {
      let h: Record<string, string | boolean> = {};
      if (flow) {
        try {
          const r = await api.emmcReport(flow);
          setReportPath(r.path);
          h = r.header || {};
        } catch {
          /* 流程尚未建表时用空表头 */
        }
      }
      setHeaderDraft({
        flow_no: flow,
        import_project: String(h.import_project || ""),
        internal_model: String(h.internal_model || ""),
        emmc_brand: String(h.emmc_brand || ""),
        emmc_capacity_gb: String(h.emmc_capacity_gb || ""),
        read_speed_mbs: String(h.read_speed_mbs || ""),
        write_speed_mbs: String(h.write_speed_mbs || ""),
        emmc_model: String(h.emmc_model || ""),
        sw_test_userdebug: String(h.sw_test_userdebug || ""),
        emmc_spec: String(h.emmc_spec || ""),
        gota_version: String(h.gota_version || ""),
        tester: String(testerOverride || h.tester || feishuUserName || ""),
        test_time:
          String(h.test_time || "") ||
          new Date().toISOString().slice(0, 19).replace("T", " "),
        remarks: String(h.remarks || ""),
        ab_upgrade: h.ab_upgrade !== false,
      });
      const ab = headerAbOn(h);
      if (ab != null) setAbUpgrade(ab);
      setHeaderOpen(true);
      if (oaLoggedIn && flow && !String(h.import_project || "").trim()) {
        void pullHeaderFromOa(flow);
      }
    } catch (e) {
      setStatus(`读取报告表头失败：${toErrorMessage(e)}`);
    } finally {
      setHeaderBusy(false);
    }
  }

  async function saveHeader() {
    const flow = headerDraft.flow_no.trim();
    const project = headerDraft.import_project.trim();
    if (!flow) {
      const msg = "请填写流程号（必填）";
      setHeaderErr(msg);
      toast.push(msg, "warn");
      return;
    }
    if (!project) {
      const msg = "请填写「导入项目」（必填）";
      setHeaderErr(msg);
      toast.push(msg, "warn");
      return;
    }
    setHeaderErr("");
    setHeaderBusy(true);
    const shouldStart = headerStartPending;
    if (shouldStart) {
      setHeaderOpen(false);
      setHeaderStartPending(false);
      setStarting(true);
      setStatus("正在保存报告头部并开始测试...");
      toast.push("正在开始测试，请稍候...", "info");
    }
    try {
      const { flow_no: _omit, ...metaFields } = headerDraft;
      const r = await api.emmcSaveReportHeader({
        flow_no: flow,
        ...metaFields,
      });
      setFlowNo(flow);
      setImportProject(project);
      try {
        localStorage.setItem("emmc.lastFlowNo", flow);
      } catch {
        /* ignore */
      }
      reportLoadedRef.current = flow;
      setReportPath(r.path);
      setHeaderOpen(false);
      setHeaderStartPending(false);
      setAbUpgrade(Boolean(headerDraft.ab_upgrade));
      setStatus(shouldStart ? "报告头部已保存，正在启动测试..." : r.message);
      setLogs((prev) => [...prev, `INFO ${r.message}`]);
      if (shouldStart) {
        await executeStart(flow, Boolean(headerDraft.ab_upgrade));
      }
    } catch (e) {
      const msg = `保存报告表头失败：${toErrorMessage(e)}`;
      setHeaderErr(msg);
      setStatus(msg);
      toast.push(msg, "err");
      if (shouldStart) {
        setStarting(false);
        setHeaderStartPending(true);
        setHeaderOpen(true);
      }
    } finally {
      setHeaderBusy(false);
    }
  }

  function cancelFeishuLogin() {
    feishuLoginCancelRef.current = true;
    try {
      if (feishuPopupRef.current && !feishuPopupRef.current.closed) {
        feishuPopupRef.current.close();
      }
    } catch {
      /* ignore */
    }
    void window.toolbox?.closeOAuthWindow?.();
    feishuPopupRef.current = null;
    setFeishuBusy(false);
  }

  async function loginFeishuQr(): Promise<string | null> {
    feishuLoginCancelRef.current = false;
    setFeishuBusy(true);
    setFeishuMsg("");
    try {
      await api.emmcSaveFeishuConfig({
        flow_no: flowNo.trim() || "1",
        report_url: feishuReportUrl.trim() || undefined,
        notify_enabled: true,
      });
      const r = await api.emmcFeishuOAuthUrl();
      if (feishuLoginCancelRef.current) return null;
      setFeishuMsg(`请在弹出的飞书页面扫码确认（回调地址：${r.redirect_uri}）`);
      let electronWinClosed = false;
      let popup: Window | null = null;
      if (window.toolbox?.openOAuthWindow) {
        void window.toolbox
          .openOAuthWindow({
            url: r.url,
            title: "飞书扫码登录",
            callbackPrefix: r.redirect_uri,
          })
          .then(() => {
            electronWinClosed = true;
          });
      } else {
        popup = window.open(r.url, "_blank", "width=520,height=700");
        feishuPopupRef.current = popup;
      }
      for (let i = 0; i < 120; i += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        if (feishuLoginCancelRef.current) return null;
        const popupClosed = electronWinClosed || Boolean(popup && popup.closed);
        if (i % 3 === 2 || popupClosed) {
          const cfg = await api.emmcFeishuConfig(flowNo.trim() || "1");
          if (feishuLoginCancelRef.current) return null;
          if (cfg.user_logged_in) {
            const name = cfg.user_name || cfg.user_open_id || "";
            setFeishuUserName(cfg.user_name || "");
            setFeishuUserOpenId(cfg.user_open_id || "");
            const okMsg = `飞书已登录：${name}`;
            setFeishuMsg(okMsg);
            setStatus(okMsg);
            return name;
          }
          if (popupClosed) {
            setFeishuMsg("已取消飞书扫码登录");
            setStatus("已取消飞书扫码登录");
            return null;
          }
        }
      }
      setFeishuMsg("飞书登录等待超时，请重试");
      return null;
    } catch (e) {
      setFeishuMsg(toErrorMessage(e));
      return null;
    } finally {
      feishuPopupRef.current = null;
      setFeishuBusy(false);
    }
  }

  async function logoutFeishu() {
    setFeishuBusy(true);
    try {
      await api.emmcFeishuLogout(flowNo.trim() || "1");
      setFeishuUserName("");
      setFeishuUserOpenId("");
      setFeishuMsg("已退出当前飞书账号");
    } catch (e) {
      setFeishuMsg(toErrorMessage(e));
    } finally {
      setFeishuBusy(false);
    }
  }

  async function loginTideOa(): Promise<boolean> {
    if (!window.toolbox?.tideOaLogin) {
      toast.push("请在桌面端客户端中使用 Tide OA 自动扫码登录", "warn");
      return false;
    }
    setOaBusy(true);
    setStatus("请在弹出的 Tide OA 窗口完成飞书扫码登录...");
    try {
      const res = await window.toolbox.tideOaLogin();
      if (!res?.ok || !res.token) {
        setStatus(res?.message || "已取消 Tide OA 登录");
        return false;
      }
      const saved = await api.emmcTideOaSaveToken(res.token, res.wsid || "2");
      const ok = Boolean(saved.logged_in);
      setOaLoggedIn(ok);
      const name = saved.user_name || saved.email || "已登录";
      setOaUserName(name);
      const okMsg = `Tide OA 已登录：${name}`;
      setStatus(okMsg);
      toast.push(okMsg, "ok");
      return ok;
    } catch (e) {
      const msg = `Tide OA 登录失败：${toErrorMessage(e)}`;
      setStatus(msg);
      toast.push(msg, "err");
      return false;
    } finally {
      setOaBusy(false);
    }
  }

  async function logoutTideOa() {
    setOaBusy(true);
    try {
      await api.emmcTideOaLogout();
      setOaLoggedIn(false);
      setOaUserName("");
      setStatus("已退出 Tide OA 登录");
    } catch (e) {
      setStatus(`退出 Tide OA 失败：${toErrorMessage(e)}`);
    } finally {
      setOaBusy(false);
    }
  }

  useEffect(() => {
    if (!snOk) {
      setAgentStatus(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const r = await api.emmcAgentStatus(deviceSn);
        if (cancelled) return;
        if (!runningRef.current && r.installed && r.state !== "IDLE") {
          const resetRes = await api.emmcAgentReset(deviceSn);
          if (!cancelled && resetRes.status) {
            setAgentStatus(resetRes.status as typeof agentStatus);
            return;
          }
        }
        setAgentStatus(r);
      } catch {
        /* ignore */
      }
    })();
    if (!active) {
      return () => {
        cancelled = true;
      };
    }
    const timer = window.setInterval(() => {
      if (!runningRef.current && !document.hidden) {
        void refreshAgentStatus(true);
      }
    }, 10000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [active, snOk, deviceSn]);

  async function refreshAgentStatus(silent = false) {
    if (!snOk) return;
    try {
      const r = await api.emmcAgentStatus(deviceSn);
      if (!runningRef.current && r.installed && r.state === "RUNNING") {
        const resetRes = await api.emmcAgentReset(deviceSn);
        if (resetRes.status) {
          const st = resetRes.status as typeof agentStatus;
          setAgentStatus((prev) =>
            prev &&
            st &&
            prev.installed === st.installed &&
            prev.state === st.state &&
            prev.current_round === st.current_round
              ? prev
              : st,
          );
          return;
        }
      }
      setAgentStatus((prev) =>
        prev &&
        prev.installed === r.installed &&
        prev.state === r.state &&
        prev.current_round === r.current_round
          ? prev
          : r,
      );
    } catch (e) {
      if (!silent) toast.push(`查询设备端 Agent 失败：${toErrorMessage(e)}`, "err");
    }
  }

  useEffect(() => {
    if (
      headerOpen &&
      oaLoggedIn &&
      headerDraft.flow_no.trim() &&
      !headerDraft.import_project.trim() &&
      !oaBusy
    ) {
      void pullHeaderFromOa(headerDraft.flow_no, true);
    }
  }, [headerOpen, oaLoggedIn]);

  async function pullHeaderFromOa(flowRaw?: string, forceOaReady = false) {
    const flow = (flowRaw ?? headerDraft.flow_no).trim();
    if (!flow) {
      toast.push("请先填写流程号", "warn");
      return;
    }
    if (!oaLoggedIn && !forceOaReady) {
      const ok = await loginTideOa();
      if (!ok) return;
    }
    setOaBusy(true);
    setHeaderErr("");
    try {
      const r = await api.emmcTideOaFetchFlow(flow);
      const h = r.header || {};
      const filledCount = Object.values(h).filter((v) => String(v || "").trim()).length;
      setHeaderDraft((prev) => ({
        ...prev,
        import_project: h.import_project || prev.import_project,
        internal_model: h.internal_model || prev.internal_model,
        emmc_brand: h.emmc_brand || prev.emmc_brand,
        emmc_capacity_gb: h.emmc_capacity_gb || prev.emmc_capacity_gb,
        read_speed_mbs: h.read_speed_mbs || prev.read_speed_mbs,
        write_speed_mbs: h.write_speed_mbs || prev.write_speed_mbs,
        emmc_model: h.emmc_model || prev.emmc_model,
        sw_test_userdebug: h.sw_test_userdebug || prev.sw_test_userdebug,
        emmc_spec: h.emmc_spec || prev.emmc_spec,
        gota_version: h.gota_version || prev.gota_version,
      }));
      if (filledCount > 0) {
        toast.push(`已从 Tide OA 自动填充 ${filledCount} 个字段`, "ok");
      } else {
        toast.push("已查到 Tide OA 流程，但未匹配到可填充字段", "warn");
      }
    } catch (e) {
      const msg = `从 Tide OA 拉取失败：${toErrorMessage(e)}`;
      setHeaderErr(msg);
      toast.push(msg, "err");
    } finally {
      setOaBusy(false);
    }
  }

  async function start() {
    if (!snOk) return;
    const picked = steps.filter((s) => selected[s.id]).map((s) => s.id);
    if (!picked.length) {
      toast.push("请至少选择一项测试", "warn");
      return;
    }
    try {
      const cfg = await api.emmcFeishuConfig(flowNo.trim() || "1");
      if (cfg.user_logged_in) {
        setFeishuUserName(cfg.user_name || "");
        setFeishuUserOpenId(cfg.user_open_id || "");
        await openHeaderEditor(true, cfg.user_name || "");
        return;
      }
    } catch {
      /* 飞书配置查询失败时照常弹登录提示 */
    }
    setFeishuMsg("");
    setStartLoginOpen(true);
  }

  async function executeStart(flowOverride?: string, abOverride?: boolean) {
    if (!snOk) return;
    const picked = steps.filter((s) => selected[s.id]).map((s) => s.id);
    if (!picked.length) {
      setStatus("请至少选择一项");
      return;
    }
    const flow = (flowOverride ?? flowNo).trim() || "1";
    let abOn = abOverride ?? abUpgrade;
    if (abOverride === undefined) {
      try {
        const info = await api.emmcReport(flow);
        const ab = headerAbOn(info.header);
        if (ab != null) {
          abOn = ab;
          setAbUpgrade(ab);
        }
      } catch {
        /* 报告尚未创建时沿用本页已知的 A/B 状态 */
      }
    }
    if (picked.includes("ota") && !abOn) {
      const onlyOta = picked.every((id) => id === "ota");
      if (onlyOta) {
        const msg =
          "当前报告未勾选 A/B 升级，OTA 不会执行。请在「填写报告头部」勾选 A/B 升级，或再勾选其他测试项。";
        setStatus("无法启动：未勾选 A/B 升级");
        await dialog.alert({ title: "无法开始", message: msg });
        return;
      }
      const go = await dialog.confirm({
        title: "将跳过 OTA",
        message:
          "当前报告未勾选 A/B 升级，OTA 测试将被跳过。是否继续执行其余测试项？",
        confirmLabel: "继续",
        cancelLabel: "取消",
      });
      if (!go) {
        setStatus("已取消启动");
        return;
      }
    }
    setStarting(true);
    setStatus("启动中…");
    try {
      const params: {
        loop_num?: number;
        stress_max_run_minutes?: number | null;
        iozone_file_size_mb?: number;
        samsung_emmc?: boolean;
        iozone_write_min_mbs?: number;
        iozone_read_min_mbs?: number;
        reboot_run_hours?: number | null;
        reboot_boot_timeout_sec?: number;
        reboot_count?: number | null;
        rpmb_run_minutes?: number;
        ota_upgrade_count?: number;
        ota_file_path?: string | null;
        ota_retry_limit?: number;
        ota_max_run_minutes?: number;
        ota_timeout_minutes?: number;
        ota_round_interval_minutes?: number;
      } = {};
      if (on.stress) {
        if (stressMode === "minutes") {
          const val = parsePosFloat(stressMinutes, "读写压力时长");
          params.stress_max_run_minutes =
            stressUnit === "hours" ? val * 60 : val;
          params.loop_num = 0;
        } else {
          params.loop_num = parsePosInt(loopNum, "循环次数");
          params.stress_max_run_minutes = 0;
        }
      }
      if (on.iozone) {
        params.iozone_file_size_mb = parsePosInt(iozoneMb, "iozone 文件大小");
        params.samsung_emmc = false;
        params.iozone_write_min_mbs = parsePosFloat(
          iozoneWriteMin,
          "写入达标 MB/s",
        );
        params.iozone_read_min_mbs = parsePosFloat(
          iozoneReadMin,
          "读取达标 MB/s",
        );
      }
      if (on.reboot) {
        params.reboot_boot_timeout_sec = parsePosInt(
          bootTimeoutSec,
          "开机超时",
        );
        if (rebootMode === "count") {
          params.reboot_count = parsePosInt(rebootCount, "reboot 次数");
          params.reboot_run_hours = null;
        } else {
          const val = parsePosFloat(rebootHours, "reboot 时长");
          params.reboot_run_hours =
            rebootUnit === "minutes" ? val / 60 : val;
          params.reboot_count = 0;
        }
      }
      if (on.rpmb) {
        const val = parsePosFloat(rpmbMin, "RPMB 时长");
        params.rpmb_run_minutes = rpmbUnit === "hours" ? val * 60 : val;
      }
      if (on.ota && abOn) {
        const otaFile = otaPath.trim();
        if (!otaFile) {
          setStatus("OTA 路径不能为空，请选择升级包");
          return;
        }
        if (otaMode === "count") {
          params.ota_upgrade_count = parsePosInt(otaCount, "OTA 轮数");
          params.ota_max_run_minutes = 0;
        } else {
          params.ota_upgrade_count = 0;
          const maxVal = parsePosFloat(otaMaxRun, "最大运行");
          params.ota_max_run_minutes = Math.max(
            1,
            Math.round(otaMaxRunUnit === "hours" ? maxVal * 60 : maxVal),
          );
        }
        params.ota_retry_limit = parseNonNegInt(otaRetry, "每轮重试");
        params.ota_timeout_minutes = parsePosInt(otaTimeout, "单轮超时");
        params.ota_round_interval_minutes = parseNonNegInt(
          otaInterval,
          "轮次间隔",
        );
        params.ota_file_path = otaFile;
      }
      const sendSteps = abOn ? picked : picked.filter((id) => id !== "ota");
      if (!on.reboot && agentStatus?.installed && agentStatus.state !== "IDLE") {
        void api
          .emmcAgentReset(deviceSn)
          .then((res) => {
            if (res.status) setAgentStatus(res.status as typeof agentStatus);
          })
          .catch(() => {});
      }
      runningRef.current = true;
      const r = await api.emmcStart(
        deviceSn,
        sendSteps,
        flow,
        params,
        stopOnFail,
      );
      setJobId(r.job_id);
      setStopping(false);
      setRunning(true);
      logCursorRef.current = 0;
      setLogs([]);
      setStepResults({});
      setBugCreated({});
      setStepProgress({});
      setBackendStressStats(null);
      setCurrentStep(sendSteps[0] || "");
      setStepsDone(0);
      setStepsTotal(sendSteps.length);
      setReportPath(r.report_path || "");
      if (r.feishu_report_url) {
        setFeishuReportUrl(r.feishu_report_url);
        toast.push(
          `已复制飞书在线报告，后续结果将自动写入：${r.feishu_report_url}`,
          "ok",
        );
      } else if (r.feishu_report_warn) {
        toast.push(`飞书模板复制失败（将继续本地测试）：${r.feishu_report_warn}`, "warn");
      }
      setStatus(
        r.report_path
          ? `任务 ${r.job_id} 运行中 · ${shortPath(r.report_path, 36)}`
          : `任务 ${r.job_id} 运行中…`,
      );
    } catch (e) {
      const msg = toErrorMessage(e);
      setStatus(msg.startsWith("无法") ? msg : `无法启动：${msg}`);
      await dialog.alert({ title: "无法开始", message: msg });
    } finally {
      setStarting(false);
    }
  }

  async function stop() {
    if (!jobId || stopping) return;
    setStopping(true);
    setStatus("正在停止 eMMC 测试...");
    try {
      await api.emmcStop(jobId);
      setStatus("已请求停止 eMMC 测试，等待当前步骤退出...");
    } catch (e) {
      setStopping(false);
      setStatus(`停止 eMMC 测试失败：${toErrorMessage(e)}`);
    }
  }

  const currentLabel =
    steps.find((s) => s.id === currentStep)?.label || currentStep || "";
  const pipelineDone = running
    ? stepsDone
    : Object.values(stepResults).filter((v) => v === "Pass" || v === "Fail")
        .length;
  const pipelineTotal = running
    ? stepsTotal || pickedCount
    : pickedCount || stepsTotal;

  function searchBugVersions(kw: string, immediate = false) {
    if (versionSearchTimerRef.current != null) {
      window.clearTimeout(versionSearchTimerRef.current);
      versionSearchTimerRef.current = null;
    }
    const q = kw.trim();
    if (!q) {
      setVersionHits([]);
      setVersionOpen(false);
      return;
    }
    const cacheKey = q.toLowerCase();
    const cached = versionSearchCacheRef.current.get(cacheKey);
    if (cached) {
      setVersionHits(cached);
      setVersionOpen(true);
      return;
    }
    const run = async () => {
      setVersionSearching(true);
      setVersionOpen(true);
      try {
        const r = await api.emmcBugVersions(q);
        const list = r.versions || [];
        versionSearchCacheRef.current.set(cacheKey, list);
        setVersionHits(list);
      } catch {
        setVersionHits([]);
      } finally {
        setVersionSearching(false);
      }
    };
    if (immediate) {
      void run();
    } else {
      versionSearchTimerRef.current = window.setTimeout(() => void run(), 250);
    }
  }

  function searchBugUsers(
    field: "assignee" | "reporter",
    kw: string,
    immediate = false,
  ) {
    if (userSearchTimerRef.current != null) {
      window.clearTimeout(userSearchTimerRef.current);
      userSearchTimerRef.current = null;
    }
    const q = kw.trim();
    if (!q) {
      setUserHits([]);
      setUserPickerField(null);
      return;
    }
    const cacheKey = q.toLowerCase();
    const cached = userSearchCacheRef.current.get(cacheKey);
    if (cached) {
      setUserHits(cached);
      setUserPickerField(field);
      return;
    }
    const run = async () => {
      setUserSearching(true);
      setUserPickerField(field);
      try {
        const r = await api.emmcBugUsers(q);
        const list = r.users || [];
        userSearchCacheRef.current.set(cacheKey, list);
        setUserHits(list);
      } catch {
        setUserHits([]);
      } finally {
        setUserSearching(false);
      }
    };
    if (immediate) {
      void run();
    } else {
      userSearchTimerRef.current = window.setTimeout(() => void run(), 250);
    }
  }

  const PRIORITY_VALUE_MAP: Record<string, string> = {
    P0: "option_1",
    P1: "option_2",
    P2: "option_3",
    P3: "ckzn_hjzp",
  };

  function openBugModal(step: Step, itemProgress: string) {
    if (bugBusyStep) return;
    const projectName = importProject.trim();
    const flowText = flowNo.trim();
    const titlePrefix = projectName
      ? `[eMMC][${projectName}]`
      : flowText
        ? `[eMMC][流程${flowText}]`
        : "[eMMC]";

    // 过滤掉本地路径等噪音行，提取关键报错/结果行
    const cleanLogs = logLines
      .map((l) => l.trim())
      .filter(
        (l) =>
          l &&
          !l.includes("结果已写入 ") &&
          !l.includes("测试日志图片:") &&
          !l.includes("测试报告已更新:") &&
          !l.includes("日志已保存:") &&
          !l.includes("INFO 测试报告:"),
      );
    const errorLines = cleanLogs
      .filter((l) =>
        /(?:error|fail|exception|timeout|超时|失败|异常|低于|crash)/i.test(l),
      )
      .slice(-8);

    let summaryReason = `测试失败（Fail${itemProgress ? `，${itemProgress}` : ""}）`;
    let stepConfigDesc = "";
    let expectedDesc = `${step.label} 全部轮次执行通过（Pass），无报错或异常。`;
    let actualDesc = `${step.label} 判定 Fail${itemProgress ? `（进度 ${itemProgress}）` : ""}。`;

    if (step.id === "iozone") {
      const resultLine = [...cleanLogs]
        .reverse()
        .find((l) => l.includes("测试结果:"));
      const writeVal = resultLine?.match(/'write_rate':\s*'([^']+)'/)?.[1];
      const readVal = resultLine?.match(/'read_rate':\s*'([^']+)'/)?.[1];
      const rewriteVal = resultLine?.match(/'rewrite_rate':\s*'([^']+)'/)?.[1];
      const randWriteVal = resultLine?.match(/'randomwrite_rate':\s*'([^']+)'/)?.[1];
      const wMin = iozoneWriteMin.trim() || "100";
      const rMin = iozoneReadMin.trim() || "100";
      stepConfigDesc = `文件大小 ${iozoneMb || "100"}MB，判定阈值：write >= ${wMin} MB/S，read >= ${rMin} MB/S`;
      expectedDesc = `iozone 顺序写 >= ${wMin} MB/S、顺序读 >= ${rMin} MB/S，判定 Pass。`;
      if (writeVal || readVal) {
        summaryReason = `write=${writeVal || "-"} / read=${readVal || "-"} 不达标（阈值 ${wMin}/${rMin} MB/S）`;
        actualDesc = `iozone 实测速度不达标：write_rate=${writeVal || "-"}，read_rate=${readVal || "-"}，rewrite_rate=${rewriteVal || "-"}，randomwrite_rate=${randWriteVal || "-"}（要求 >= ${wMin}/${rMin} MB/S），判定 Fail。`;
      }
    } else if (step.id === "stress") {
      stepConfigDesc =
        stressMode === "count"
          ? `循环次数 ${loopNum || "1000"} 次`
          : `运行时长 ${stressMinutes || "60"} ${stressUnit === "hours" ? "小时" : "分钟"}`;
      const wf = stressStats.writeFail;
      const rf = stressStats.readFail;
      const cf = stressStats.checkFail;
      expectedDesc = `循环压力读写（${stepConfigDesc}）全程无 write/read/check 错误，判定 Pass。`;
      if (wf + rf + cf > 0) {
        summaryReason = `压测出现校验/读写失败（writeFail=${wf}, readFail=${rf}, checkFail=${cf}）`;
        actualDesc = `循环压力读写出现异常：writeFail=${wf}、readFail=${rf}、checkFail=${cf}（writePass=${stressStats.writePass}, readPass=${stressStats.readPass}, checkPass=${stressStats.checkPass}），判定 Fail。`;
      }
    } else if (step.id === "reboot") {
      stepConfigDesc =
        rebootMode === "count"
          ? `重启次数 ${rebootCount || "10"} 次，启动超时 ${bootTimeoutSec || "600"}s`
          : `重启时长 ${rebootHours || "1"} ${rebootUnit === "hours" ? "小时" : "分钟"}，启动超时 ${bootTimeoutSec || "600"}s`;
      expectedDesc = `设备在每次重启后于 ${bootTimeoutSec || "600"}s 内正常启动并恢复 ADB 连接，无卡死或异常重启。`;
      summaryReason = `重启压测过程中出现启动超时或异常掉线`;
      actualDesc = `Reboot 测试失败${itemProgress ? `（${itemProgress}）` : ""}，存在启动超时、无法进入系统或设备离线异常。`;
    } else if (step.id === "rpmb") {
      stepConfigDesc = `运行时长 ${rpmbMin || "720"} ${rpmbUnit === "hours" ? "小时" : "分钟"}`;
      expectedDesc = `RPMB 测试（${stepConfigDesc}）持续运行无报错退出，判定 Pass。`;
      summaryReason = `RPMB 测试中途异常退出或校验失败`;
      actualDesc = `RPMB 测试未通过${itemProgress ? `（${itemProgress}）` : ""}，测试中途退出或出现错误。`;
    } else if (step.id === "ota") {
      stepConfigDesc =
        otaMode === "count"
          ? `升级次数 ${otaCount || "500"} 次`
          : `最大时长 ${otaMaxRun || "1440"} ${otaMaxRunUnit === "hours" ? "小时" : "分钟"}`;
      expectedDesc = `OTA 升级压测（${stepConfigDesc}）每次升级后正常启动进入系统，无升级失败或卡死。`;
      summaryReason = `OTA 升级压测过程中出现升级失败或重启异常`;
      actualDesc = `OTA 升级压测判定 Fail${itemProgress ? `（${itemProgress}）` : ""}，详见附件日志。`;
    }

    const title = `${titlePrefix} ${step.label}失败：${summaryReason}`;
    const defaultReporter = feishuUserName.trim();
    const swVer = swVersion.trim();
    const descLines = [
      "【问题概述】",
      `${step.label} 测试不通过：${summaryReason}`,
      "",
      "【复现/测试步骤】",
      `1. 连接待测设备（SN: ${deviceSn || "未知"}），打开工具箱 eMMC 自动化测试。`,
      `2. 勾选并执行「${step.label}」${stepConfigDesc ? `（${stepConfigDesc}）` : ""}。`,
      "3. 观察测试结果与日志判定。",
      "",
      "【实际结果】",
      actualDesc,
      ...(errorLines.length ? ["关键日志摘录：", ...errorLines.map((l) => `  ${l}`)] : []),
      "",
      "【预期结果】",
      expectedDesc,
      "",
      "【环境与关联信息】",
      `- 引入项目：${projectName || "未指定"}${flowText ? `（OA 流程号：${flowText}）` : ""}`,
      swVer ? `- 软件版本：${swVer}` : "",
      `- 设备 SN：${deviceSn || "未知"}`,
      defaultReporter ? `- 问题提出人：${defaultReporter}` : "",
      feishuReportUrl ? `- 飞书测试报告：${feishuReportUrl}` : "",
      "- 完整日志：请查看本缺陷附件中的 .log 文件",
    ].filter((x) => x !== "");

    setUserPickerField(null);
    setVersionOpen(false);
    const defaultAssignee = bugAssignee.trim() || "张旦红";
    setBugDraft({
      step: step.id,
      stepLabel: step.label,
      title,
      priority: "P1",
      assignee: defaultAssignee,
      assigneeUserKey: "",
      reporter: defaultReporter,
      reporterUserKey: "",
      expectedResult: expectedDesc,
      actualResult: actualDesc,
      description: descLines.join("\n"),
      importProject: projectName,
      flowNo: flowText,
      swVersion: swVer,
      swVersionId: "",
    });
    // 异步从设备读取 ro.build.display.id 更新版本展示与描述
    if (deviceSn && !swVer) {
      void api
        .emmcSystemVersion(deviceSn)
        .then((res) => {
          const ver = (res.system_version || "").trim();
          if (!ver) return;
          setSwVersion(ver);
          setBugDraft((prev) => {
            if (!prev || prev.swVersion) return prev;
            const nextDesc = prev.description.includes("- 软件版本：")
              ? prev.description
              : prev.description.replace(
                  /(- 引入项目：[^\n]*)/,
                  `$1\n- 软件版本：${ver}`,
                );
            return { ...prev, swVersion: ver, description: nextDesc };
          });
          // 用构建号预热飞书版本搜索
          const m = ver.match(/\b(\d{4,6})\b(?:\s+release-keys)?\s*$/);
          const vq = m ? m[1] : ver;
          if (vq && !versionSearchCacheRef.current.has(vq.toLowerCase())) {
            void api
              .emmcBugVersions(vq)
              .then((vr) => {
                const list = vr.versions || [];
                versionSearchCacheRef.current.set(vq.toLowerCase(), list);
                const proj = projectName.toLowerCase();
                const best =
                  (proj &&
                    list.find((x) => x.name.toLowerCase().includes(proj))) ||
                  list[0];
                if (best) {
                  setBugDraft((prev) =>
                    prev && !prev.swVersionId
                      ? { ...prev, swVersion: best.name, swVersionId: best.id }
                      : prev,
                  );
                }
              })
              .catch(() => {});
          }
        })
        .catch(() => {});
    }
    // 预热经办人缓存，点击输入框即可秒开候选
    if (!userSearchCacheRef.current.has(defaultAssignee.toLowerCase())) {
      void api
        .emmcBugUsers(defaultAssignee)
        .then((r) => {
          userSearchCacheRef.current.set(
            defaultAssignee.toLowerCase(),
            r.users || [],
          );
        })
        .catch(() => {});
    }
  }

  async function submitBugDraft() {
    if (!bugDraft || bugBusyStep) return;
    const draft = bugDraft;
    if (!draft.title.trim()) {
      toast.push("缺陷标题不能为空", "err");
      return;
    }
    const assigneeVal = draft.assignee.trim() || "张旦红";
    setBugAssignee(assigneeVal);
    try {
      localStorage.setItem("emmc.bugAssignee", assigneeVal);
    } catch {}

    setUserPickerField(null);
    setVersionOpen(false);
    setBugBusyStep(draft.step);
    setStatus(`正在为 ${draft.stepLabel} 创建飞书项目缺陷…`);
    try {
      const r = await api.emmcCreateBug({
        step: draft.step,
        title: draft.title.trim(),
        description: draft.description,
        device_id: deviceSn || "",
        flow_no: draft.flowNo,
        import_project: draft.importProject,
        expected_result: draft.expectedResult.trim(),
        actual_result: draft.actualResult.trim(),
        env_info: draft.swVersion.trim() ? `软件版本: ${draft.swVersion.trim()}` : "",
        sw_version: draft.swVersion.trim(),
        sw_version_id: draft.swVersionId,
        assignee: assigneeVal,
        assignee_user_key: draft.assigneeUserKey,
        reporter_name: draft.reporter.trim(),
        reporter_user_key: draft.reporterUserKey,
        priority: draft.priority,
        priority_value: PRIORITY_VALUE_MAP[draft.priority] || "option_2",
      });
      setBugCreated((prev) => {
        const next = {
          ...prev,
          [draft.step]: { id: r.work_item_id, url: r.issue_url },
        };
        const fk = draft.flowNo.trim() || flowNo.trim() || "_default";
        try {
          localStorage.setItem(`emmc.bugCreated.${fk}`, JSON.stringify(next));
        } catch {}
        return next;
      });
      const idText = r.work_item_id ? ` #${r.work_item_id}` : "";
      const syncText = r.report_written ? "，已写入本地与在线报告" : "";
      const okMsg = `已在飞书项目创建缺陷${idText}${syncText}`;
      setStatus(okMsg);
      toast.push(okMsg, "ok");
      setBugDraft(null);
    } catch (e) {
      const errMsg = `创建飞书项目缺陷失败：${e instanceof Error ? e.message : String(e)}`;
      setStatus(errMsg);
      toast.push(errMsg, "err");
    } finally {
      setBugBusyStep("");
    }
  }

  return (
    <div className="tool-panel emmc-panel">
      <div className="emmc-layout">
        <aside className="emmc-side">
          <div className="emmc-card emmc-control-card">
            <div className="emmc-run-bar">
              <span
                className={`shell-live-dot${running ? "" : " off"}`}
                title={running ? "运行中" : "未运行"}
              />
              {feishuUserOpenId ? (
                <button
                  type="button"
                  className="emmc-login-pill is-logged"
                  disabled={feishuBusy || running}
                  onClick={() => {
                    void (async () => {
                      const ok = await dialog.confirm({
                        title: "退出飞书登录",
                        message: "确定退出当前飞书账号吗？",
                        detail: feishuUserName || feishuUserOpenId,
                        note: "退出后将无法自动生成飞书在线报告与发送飞书通知。",
                        confirmLabel: "退出登录",
                        cancelLabel: "取消",
                        danger: true,
                      });
                      if (ok) void logoutFeishu();
                    })();
                  }}
                  title="已登录飞书，点击退出登录"
                >
                  飞书已登录：{feishuUserName || feishuUserOpenId}
                </button>
              ) : (
                <button
                  type="button"
                  className="emmc-login-pill is-unlogged"
                  disabled={feishuBusy || running}
                  onClick={() => void loginFeishuQr()}
                  title="点击扫码登录飞书"
                >
                  {feishuBusy ? "飞书登录中…" : "飞书未登录 · 点击登录"}
                </button>
              )}
              {oaLoggedIn ? (
                <button
                  type="button"
                  className="emmc-login-pill is-logged"
                  disabled={oaBusy || running}
                  onClick={() => {
                    void (async () => {
                      const ok = await dialog.confirm({
                        title: "退出 Tide OA 登录",
                        message: "确定退出当前 Tide OA 登录吗？",
                        detail: oaUserName || "已就绪",
                        note: "退出后将无法从 Tide OA 自动拉取流程报告头部信息。",
                        confirmLabel: "退出登录",
                        cancelLabel: "取消",
                        danger: true,
                      });
                      if (ok) void logoutTideOa();
                    })();
                  }}
                  title="已登录 Tide OA，点击退出"
                >
                  OA已登录：{oaUserName || "已就绪"}
                </button>
              ) : (
                <button
                  type="button"
                  className="emmc-login-pill is-unlogged"
                  disabled={oaBusy || running}
                  onClick={() => void loginTideOa()}
                  title="点击打开 Tide OA 窗口，飞书扫码后自动保存凭证"
                >
                  {oaBusy ? "OA登录中…" : "OA未登录 · 点击登录"}
                </button>
              )}
              <div className="emmc-run-actions">
                <Button
                  variant="primary"
                  disabled={!snOk || running || starting || !pickedCount}
                  onClick={() => void start()}
                >
                  {starting ? "启动中" : "开始"}
                </Button>
                <Button
                  disabled={!running || stopping}
                  loading={stopping}
                  onClick={() => void stop()}
                >
                  {stopping ? "停止中" : "停止"}
                </Button>
              </div>
            </div>
            <div className="emmc-report-strip">
              <div className="emmc-flow-summary">
                <span>
                  流程号：<strong>{flowNo.trim() || "未设置"}</strong>
                </span>
                <span>
                  项目：<strong>{importProject.trim() || "—"}</strong>
                </span>
              </div>
              <div className="emmc-report-actions">
                <Button
                  disabled={!flowNo.trim() || !reportPath || feishuBusy || running}
                  title={
                    !flowNo.trim() || !reportPath
                      ? "当前流程尚无本地报告"
                      : "将当前流程的本地报告复制并同步到飞书"
                  }
                  onClick={() => void copyFlowLocalToFeishu()}
                >
                  复制本地报告到飞书
                </Button>
                <Button
                  disabled={!feishuReportUrl.trim() || feishuBusy}
                  title={
                    feishuReportUrl.trim()
                      ? feishuReportUrl.trim()
                      : "当前流程尚未生成飞书在线报告"
                  }
                  onClick={() => void openOnlineReport()}
                >
                  在线报告
                </Button>
                <Button onClick={() => void openReportsDir()}>本地报告目录</Button>
                <Button onClick={() => void openLogsDir()}>日志目录</Button>
              </div>
              {reportPath ? (
                <button
                  type="button"
                  className="emmc-path-btn"
                  title={reportPath}
                  onClick={() => void openAny(reportPath)}
                >
                  {shortPath(reportPath, 52)}
                </button>
              ) : (
                <span className="emmc-hint">同流程号汇总 · 点击开始时填写报告头部</span>
              )}
              {feishuReportUrl ? (
                <button
                  type="button"
                  className="emmc-path-btn"
                  title={`点击在浏览器打开复制后的飞书在线报告：${feishuReportUrl}`}
                  onClick={() => void openAny(feishuReportUrl)}
                >
                  飞书在线报告：{shortPath(feishuReportUrl, 44)}
                </button>
              ) : null}
              {Object.entries(bugCreated)
                .filter(([, info]) => Boolean(info?.url))
                .map(([stepId, info]) => {
                  const sLabel =
                    steps.find((x) => x.id === stepId)?.label || stepId;
                  return (
                    <button
                      key={stepId}
                      type="button"
                      className="emmc-path-btn emmc-bug-path-btn"
                      title={`点击在浏览器打开飞书项目缺陷：${info.url}`}
                      onClick={() => info.url && void openAny(info.url)}
                    >
                      飞书缺陷（{sLabel}）：{info.url}
                    </button>
                  );
                })}
            </div>
          </div>

          <div className="emmc-card">
            <div className="emmc-card-head">
              <span>
                测试项
                <span className="emmc-meta">
                  {" "}
                  · {pickedCount}/{steps.length || "—"}
                  {running || pipelineDone > 0
                    ? ` · 进度 ${pipelineDone}/${pipelineTotal || "—"}`
                    : ""}
                </span>
              </span>
              <div className="emmc-btn-row tight">
                <Button
                  disabled={editLocked || !steps.length}
                  onClick={() => setAll(true)}
                >
                  全选
                </Button>
                <Button
                  disabled={editLocked || !steps.length}
                  onClick={() => setAll(false)}
                >
                  清空
                </Button>
              </div>
            </div>
            <div className="emmc-steps">
              {!steps.length ? (
                <EmptyState
                  title={snOk ? "暂无测试项" : "未绑定设备"}
                  description={
                    snOk
                      ? "正在加载或当前固件未返回步骤列表。"
                      : "打开设备会话后可配置 eMMC 测试。"
                  }
                />
              ) : null}
              {steps.map((s, idx) => {
                const verdict =
                  stepResults[s.id] ||
                  (currentStep === s.id && running ? "running" : "");
                const verdictClass =
                  verdict === "Pass"
                    ? "pass"
                    : verdict === "Fail"
                      ? "fail"
                      : verdict === "running"
                        ? "running"
                        : "";
                const sp = stepProgress[s.id];
                const rawCur = Number(sp?.current) || 0;
                const rawTot = Number(sp?.total) || 0;
                const spText = (sp?.text || "").trim();
                const isIozone = s.id === "iozone";
                const spTot = rawTot > 0 ? rawTot : isIozone ? 1 : 0;
                const spCur = rawTot > 0 ? rawCur : isIozone ? (verdict === "Pass" ? 1 : 0) : rawCur;
                const rawProgress =
                  spText ||
                  (spTot > 0
                    ? `${spCur}/${spTot} 次`
                    : isIozone && verdict === "Pass"
                      ? "1/1 次"
                      : isIozone && verdict === "Fail"
                        ? "0/1 次"
                        : "");
                const itemProgress =
                  rawProgress === "执行中" || rawProgress === "进行中"
                    ? ""
                    : rawProgress;
                const itemPct =
                  spTot > 0
                    ? Math.min(100, Math.round((100 * spCur) / spTot))
                    : 0;
                const showItemBar =
                  Boolean(selected[s.id]) &&
                  (verdict === "running" ||
                    verdict === "Pass" ||
                    verdict === "Fail") &&
                  (spTot > 0 || Boolean(itemProgress) || verdict === "running");
                return (
                  <div
                    key={s.id}
                    className={`emmc-step${selected[s.id] ? " on" : ""}${
                      verdictClass ? ` result-${verdictClass}` : ""
                    }`}
                    onClick={() => {
                      if (editLocked) return;
                      setSelected((prev) => ({
                        ...prev,
                        [s.id]: !prev[s.id],
                      }));
                    }}
                  >
                    <span className="emmc-step-idx">{idx + 1}</span>
                    <input
                      type="checkbox"
                      checked={Boolean(selected[s.id])}
                      disabled={editLocked}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) =>
                        setSelected((prev) => ({
                          ...prev,
                          [s.id]: e.target.checked,
                        }))
                      }
                    />
                    <span className="emmc-step-main">
                      <span className="emmc-step-label">{s.label}</span>
                      {s.id === "ota" && !abUpgrade ? (
                        <span className="emmc-step-note">
                          未勾 A/B，开始时会跳过
                        </span>
                      ) : null}
                      {showItemBar ? (
                        <span
                          className="emmc-step-bar"
                          title={itemProgress || undefined}
                        >
                          <span className="emmc-step-bar-track">
                            <span
                              className={`emmc-step-bar-fill${
                                verdict === "running" ? " is-running" : ""
                              }${verdict === "Fail" ? " is-fail" : ""}`}
                              style={{ width: `${itemPct}%` }}
                            />
                          </span>
                          {itemProgress && verdict !== "running" ? (
                            <span className="emmc-step-bar-text">
                              {itemProgress}
                            </span>
                          ) : null}
                        </span>
                      ) : null}
                    </span>
                    {verdict === "running" ? (
                      <span
                        className="emmc-step-verdict is-running"
                        title={itemProgress ? `进行中 · ${itemProgress}` : "测试进行中"}
                      >
                        {itemProgress || "进行中"}
                      </span>
                    ) : verdict ? (
                      <>
                        <span
                          className={`emmc-step-verdict is-${verdictClass}`}
                          title={
                            itemProgress
                              ? `${verdict} · ${itemProgress}`
                              : verdict === "Pass"
                                ? "该项通过"
                                : "该项失败"
                          }
                        >
                          {verdict}
                        </span>
                        {verdict === "Fail" ? (
                          bugCreated[s.id]?.url ? (
                            <span className="emmc-bug-split">
                              <button
                                type="button"
                                className="emmc-bug-split-link"
                                title={`查看已创建的飞书项目缺陷 #${bugCreated[s.id]?.id}：${bugCreated[s.id]?.url}`}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  const u = bugCreated[s.id]?.url;
                                  if (u) void openAny(u);
                                }}
                              >
                                查看
                              </button>
                              <button
                                type="button"
                                className="emmc-bug-split-add"
                                disabled={bugBusyStep === s.id}
                                title={`为 ${s.label} 再提一个新 Bug`}
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  openBugModal(s, itemProgress);
                                }}
                              >
                                {bugBusyStep === s.id ? "提交中" : "再提"}
                              </button>
                            </span>
                          ) : (
                            <button
                              type="button"
                              className={`emmc-bug-btn${bugCreated[s.id] ? " is-done" : ""}`}
                              disabled={bugBusyStep === s.id}
                              title="一键在飞书项目创建缺陷"
                              onClick={(e) => {
                                e.preventDefault();
                                e.stopPropagation();
                                openBugModal(s, itemProgress);
                              }}
                            >
                              {bugBusyStep === s.id ? "提交中..." : "提 Bug"}
                            </button>
                          )
                        ) : null}
                      </>
                    ) : (
                      <span className="emmc-step-verdict is-idle">—</span>
                    )}
                  </div>
                );
              })}
            </div>
            <label className="emmc-check emmc-stop-on-fail">
              <input
                type="checkbox"
                checked={stopOnFail}
                disabled={editLocked}
                onChange={(e) => setStopOnFail(e.target.checked)}
              />
              任一项失败时停止后续步骤
            </label>
          </div>

          <div className="emmc-card emmc-params-card">
            <div className="emmc-card-head">
              <span>测试参数</span>
              <span className="emmc-meta">随勾选项显示</span>
            </div>
            <div className="emmc-param-rows">
              {steps.map((step) => {
                if (!selected[step.id]) return null;
                if (step.id === "iozone") {
                  return (
                    <div key={step.id} className="emmc-param-row">
                      <div className="emmc-param-row-head">
                        <span className="emmc-param-name">{step.label}</span>
                      </div>
                      <div className="emmc-param-body">
                        <label className="emmc-param">
                          <span>文件大小</span>
                          <div className="emmc-param-input">
                            <input
                              className="field"
                              value={iozoneMb}
                              disabled={editLocked}
                              onChange={(e) => setIozoneMb(e.target.value)}
                            />
                            <span className="emmc-param-unit">MB</span>
                          </div>
                        </label>
                        <div
                          className="emmc-param-group"
                          title="Pass 判定：读写速率均需达标"
                        >
                          <span className="emmc-param-group-label">Pass 标准</span>
                          <div className="emmc-param-group-fields">
                            <label className="emmc-param">
                              <span>写入 ≥</span>
                              <div className="emmc-param-input">
                                <input
                                  className="field"
                                  value={iozoneWriteMin}
                                  disabled={editLocked}
                                  onChange={(e) =>
                                    setIozoneWriteMin(e.target.value)
                                  }
                                />
                                <span className="emmc-param-unit">MB/s</span>
                              </div>
                            </label>
                            <label className="emmc-param">
                              <span>读取 ≥</span>
                              <div className="emmc-param-input">
                                <input
                                  className="field"
                                  value={iozoneReadMin}
                                  disabled={editLocked}
                                  onChange={(e) =>
                                    setIozoneReadMin(e.target.value)
                                  }
                                />
                                <span className="emmc-param-unit">MB/s</span>
                              </div>
                            </label>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                }
                if (step.id === "stress") {
                  return (
                    <div key={step.id} className="emmc-param-row">
                      <div className="emmc-param-row-head">
                        <span className="emmc-param-name">{step.label}</span>
                        <div
                          className="emmc-reboot-mode"
                          title="次数与时长二选一"
                        >
                          <label className="emmc-check">
                            <input
                              type="radio"
                              name={`stress-mode-${deviceSn || "browse"}`}
                              checked={stressMode === "count"}
                              disabled={editLocked}
                              onChange={() => setStressMode("count")}
                            />
                            按次数
                          </label>
                          <label className="emmc-check">
                            <input
                              type="radio"
                              name={`stress-mode-${deviceSn || "browse"}`}
                              checked={stressMode === "minutes"}
                              disabled={editLocked}
                              onChange={() => setStressMode("minutes")}
                            />
                            按时长
                          </label>
                        </div>
                      </div>
                      <div className="emmc-param-body">
                        {stressMode === "count" ? (
                          <label className="emmc-param">
                            <span>循环次数</span>
                            <input
                              className="field"
                              value={loopNum}
                              disabled={editLocked}
                              onChange={(e) => setLoopNum(e.target.value)}
                            />
                          </label>
                        ) : (
                          <label className="emmc-param">
                            <span>时长</span>
                            <div className="emmc-param-input">
                              <input
                                className="field"
                                value={stressMinutes}
                                disabled={editLocked}
                                onChange={(e) =>
                                  setStressMinutes(e.target.value)
                                }
                              />
                              {renderUnitToggle(
                                stressUnit,
                                (next) => {
                                  setStressMinutes((prev) =>
                                    convertTimeInput(prev, stressUnit, next),
                                  );
                                  setStressUnit(next);
                                },
                                "读写压力时长单位",
                              )}
                            </div>
                          </label>
                        )}
                        <div
                          className="emmc-stress-stats"
                          title="write / read / check 成功与失败次数"
                        >
                          {(
                            [
                              ["write", stressStats.writePass, stressStats.writeFail],
                              ["read", stressStats.readPass, stressStats.readFail],
                              ["check", stressStats.checkPass, stressStats.checkFail],
                            ] as const
                          ).map(([name, pass, fail]) => (
                            <div key={name} className="emmc-stress-stat">
                              <span className="emmc-stress-stat-name">{name}</span>
                              <span className="emmc-stress-stat-pass">{pass}</span>
                              <span className="emmc-stress-stat-sep">/</span>
                              <span
                                className={`emmc-stress-stat-fail${
                                  fail > 0 ? " has-fail" : ""
                                }`}
                              >
                                {fail}
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                }
                if (step.id === "reboot") {
                  return (
                    <div key={step.id} className="emmc-param-row">
                      <div className="emmc-param-row-head">
                        <span className="emmc-param-name">{step.label}</span>
                        <div
                          className="emmc-reboot-mode"
                          title="次数与时长二选一"
                        >
                          <label className="emmc-check">
                            <input
                              type="radio"
                              name={`reboot-mode-${deviceSn || "browse"}`}
                              checked={rebootMode === "hours"}
                              disabled={editLocked}
                              onChange={() => setRebootMode("hours")}
                            />
                            按时长
                          </label>
                          <label className="emmc-check">
                            <input
                              type="radio"
                              name={`reboot-mode-${deviceSn || "browse"}`}
                              checked={rebootMode === "count"}
                              disabled={editLocked}
                              onChange={() => setRebootMode("count")}
                            />
                            按次数
                          </label>
                        </div>
                      </div>
                      <div className="emmc-param-body">
                        {rebootMode === "hours" ? (
                          <label className="emmc-param">
                            <span>时长</span>
                            <div className="emmc-param-input">
                              <input
                                className="field"
                                value={rebootHours}
                                disabled={editLocked}
                                onChange={(e) => setRebootHours(e.target.value)}
                              />
                              {renderUnitToggle(
                                rebootUnit,
                                (next) => {
                                  setRebootHours((prev) =>
                                    convertTimeInput(prev, rebootUnit, next),
                                  );
                                  setRebootUnit(next);
                                },
                                "reboot 时长单位",
                              )}
                            </div>
                          </label>
                        ) : (
                          <label className="emmc-param">
                            <span>次数</span>
                            <input
                              className="field"
                              value={rebootCount}
                              disabled={editLocked}
                              onChange={(e) => setRebootCount(e.target.value)}
                            />
                          </label>
                        )}
                        <label className="emmc-param">
                          <span>开机超时</span>
                          <div className="emmc-param-input">
                            <input
                              className="field"
                              value={bootTimeoutSec}
                              disabled={editLocked}
                              onChange={(e) => setBootTimeoutSec(e.target.value)}
                            />
                            <span className="emmc-param-unit">秒</span>
                          </div>
                        </label>
                      </div>
                      {agentStatus ? (
                        <div className="emmc-btn-row tight" style={{ marginTop: 6, alignItems: "center" }}>
                          <span className="emmc-hint">
                            {!agentStatus.installed
                              ? "默认联动设备端 Agent（开始 Reboot 时自动安装并同步）"
                              : `设备端 Agent：${agentStatus.state} · 第 ${agentStatus.current_round ?? 0} 轮`}
                          </span>
                        </div>
                      ) : null}
                    </div>
                  );
                }
                if (step.id === "ota") {
                  return (
                    <div key={step.id} className="emmc-param-row emmc-param-row-ota">
                      <div className="emmc-param-row-head">
                        <span className="emmc-param-name">{step.label}</span>
                        <div
                          className="emmc-reboot-mode"
                          title="次数与时长二选一"
                        >
                          <label className="emmc-check">
                            <input
                              type="radio"
                              name={`ota-mode-${deviceSn || "browse"}`}
                              checked={otaMode === "count"}
                              disabled={editLocked}
                              onChange={() => setOtaMode("count")}
                            />
                            按次数
                          </label>
                          <label className="emmc-check">
                            <input
                              type="radio"
                              name={`ota-mode-${deviceSn || "browse"}`}
                              checked={otaMode === "minutes"}
                              disabled={editLocked}
                              onChange={() => setOtaMode("minutes")}
                            />
                            按时长
                          </label>
                        </div>
                      </div>
                      <div className="emmc-param-body emmc-param-body-ota">
                        <div className="emmc-ota-grid">
                          {otaMode === "count" ? (
                            <label className="emmc-param">
                              <span>升级轮次</span>
                              <input
                                className="field"
                                value={otaCount}
                                disabled={editLocked}
                                onChange={(e) => setOtaCount(e.target.value)}
                              />
                            </label>
                          ) : (
                            <label className="emmc-param">
                              <span>最大运行</span>
                              <div className="emmc-param-input">
                                <input
                                  className="field"
                                  value={otaMaxRun}
                                  disabled={editLocked}
                                  onChange={(e) => setOtaMaxRun(e.target.value)}
                                />
                                {renderUnitToggle(
                                  otaMaxRunUnit,
                                  (next) => {
                                    setOtaMaxRun((prev) =>
                                      convertTimeInput(
                                        prev,
                                        otaMaxRunUnit,
                                        next,
                                      ),
                                    );
                                    setOtaMaxRunUnit(next);
                                  },
                                  "OTA 最大运行时长单位",
                                )}
                              </div>
                            </label>
                          )}
                          <label className="emmc-param">
                            <span>每轮重试</span>
                            <input
                              className="field"
                              value={otaRetry}
                              disabled={editLocked}
                              onChange={(e) => setOtaRetry(e.target.value)}
                            />
                          </label>
                          <label className="emmc-param">
                            <span>单轮超时</span>
                            <div className="emmc-param-input">
                              <input
                                className="field"
                                value={otaTimeout}
                                disabled={editLocked}
                                onChange={(e) => setOtaTimeout(e.target.value)}
                              />
                              <span className="emmc-param-unit">分</span>
                            </div>
                          </label>
                          <label className="emmc-param">
                            <span>轮次间隔</span>
                            <div className="emmc-param-input">
                              <input
                                className="field"
                                value={otaInterval}
                                disabled={editLocked}
                                onChange={(e) => setOtaInterval(e.target.value)}
                              />
                              <span className="emmc-param-unit">分</span>
                            </div>
                          </label>
                        </div>
                        <label className="emmc-param emmc-param-wide">
                          <span>OTA 包路径</span>
                          <div className="emmc-path-field">
                            <input
                              className="field mono"
                              value={otaPath}
                              disabled={editLocked}
                              onChange={(e) => setOtaPath(e.target.value)}
                              placeholder="请选择 OTA 升级包"
                            />
                            <button
                              type="button"
                              className="btn"
                              disabled={editLocked}
                              onClick={() =>
                                void (async () => {
                                  const pick = window.toolbox?.chooseFile;
                                  if (!pick) {
                                    setStatus("当前环境不支持文件选择");
                                    return;
                                  }
                                  const file = await pick({
                                    title: "选择 OTA 升级包",
                                    filters: [
                                      {
                                        name: "OTA / ZIP",
                                        extensions: ["zip", "bin", "img"],
                                      },
                                      { name: "所有文件", extensions: ["*"] },
                                    ],
                                  });
                                  if (file) setOtaPath(file);
                                })()
                              }
                            >
                              浏览
                            </button>
                          </div>
                        </label>
                      </div>
                    </div>
                  );
                }
                if (step.id === "rpmb") {
                  return (
                    <div key={step.id} className="emmc-param-row">
                      <div className="emmc-param-row-head">
                        <span className="emmc-param-name">{step.label}</span>
                      </div>
                      <div className="emmc-param-body">
                        <label className="emmc-param">
                          <span>时长</span>
                          <div className="emmc-param-input">
                            <input
                              className="field"
                              value={rpmbMin}
                              disabled={editLocked}
                              onChange={(e) => setRpmbMin(e.target.value)}
                            />
                            {renderUnitToggle(
                              rpmbUnit,
                              (next) => {
                                setRpmbMin((prev) =>
                                  convertTimeInput(prev, rpmbUnit, next),
                                );
                                setRpmbUnit(next);
                              },
                              "RPMB 时长单位",
                            )}
                          </div>
                        </label>
                      </div>
                    </div>
                  );
                }
                return null;
              })}
              {!pickedCount ? (
                <div className="emmc-hint emmc-hint-block">
                  勾选上方测试项后显示对应参数
                </div>
              ) : null}
            </div>
          </div>
        </aside>

        <div className="emmc-log-card">
          <div className="emmc-log-head">
            <div className="emmc-log-title">
              <span>运行日志</span>
              {running ? (
                <span className="emmc-log-badge is-running">
                  {currentLabel ? `进行中 · ${currentLabel}` : "运行中"}
                </span>
              ) : logLines.length ? (
                <span className="emmc-log-badge">
                  {logLevelFilter !== "all" || logQuery.trim()
                    ? `${filteredLogLines.length}/${logLines.length} 行`
                    : `${logLines.length} 行`}
                </span>
              ) : null}
              {logCounts.errors > 0 ? (
                <button
                  type="button"
                  className={`emmc-log-badge is-err-pill${logLevelFilter === "error" ? " is-active" : ""}`}
                  title="点击仅看错误日志"
                  onClick={() =>
                    setLogLevelFilter((prev) =>
                      prev === "error" ? "all" : "error",
                    )
                  }
                >
                  错误 {logCounts.errors}
                </button>
              ) : null}
              {logCounts.warns > 0 ? (
                <button
                  type="button"
                  className={`emmc-log-badge is-warn-pill${logLevelFilter === "warn" ? " is-active" : ""}`}
                  title="点击查看告警与错误"
                  onClick={() =>
                    setLogLevelFilter((prev) =>
                      prev === "warn" ? "all" : "warn",
                    )
                  }
                >
                  告警 {logCounts.warns}
                </button>
              ) : null}
            </div>
            <div className="emmc-log-head-actions">
              <div className="emmc-unit-toggle is-compact" role="group" aria-label="日志级别筛选">
                {(
                  [
                    ["all", "全部"],
                    ["warn", "告警+错误"],
                    ["error", "仅错误"],
                  ] as const
                ).map(([lvl, text]) => (
                  <button
                    key={lvl}
                    type="button"
                    className={`emmc-unit-btn${logLevelFilter === lvl ? " is-active" : ""}`}
                    onClick={() => setLogLevelFilter(lvl)}
                  >
                    {text}
                  </button>
                ))}
              </div>
              <div className="emmc-log-search-wrap">
                <input
                  className="field emmc-log-search"
                  value={logQuery}
                  onChange={(e) => setLogQuery(e.target.value)}
                  placeholder="筛选关键字…"
                  aria-label="筛选运行日志"
                />
                {logQuery ? (
                  <button
                    type="button"
                    className="emmc-log-search-clear"
                    aria-label="清除搜索"
                    onClick={() => setLogQuery("")}
                  >
                    ×
                  </button>
                ) : null}
              </div>
              <Button
                disabled={!filteredLogLines.length}
                onClick={() => {
                  void navigator.clipboard
                    ?.writeText(logText)
                    .then(() => toast.push("已复制当前显示日志", "ok"))
                    .catch(() => toast.push("复制失败", "err"));
                }}
              >
                复制
              </Button>
              <Button
                className={logScroll.follow ? "on" : ""}
                title={
                  logScroll.follow
                    ? "贴底跟随中；上翻可暂停"
                    : "已停随；点此或滚回底部继续跟随"
                }
                onClick={() => {
                  if (logScroll.follow) logScroll.setFollow(false);
                  else logScroll.scrollToBottom();
                }}
              >
                {logScroll.follow ? "跟随" : "回到底部"}
              </Button>
              <Button
                disabled={!logs.length}
                onClick={() => {
                  setLogs([]);
                  setLogQuery("");
                  setLogLevelFilter("all");
                }}
              >
                清空
              </Button>
            </div>
          </div>
          {classifiedLogLines.length ? (
            <pre
              className="log emmc-log"
              ref={logScroll.ref}
              onScroll={logScroll.onScroll}
            >
              {classifiedLogLines.map(({ line, cls }, i) => (
                <span
                  key={i}
                  className={`emmc-log-line${cls ? ` ${cls}` : ""}`}
                >
                  {line}
                </span>
              ))}
            </pre>
          ) : (
            <div className="emmc-log-empty">
              <EmptyState
                title={
                  logs.length
                    ? "无匹配日志"
                    : snOk
                      ? "尚无测试日志"
                      : "未绑定设备"
                }
                description={
                  logs.length
                    ? "可清除关键字或切换为「全部」查看完整日志。"
                    : snOk
                      ? "开始后在此显示 eMMC 日志。"
                      : "打开设备标签后可启动测试。"
                }
              />
            </div>
          )}
        </div>
      </div>

      <Modal
        open={headerOpen}
        size="lg"
        onClose={() => {
          setHeaderOpen(false);
          setHeaderStartPending(false);
        }}
        title={`测试报告头部 · 流程 ${headerDraft.flow_no.trim() || "—"}`}
        footer={
          <>
            <Button
              onClick={() => {
                setHeaderOpen(false);
                setHeaderStartPending(false);
              }}
            >
              取消
            </Button>
            <Button
              disabled={headerBusy || oaBusy || !headerDraft.flow_no.trim()}
              loading={oaBusy}
              onClick={() => void pullHeaderFromOa()}
            >
              从 OA 拉取
            </Button>
            <Button
              variant="primary"
              disabled={headerBusy}
              loading={headerBusy}
              onClick={() => void saveHeader()}
            >
              {headerBusy
                ? headerStartPending
                  ? "正在开始测试..."
                  : "保存中..."
                : headerStartPending
                  ? "保存并开始测试"
                  : "保存报告头部"}
            </Button>
          </>
        }
      >
        <div className="emmc-header-grid">
          <div className="emmc-param emmc-param-wide">
            <span
              className="emmc-hint"
              style={{ color: "var(--danger)", fontWeight: 500, lineHeight: 1.5 }}
            >
              注意：请务必填写准确流程号！流程号是本地 Excel 与飞书在线报告的唯一汇总标识；若填错或多设备未填同一流程号，会导致测试结果分散到不同报告或覆盖旧测试数据，无法自动汇总。
            </span>
          </div>
          {(
            [
              ["flow_no", "流程号 *"],
              ["import_project", "导入项目 *"],
              ["internal_model", "内部型号"],
              ["emmc_brand", "eMMC 品牌"],
              ["emmc_capacity_gb", "容量 GB"],
              ["read_speed_mbs", "读速 MB/s"],
              ["write_speed_mbs", "写速 MB/s"],
              ["emmc_model", "eMMC 型号"],
              ["sw_test_userdebug", "SW(userdebug)"],
              ["emmc_spec", "eMMC Spec"],
              ["gota_version", "GOTA 版本"],
              ["tester", "测试人"],
              ["test_time", "测试时间"],
            ] as const
          ).map(([key, label]) => (
            <label
              key={key}
              className={
                key === "sw_test_userdebug" ||
                key === "emmc_spec" ||
                key === "gota_version"
                  ? "emmc-param emmc-param-wide"
                  : "emmc-param"
              }
            >
              <span>{label}</span>
              <input
                className="field"
                value={headerDraft[key]}
                disabled={headerBusy}
                onBlur={() => {
                  if (
                    key === "flow_no" &&
                    oaLoggedIn &&
                    headerDraft.flow_no.trim() &&
                    !headerDraft.import_project.trim()
                  ) {
                    void pullHeaderFromOa(headerDraft.flow_no);
                  }
                }}
                onChange={(e) =>
                  setHeaderDraft((prev) => ({
                    ...prev,
                    [key]: e.target.value,
                  }))
                }
              />
            </label>
          ))}
          <label className="emmc-param emmc-param-wide">
            <span>备注</span>
            <input
              className="field"
              value={headerDraft.remarks}
              disabled={headerBusy}
              onChange={(e) =>
                setHeaderDraft((prev) => ({
                  ...prev,
                  remarks: e.target.value,
                }))
              }
            />
          </label>
          <label className="emmc-check">
            <input
              type="checkbox"
              checked={headerDraft.ab_upgrade}
              disabled={headerBusy}
              onChange={(e) =>
                setHeaderDraft((prev) => ({
                  ...prev,
                  ab_upgrade: e.target.checked,
                }))
              }
            />
            A/B 升级（需 OTA）
          </label>
          {headerErr ? (
            <div className="emmc-param emmc-param-wide">
              <span className="emmc-hint" style={{ color: "var(--danger)" }}>
                {headerErr}
              </span>
            </div>
          ) : null}
        </div>
      </Modal>
      <Modal
        open={startLoginOpen}
        title="飞书账号登录提示"
        onClose={() => {
          cancelFeishuLogin();
          setStartLoginOpen(false);
        }}
        footer={
          <>
            <Button
              onClick={() => {
                cancelFeishuLogin();
                setStartLoginOpen(false);
              }}
            >
              取消
            </Button>
            <Button
              onClick={() => {
                cancelFeishuLogin();
                setStartLoginOpen(false);
                void openHeaderEditor(true);
              }}
            >
              暂不登录，继续
            </Button>
            <Button
              variant="primary"
              disabled={feishuBusy}
              loading={feishuBusy}
              onClick={() => {
                void (async () => {
                  const name = await loginFeishuQr();
                  if (name) {
                    setStartLoginOpen(false);
                    await openHeaderEditor(true, name);
                  }
                })();
              }}
            >
              扫码登录飞书
            </Button>
          </>
        }
      >
        <div className="emmc-header-grid">
          <div className="emmc-param emmc-param-wide">
            <p className="emmc-hint" style={{ margin: 0, lineHeight: 1.6 }}>
              扫码登录飞书后，将自动填写测试人、生成飞书在线报告并私聊通知进度。
            </p>
            <p
              className="emmc-hint"
              style={{ margin: 0, lineHeight: 1.6, color: "var(--danger)", fontWeight: 500 }}
            >
              注意：不登录将仅生成本地报告，不会生成飞书在线报告，也没有飞书通知。
            </p>
            {feishuMsg ? <span className="emmc-hint">{feishuMsg}</span> : null}
          </div>
        </div>
      </Modal>

      <Modal
        open={Boolean(bugDraft)}
        size="lg"
        dismissOnBackdrop={!bugBusyStep}
        onClose={bugBusyStep ? undefined : () => setBugDraft(null)}
        title={`确认创建飞书项目缺陷 · ${bugDraft?.stepLabel || ""}`}
        footer={
          <>
            <Button
              disabled={Boolean(bugBusyStep)}
              onClick={() => setBugDraft(null)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              disabled={Boolean(bugBusyStep)}
              loading={Boolean(bugBusyStep)}
              onClick={() => void submitBugDraft()}
            >
              {bugBusyStep ? `正在提单 (${bugSubmitSec}s)...` : "确认提 Bug"}
            </Button>
          </>
        }
      >
        {bugDraft ? (
          <div className="emmc-bug-modal-body">
            {bugBusyStep ? (
              <div
                className="emmc-bug-submitting-banner"
                role="status"
                aria-live="polite"
              >
                <span className="emmc-bug-spinner" aria-hidden="true" />
                <div className="emmc-bug-submitting-text">
                  <strong>
                    {bugSubmitSec < 3
                      ? "正在创建飞书项目缺陷…"
                      : bugSubmitSec < 7
                        ? "正在上传 .log 日志附件…"
                        : "正在回写本地与飞书在线报告…"}
                  </strong>
                  <span>
                    已耗时 {bugSubmitSec}s，提交过程中已锁定表单内容，请稍候
                  </span>
                </div>
              </div>
            ) : null}

            <div className="emmc-bug-context">
              <span className="emmc-bug-ctx-pill is-fail">
                Fail · {bugDraft.stepLabel}
              </span>
              <span className="emmc-bug-ctx-pill">
                设备：{deviceSn || "—"}
              </span>
              <span className="emmc-bug-ctx-pill">
                项目：{bugDraft.importProject || "未指定"}
              </span>
              <span className="emmc-bug-ctx-pill">
                流程：{bugDraft.flowNo || "—"}
              </span>
              <span className="emmc-bug-ctx-pill">
                版本：{bugDraft.swVersion || "—"}
              </span>
              <span className="emmc-bug-ctx-pill is-attach">
                {bugDraft.flowNo
                  ? "附件：自动上传对应 .log"
                  : "附件：无流程日志"}
              </span>
            </div>

            <fieldset
              className="emmc-bug-fieldset"
              disabled={Boolean(bugBusyStep)}
            >
            <div className="emmc-bug-section">
              <div className="emmc-bug-row-title">
                <label className="emmc-param emmc-param-wide">
                  <span>缺陷标题</span>
                  <input
                    className="field"
                    value={bugDraft.title}
                    onChange={(e) =>
                      setBugDraft((prev) =>
                        prev ? { ...prev, title: e.target.value } : prev,
                      )
                    }
                  />
                </label>
                <label className="emmc-param">
                  <span>优先级</span>
                  <select
                    className="field"
                    value={bugDraft.priority}
                    onChange={(e) =>
                      setBugDraft((prev) =>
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
              </div>

              <div className="emmc-header-grid emmc-bug-modal-grid">
                <div className="emmc-param">
                  <span className="emmc-bug-label-row">
                    <span>经办人</span>
                    {bugDraft.assigneeUserKey ? (
                      <em className="emmc-bug-matched">已选定</em>
                    ) : null}
                  </span>
                  <div className="emmc-bug-assignee-box is-modal">
                    <input
                      className="field"
                      value={bugDraft.assignee}
                      placeholder="搜索姓名或邮箱"
                      onFocus={() => {
                        if (bugDraft.assignee.trim()) {
                          searchBugUsers("assignee", bugDraft.assignee, true);
                        }
                      }}
                      onChange={(e) => {
                        const v = e.target.value;
                        setBugDraft((prev) =>
                          prev
                            ? { ...prev, assignee: v, assigneeUserKey: "" }
                            : prev,
                        );
                        searchBugUsers("assignee", v);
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
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          searchBugUsers("assignee", bugDraft.assignee, true);
                        } else if (e.key === "Escape") {
                          setUserPickerField(null);
                        }
                      }}
                    />
                    <Button
                      size="sm"
                      disabled={userSearching || !bugDraft.assignee.trim()}
                      loading={userSearching && userPickerField === "assignee"}
                      onClick={() =>
                        searchBugUsers("assignee", bugDraft.assignee, true)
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
                                const picked = u.name || u.email || u.user_key;
                                setBugDraft((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        assignee: picked,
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

                <div className="emmc-param">
                  <span className="emmc-bug-label-row">
                    <span>问题提出人（报告人）</span>
                    {bugDraft.reporterUserKey ? (
                      <em className="emmc-bug-matched">已选定</em>
                    ) : null}
                  </span>
                  <div className="emmc-bug-assignee-box is-modal">
                    <input
                      className="field"
                      value={bugDraft.reporter}
                      placeholder={
                        feishuUserOpenId
                          ? "默认当前飞书登录人"
                          : "输入姓名或邮箱搜索"
                      }
                      onFocus={() => {
                        if (bugDraft.reporter.trim()) {
                          searchBugUsers("reporter", bugDraft.reporter, true);
                        }
                      }}
                      onChange={(e) => {
                        const v = e.target.value;
                        setBugDraft((prev) =>
                          prev
                            ? { ...prev, reporter: v, reporterUserKey: "" }
                            : prev,
                        );
                        searchBugUsers("reporter", v);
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
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          searchBugUsers("reporter", bugDraft.reporter, true);
                        } else if (e.key === "Escape") {
                          setUserPickerField(null);
                        }
                      }}
                    />
                    <Button
                      size="sm"
                      disabled={userSearching || !bugDraft.reporter.trim()}
                      loading={userSearching && userPickerField === "reporter"}
                      onClick={() =>
                        searchBugUsers("reporter", bugDraft.reporter, true)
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
                                const picked = u.name || u.email || u.user_key;
                                setBugDraft((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        reporter: picked,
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
                <div className="emmc-param emmc-param-wide">
                  <span className="emmc-bug-label-row">
                    <span>发现问题软件版本（可输入构建号或项目名搜索）</span>
                    {bugDraft.swVersionId ? (
                      <em className="emmc-bug-matched">已选定</em>
                    ) : null}
                  </span>
                  <div className="emmc-bug-assignee-box is-modal">
                    <input
                      className="field"
                      value={bugDraft.swVersion}
                      placeholder="输入构建号（如 11507）或版本名搜索"
                      onFocus={() => {
                        const kw =
                          bugDraft.swVersion.match(/\b(\d{4,6})\b(?:\s+release-keys)?\s*$/)?.[1] ||
                          bugDraft.swVersion.trim();
                        if (kw) searchBugVersions(kw, true);
                      }}
                      onChange={(e) => {
                        const v = e.target.value;
                        setBugDraft((prev) =>
                          prev
                            ? { ...prev, swVersion: v, swVersionId: "" }
                            : prev,
                        );
                        searchBugVersions(v);
                      }}
                      onBlur={() => {
                        window.setTimeout(() => setVersionOpen(false), 180);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          searchBugVersions(bugDraft.swVersion, true);
                        } else if (e.key === "Escape") {
                          setVersionOpen(false);
                        }
                      }}
                    />
                    <Button
                      size="sm"
                      disabled={versionSearching || !bugDraft.swVersion.trim()}
                      loading={versionSearching}
                      onClick={() =>
                        searchBugVersions(bugDraft.swVersion, true)
                      }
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
                                setBugDraft((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        swVersion: v.name,
                                        swVersionId: v.id,
                                      }
                                    : prev,
                                );
                                setVersionOpen(false);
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
              </div>
            </div>

            <div className="emmc-bug-section">
              <div className="emmc-header-grid emmc-bug-modal-grid">
                <label className="emmc-param">
                  <span>实际结果</span>
                  <input
                    className="field"
                    value={bugDraft.actualResult}
                    onChange={(e) =>
                      setBugDraft((prev) =>
                        prev ? { ...prev, actualResult: e.target.value } : prev,
                      )
                    }
                  />
                </label>
                <label className="emmc-param">
                  <span>预期结果</span>
                  <input
                    className="field"
                    value={bugDraft.expectedResult}
                    onChange={(e) =>
                      setBugDraft((prev) =>
                        prev
                          ? { ...prev, expectedResult: e.target.value }
                          : prev,
                      )
                    }
                  />
                </label>
                <label className="emmc-param emmc-param-wide">
                  <span>详细描述 &amp; 日志摘要</span>
                  <textarea
                    className="field emmc-bug-textarea"
                    rows={6}
                    value={bugDraft.description}
                    onChange={(e) =>
                      setBugDraft((prev) =>
                        prev ? { ...prev, description: e.target.value } : prev,
                      )
                    }
                  />
                </label>
              </div>
            </div>
            </fieldset>

            <div className="emmc-bug-modal-tip">
              提交后将自动关联飞书项目并回写本地与在线报告「对应的Jira链接」。
            </div>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}
