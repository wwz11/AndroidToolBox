import { useRef, useState } from "react";
import { toErrorMessage } from "../errors";
import { api } from "../api/client";
import { useStatusNotify, useToast } from "../components/toast";
import { Button, EmptyState, PageHeader, Toolbar } from "../ui";

function fileDisplayPath(f: File): string {
  const fromBridge = window.toolbox?.pathForFile?.(f)?.trim() || "";
  if (fromBridge) return fromBridge;
  const legacy = (f as File & { path?: string }).path?.trim() || "";
  return legacy || f.name || "";
}

function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function nowStamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export default function Md5Page() {
  const [text, setText] = useState("");
  const [upper, setUpper] = useState(false);
  const [result, setResult] = useState("");
  const [sourceKind, setSourceKind] = useState<"text" | "file" | "">("");
  const [sourcePath, setSourcePath] = useState("");
  const [sourceMeta, setSourceMeta] = useState("");
  const setStatus = useStatusNotify();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const reqGenRef = useRef(0);
  const upperRef = useRef(upper);
  upperRef.current = upper;

  function clearAll() {
    if (busy) return;
    reqGenRef.current += 1;
    setText("");
    setResult("");
    setSourceKind("");
    setSourcePath("");
    setSourceMeta("");
  }

  async function copyMd5() {
    if (!result) return;
    try {
      if (window.toolbox?.clipboardWriteText) {
        await window.toolbox.clipboardWriteText(result);
      } else {
        await navigator.clipboard.writeText(result);
      }
      setStatus("已复制 MD5");
    } catch {
      setStatus("复制失败");
    }
  }

  async function runText() {
    if (!text.trim()) return;
    const gen = ++reqGenRef.current;
    setBusy(true);
    setResult("");
    setSourceKind("text");
    setSourcePath("");
    setSourceMeta("计算中…");
    setStatus("计算中…");
    try {
      const r = await api.md5Text(text, upperRef.current);
      if (gen !== reqGenRef.current) return;
      setResult(r.md5);
      const meta = `${r.chars} 字符 · ${nowStamp()} 完成`;
      setSourceMeta(meta);
      setStatus(meta);
    } catch (e) {
      if (gen !== reqGenRef.current) return;
      const msg = `计算文本 MD5 失败：${toErrorMessage(e)}`;
      setSourceMeta("计算失败");
      setStatus(msg);
      toast.push(msg, "err");
    } finally {
      if (gen === reqGenRef.current) setBusy(false);
    }
  }

  function hashFile(f: File) {
    const gen = ++reqGenRef.current;
    const path = fileDisplayPath(f);
    setBusy(true);
    setResult("");
    setSourceKind("file");
    setSourcePath(path || f.name);
    setSourceMeta(`${formatBytes(f.size) || `${f.size} B`} · 计算中…`);
    setStatus(`计算 ${path || f.name}…`);
    void api
      .md5File(f, upperRef.current)
      .then((r) => {
        if (gen !== reqGenRef.current) return;
        setResult(r.md5);
        const sizeText = formatBytes(r.bytes) || `${r.bytes} B`;
        const doneMeta = `${sizeText} · ${nowStamp()} 完成`;
        setSourceMeta(doneMeta);
        setStatus(`${path || r.filename} · ${sizeText}`);
        toast.push(`MD5 已生成：${f.name}（${sizeText}）`, "ok");
      })
      .catch((err: unknown) => {
        if (gen !== reqGenRef.current) return;
        const msg = `计算文件 ${f.name} MD5 失败：${toErrorMessage(err)}`;
        setSourceMeta("计算失败");
        setStatus(msg);
        toast.push(msg, "err");
      })
      .finally(() => {
        if (gen === reqGenRef.current) setBusy(false);
      });
  }

  return (
    <div className="panel">
      <PageHeader
        title="MD5 值生成"
        description="输入文本或拖入文件计算 MD5。"
      />
      <div className="tool-panel md5-panel">
        <Toolbar
          start={
            <>
              <label className="check">
                <input
                  type="checkbox"
                  checked={upper}
                  disabled={busy}
                  onChange={(e) => {
                    const nextUpper = e.target.checked;
                    setUpper(nextUpper);
                    setResult((prev) =>
                      prev ? (nextUpper ? prev.toUpperCase() : prev.toLowerCase()) : prev,
                    );
                  }}
                />
                大写
              </label>
              <Button
                variant="primary"
                loading={busy}
                disabled={busy || !text.trim()}
                onClick={() => void runText()}
              >
                计算文本
              </Button>
              <label className={`btn file-btn${busy ? " disabled" : ""}`}>
                选择文件
                <input
                  type="file"
                  hidden
                  disabled={busy}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = "";
                    if (f) hashFile(f);
                  }}
                />
              </label>
              <Button
                variant="ghost"
                disabled={busy || (!text && !result && !sourcePath)}
                onClick={clearAll}
              >
                清空
              </Button>
            </>
          }
        />
        <div
          className={`md5-drop${dragOver ? " dragover" : ""}${busy ? " busy" : ""}`}
          onDragEnter={(e) => {
            e.preventDefault();
            e.stopPropagation();
            dragDepth.current += 1;
            setDragOver(true);
          }}
          onDragOver={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onDragLeave={(e) => {
            e.preventDefault();
            e.stopPropagation();
            dragDepth.current = Math.max(0, dragDepth.current - 1);
            if (dragDepth.current === 0) setDragOver(false);
          }}
          onDrop={(e) => {
            e.preventDefault();
            e.stopPropagation();
            dragDepth.current = 0;
            setDragOver(false);
            if (busy) return;
            const f = e.dataTransfer.files?.[0];
            if (f) hashFile(f);
            else setStatus("未识别到文件");
          }}
        >
          <textarea
            className="field area md5-text"
            value={text}
            disabled={busy}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void runText();
              }
            }}
            placeholder="输入文本，或拖入文件"
          />
          {dragOver ? (
            <div className="md5-drop-hint">松开以计算文件 MD5</div>
          ) : null}
        </div>

        {busy || result || sourcePath || sourceKind ? (
          <div className="md5-out">
            <div className="md5-out-row" title={sourcePath || undefined}>
              <span className="md5-out-label">
                {sourceKind === "text" ? "文本" : "文件"}
              </span>
              <span className="md5-out-path mono">
                {sourceKind === "text"
                  ? sourceMeta || "文本输入"
                  : [sourcePath, sourceMeta].filter(Boolean).join(" · ")}
              </span>
            </div>
            <div className="md5-out-row">
              <span className="md5-out-label">MD5</span>
              <input
                className="field mono grow"
                readOnly
                value={busy ? "正在计算 MD5…" : result}
                placeholder="等待结果"
              />
              <Button disabled={busy || !result} onClick={() => void copyMd5()}>
                复制
              </Button>
            </div>
          </div>
        ) : (
          <EmptyState
            className="local-result-empty"
            title="尚未计算"
            description="点「计算文本」或拖入文件。"
          />
        )}
      </div>
    </div>
  );
}
