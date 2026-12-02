import { type JSX, useEffect, useMemo, useState } from "react";
import type { RingState, ToolCall } from "../../../core/types";
import { useRunScope } from "../scope";
import { baseName } from "../../format";
import { Ring } from "../../ring";
import { addedLines, diffStats, type DiffLine, parseDiff, replacementPreview } from "./diff";
import { DiffView } from "./DiffView";
import { highlightHtml, langOf } from "./highlight";
import { useT } from "../../../i18n";

import { Pre, resultText, streamText, TextBody } from "./BodyText";
import { AstBody, EvalBody, TaskBody, TodoBody, WebBody } from "./ExtraBodies";
import { list, rec, str } from "./details";
import { JobsBody, McpBody, mcpLabel, OperationBody, ResultImages } from "./OperationBodies";
import { type CardKind, toolCardKind } from "./cardKinds";

/** One-line description of what a call does, for the card header. */
export function argSummary(call: ToolCall): string {
  const a = call.args;
  if (call.name === "sensitive_input") {
    const d = rec(call.result?.details);
    const varName = str(d.varName) ?? (typeof a.slot === "number" ? `CGS_SLOT_${a.slot}` : undefined);
    const label = str(d.label) ?? str(a.label);
    return [str(a.action), varName, label].filter(Boolean).join(" · ").slice(0, 140);
  }
  const firstTask = rec(list(a.tasks)[0]);
  const preferred = call.name === "task" || call.name === "subagent" ? firstTask.name ?? a.name ?? firstTask.task ?? a.task : undefined;
  const operation = str(a.action ?? a.op);
  const v = preferred ?? a.command ?? a.path ?? a.file_path ?? a.file ?? a.pattern ?? a.pat ?? a.url ?? a.query ?? a.repo ?? a.intent ?? a.code ?? a.title ?? a.goal ?? a.input;
  return [operation, str(v) ?? (operation ? undefined : Object.values(a).find((x): x is string => typeof x === "string"))].filter(Boolean).join(" · ").replace(/\s+/g, " ").slice(0, 140);
}

// ---------------------------------------------------------------- per-tool bodies

/** The shell command, highlighted as bash. */
function CommandPre({ command }: { command: string }) {
  const html = useMemo(() => highlightHtml(command, "bash"), [command]);
  return html === undefined ? <pre className="cmd">{`$ ${command}`}</pre> : <pre className="cmd"><span className="ps">$ </span><span dangerouslySetInnerHTML={{ __html: html }} /></pre>;
}

function BashBody({ call }: { call: ToolCall }) {
  const t = useT();
  const out = call.result ? resultText(call) : streamText(call);
  const ms = rec(call.result?.details).wallTimeMs;
  return (
    <>
      <div className="lab">{t("tool.cmd")}</div>
      <CommandPre command={str(call.args.command) ?? ""} />
      {call.result ? <Pre label={`${call.result.isError ? t("tool.err") : t("tool.out")}${typeof ms === "number" ? `  ${ms < 1000 ? t("tool.ms", { n: Math.round(ms) }) : t("tool.sec", { n: (ms / 1000).toFixed(1) })}` : ""}`}>{out || t("tool.noOutput")}</Pre>
        : call.stream ? <Pre tail label={t("tool.out")}>{out || t("tool.noOutput")}</Pre>
        : <div className="lab">{t("tool.running")}</div>}
    </>
  );
}

function ReadBody({ call }: { call: ToolCall }) {
  const t = useT();
  const display = rec(rec(call.result?.details).displayContent);
  const text = str(display.text);
  const start = typeof display.startLine === "number" ? display.startLine : 1;
  const numbers = Array.isArray(display.lineNumbers) ? (display.lineNumbers as number[]) : undefined;
  const lines = useMemo<DiffLine[]>(() => (text === undefined ? [] : text.split("\n").map((line, i) => ({ kind: "ctx", no: numbers?.[i] ?? start + i, text: line }))), [text, start, numbers]);
  if (!call.result) return <div className="lab">{t("tool.reading")}</div>;
  if (call.result.isError || text === undefined) return <Pre>{resultText(call) || t("tool.empty")}</Pre>;
  return <DiffView lines={lines} lang={langOf(str(call.args.path) ?? str(call.args.file_path))} />;
}

export interface FileDiff {
  path: string;
  lines: DiffLine[];
  note?: string;
}

export function editFiles(call: ToolCall): FileDiff[] {
  const d = rec(call.result?.details);
  const per = list(d.perFileResults).map(rec);
  if (per.length) {
    return per.map((f) => ({ path: str(f.path) ?? "", lines: parseDiff(str(f.diff) ?? ""), note: f.isError ? (str(f.displayErrorText) ?? str(f.errorText)) : undefined }));
  }
  const diff = str(d.diff);
  if (diff) return [{ path: str(d.path) ?? str(call.args.path) ?? "", lines: parseDiff(diff) }];
  const oldS = str(call.args.old_string);
  const newS = str(call.args.new_string);
  if (!call.result && oldS !== undefined && newS !== undefined) return [{ path: str(call.args.path) ?? "", lines: replacementPreview(oldS, newS) }];
  return [];
}

function EditBody({ call }: { call: ToolCall }) {
  const t = useT();
  const files = useMemo(() => editFiles(call), [call]);
  const text = resultText(call);
  return (
    <>
      {files.map((f, i) => (
        <div key={i} className="file">
          {files.length > 1 && <div className="lab">{f.path}</div>}
          {f.note && <div className="errline">{f.note}</div>}
          <DiffView lines={f.lines} lang={langOf(f.path || str(call.args.path))} />
        </div>
      ))}
      {!files.length && <>
        {typeof call.args.input === "string" && <Pre language="diff">{call.args.input}</Pre>}
        {list(call.args.edits).map((item, i) => {
          const edit = rec(item);
          return <Pre key={i} language="diff" label={[str(edit.op), str(edit.rename)].filter(Boolean).join(" → ")}>{str(edit.diff) ?? ""}</Pre>;
        })}
        {call.result ? <Pre label={call.result.isError ? t("tool.err") : undefined}>{text || t("tool.empty")}</Pre>
          : call.stream ? <Pre tail label={t("tool.applying")}>{streamText(call)}</Pre>
          : <div className="lab">{t("tool.applying")}</div>}
      </>}
      {call.result?.isError && files.length > 0 && text && <Pre label={t("tool.err")}>{text}</Pre>}
    </>
  );
}

function WriteBody({ call }: { call: ToolCall }) {
  const t = useT();
  const content = str(call.args.content);
  const lines = useMemo(() => (content === undefined ? [] : addedLines(content)), [content]);
  return (
    <>
      {content !== undefined ? <DiffView lines={lines} lang={langOf(str(call.args.path) ?? str(call.args.file_path))} /> : <div className="lab">{call.result ? "" : t("tool.writing")}</div>}
      {call.result?.isError && <Pre label={t("tool.err")}>{resultText(call)}</Pre>}
    </>
  );
}

function GenericBody({ call }: { call: ToolCall }) {
  const t = useT();
  return (
    <>
      <Pre label={t("tool.args")}>{JSON.stringify(call.args, null, 2)}</Pre>
      {call.result ? <Pre label={call.result.isError ? t("tool.err") : t("tool.result")}>{resultText(call) || t("tool.empty")}</Pre>
        : call.stream ? <Pre tail label={t("tool.out")}>{streamText(call) || t("tool.noOutput")}</Pre>
        : <div className="lab">{t("tool.running")}</div>}
    </>
  );
}

function SafeguardSlotBody({ call }: { call: ToolCall }) {
  const t = useT();
  const details = rec(call.result?.details);
  const action = str(call.args.action);
  if (action === "list") {
    const slots = list(details.slots).map(rec);
    if (!slots.length) return <Pre>{call.result ? resultText(call) || t("tool.empty") : t("tool.running")}</Pre>;
    return (
      <div className="sg-slots">
        {slots.map((s, i) => {
          const varName = str(s.varName) ?? `CGS_SLOT_${typeof s.slot === "number" ? s.slot : i + 1}`;
          const occupied = s.occupied === true;
          const label = str(s.label);
          return (
            <div key={varName} className="sg-slot-row" data-occupied={occupied ? "1" : "0"}>
              <span className="sg-tag">{varName}</span>
              <span>{occupied ? (label || t("sg.slot.occupied")) : t("sg.slot.free")}</span>
            </div>
          );
        })}
      </div>
    );
  }
  const varName = str(details.varName) ?? (typeof call.args.slot === "number" ? `CGS_SLOT_${call.args.slot}` : undefined);
  const label = str(details.label) ?? str(call.args.label);
  const cancelled = details.cancelled === true;
  const overwritten = details.overwritten === true;
  const statusText = !call.result
    ? t("sg.slot.waiting")
    : cancelled || call.result.isError
      ? resultText(call) || t("sg.slot.cancelled")
      : overwritten
        ? t("sg.slot.overwritten")
        : t("sg.slot.saved");
  return (
    <div className="sg-slot-box">
      <div className="sg-row">
        {varName && <span className="sg-tag">{varName}</span>}
        {label && <span>{label}</span>}
      </div>
      <div className={call.result?.isError ? "errline" : "sg-note"}>{statusText}</div>
      <div className="sg-note">{t("dialog.secretHint")}</div>
    </div>
  );
}

const BODY: Record<CardKind, (p: { call: ToolCall }) => JSX.Element> = {
  bash: BashBody, read: ReadBody, edit: EditBody, write: WriteBody, text: TextBody,
  eval: EvalBody, task: TaskBody, todo: TodoBody, web: WebBody, ast: AstBody,
  jobs: JobsBody, operation: OperationBody, media: OperationBody, mcp: McpBody,
  ask: TextBody, // AskCard is routed separately by the transcript.
  safeguard: SafeguardSlotBody,
  generic: GenericBody,
};

/** `+N −M` for edit/write headers. */
function statChip(call: ToolCall): { added: number; removed: number } | undefined {
  if (toolCardKind(call.name) === "edit") {
    const files = editFiles(call);
    if (!files.length) return undefined;
    return files.reduce((t, f) => {
      const s = diffStats(f.lines);
      return { added: t.added + s.added, removed: t.removed + s.removed };
    }, { added: 0, removed: 0 });
  }
  if (call.name === "write" && typeof call.args.content === "string") return { added: addedLines(call.args.content).length, removed: 0 };
  return undefined;
}

export function toolRingState(call: ToolCall, streaming: boolean): RingState {
  if (call.status === "ok") return "ok";
  if (call.status === "fail") return "fail";
  return streaming ? "work" : "idle";
}

/** How long the call has run; a streaming card re-renders often, the interval keeps a quiet one ticking. */
function Elapsed({ since }: { since?: number }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  if (since === undefined) return null;
  return <span className="elapsed">{t("tool.elapsed", { n: Math.max(0, Math.round((now - since) / 1000)) })}</span>;
}

export function ToolCard({ call }: { call: ToolCall }) {
  const { streaming, level } = useRunScope();
  const failed = call.status === "fail";
  const [open, setOpen] = useState(false);
  const [autoOpened, setAutoOpened] = useState(false);
  useEffect(() => {
    // A failed call and one whose output has started streaming open their card once.
    if ((failed || (call.stream && call.status === "running")) && !autoOpened) {
      setAutoOpened(true);
      setOpen(true);
    }
  }, [failed, call.stream, call.status, autoOpened]);

  const kind = call.name === "read" && rec(call.result?.details).kind === "url" ? "web" : toolCardKind(call.name);
  const Body = BODY[kind];
  const stat = statChip(call);
  const path = str(call.args.path) ?? str(call.args.file_path);
  const summary = path && (kind === "edit" || kind === "write" || kind === "read") ? baseName(path) : argSummary(call);
  return (
    <details className={`tool${failed ? " err" : ""}`} data-card-kind={kind} open={open} onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}>
      <summary title={path ?? undefined}>
        <Ring small state={toolRingState(call, streaming)} level={level} />
        <span className="name">{kind === "mcp" ? mcpLabel(call) : call.name}</span>
        <span className="sum">{summary}</span>
        {call.status === "running" && <Elapsed since={call.startedAt} />}
        {stat && (
          <span className="stat">
            <b className="plus">+{stat.added}</b> {stat.removed > 0 && <b className="minus">−{stat.removed}</b>}
          </span>
        )}
      </summary>
      {open && (
        <div className="tb">
          <Body call={call} />
          <ResultImages call={call} />
        </div>
      )}
    </details>
  );
}
