import { ChevronDown, File as FileIcon } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Client, ImageRef } from "../../core/types";
import { useT } from "../../i18n";
import { FRAME_BUDGET_CHARS, imageFiles, MAX_IMAGES, MIN_IMAGE_CHARS, prepareImage } from "../attachments";
import { useActions, useClient, useClientState, useReadOnly, useReconnecting } from "../client-context";
import { desktop } from "../desktop";
import { WORKSPACE_DROP } from "../drop";
import { FEATURES } from "../features";
import { baseName } from "../format";
import { mentionText } from "../mentions";
import { ArrowUpIcon, BoltIcon, CloseIcon, PlusIcon, StopIcon } from "../icons";
import { ImageZoom, previewItemsFromRefs } from "../image-preview";
import { useDraftField } from "../tabs/draft";
import { Ring, tierName } from "../ring";
import { ControlLock } from "./ControlLock";
import { ModelPopover } from "./ModelPopover";
import { composePasteMessage, foldedPaste, pastePreview } from "./paste";

const MAX_HEIGHT_PX = 220;

const consumedRestores = new WeakMap<Client, number>();

function PasteCard({ text, index, expanded, blocked, onToggle, onRemove, onRestore }: {
  text: string;
  index: number;
  expanded: boolean;
  blocked: boolean;
  onToggle(): void;
  onRemove(): void;
  onRestore(): void;
}) {
  const t = useT();
  const { preview, moreLines } = useMemo(() => pastePreview(text), [text]);
  return (
    <div className="att-paste">
      <button type="button" className="att-paste-toggle" aria-label={t("attach.pasteLabel", { n: index + 1 })} aria-expanded={expanded} onClick={onToggle}>
        <span className="att-paste-head">
          <span className="att-paste-badge">#{index + 1}</span>
          <span className="att-paste-stats">
            {moreLines > 0 && <span>{t("attach.pasteMore", { n: moreLines })}</span>}
            <span>{t("attach.pasteChars", { n: text.length })}</span>
          </span>
          <ChevronDown className="i" aria-hidden="true" />
        </span>
        {!expanded && <code className="att-paste-preview">{preview}</code>}
      </button>
      <button type="button" className="att-paste-remove" disabled={blocked} title={t("attach.pasteRemove")} aria-label={t("attach.pasteRemove")} onClick={onRemove}>
        <CloseIcon />
      </button>
      {expanded && (
        <div className="att-paste-body">
          <pre><code>{text}</code></pre>
          <button type="button" disabled={blocked} onClick={onRestore}>{t("attach.pasteRestore")}</button>
        </div>
      )}
    </div>
  );
}

/**
 * The message box. While the agent runs, Enter sends the text as a steering message (delivered before the model's next call).
 * Enter again on the emptied box interrupts the running output and delivers the queue now (ADR 0032).
 * Pictures attach by paste or drop (the "+" file picker is a desktop feature, see features.ts).
 */
export function Composer() {
  const t = useT();
  const client = useClient();
  const actions = useActions();
  const readOnly = useReadOnly();
  const reconnecting = useReconnecting();
  const ready = useClientState((s) => s.connection === "ready");
  const streaming = useClientState((s) => s.run.streaming);
  const queue = useClientState((s) => s.queue);
  const ringState = useClientState((s) => s.run.state);
  const ringPulse = useClientState((s) => s.run.pulse);
  const level = useClientState((s) => s.thinking.resolved);
  const model = useClientState((s) => s.model);
  const desktopAuto = useClientState((s) => s.desktopAuto);
  const autoAvailable = desktopAuto?.available === true;
  const autoMode = desktopAuto?.mode ?? "manual";
  const resolving = useClientState((s) => !!s.autoPreview);
  const instant = autoAvailable ? autoMode === "instant" : model?.capabilities?.instant === true;
  const imageUnsupported = (instant || (autoAvailable && autoMode === "manual" && model?.capabilities?.instant === true))
    && model?.capabilities?.instant === true
    && model.input?.includes("image") !== true;
  const modelName = model ? (model.capabilities?.instant ? t("instant.name") : model.name) : undefined;
  const modelTooltip = autoAvailable && autoMode !== "manual"
    ? autoMode === "instant"
      ? `${t("instant.name")} · ${t("instant.billNote")}`
      : autoMode === "auto"
        ? `${t("auto.name")} · ${t("auto.billNote")}`
        : `${tierName(autoMode)}${modelName ? ` · ${modelName}` : ""}`
    : model
      ? instant
        ? `${modelName} · ${t("instant.billNote")}`
        : `${modelName} · ${model.provider}`
      : t("composer.model");
  const restore = useClientState((s) => s.draftRestore);
  const cwd = useClientState((s) => s.activeCwd);
  const control = useClientState((s) => s.control);
  /** Another client controls this conversation (ADR 0047): the box is covered and a click takes it back. */
  const locked = !!control?.controller && !control.you;

  // The draft belongs to the TabSession on the desktop (ADR 0066 §2.2) and is plain local state everywhere else.
  const [text, setText] = useDraftField("text", "");
  const [images, setImages] = useDraftField("images", []);
  /** Files dragged in (desktop): absolute paths, sent as @ mentions in front of the text. */
  const [refs, setRefs] = useDraftField("refs", []);
  const [pastes, setPastes] = useDraftField("pastes", []);
  const [expandedPaste, setExpandedPaste] = useState<number>();
  const [dragging, setDragging] = useState(false);
  const [popover, setPopover] = useState(false);
  const [queueExpanded, setQueueExpanded] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const ringBtn = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const imagesRef = useRef(images);
  imagesRef.current = images;

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, MAX_HEIGHT_PX)}px`;
  }, [text]);

  useEffect(() => {
    if (!restore) {
      consumedRestores.delete(client); // a new session counts `seq` from 1 again
      return;
    }
    if (consumedRestores.get(client) === restore.seq) return;
    consumedRestores.set(client, restore.seq);
    if (restore.text) setText((cur) => (cur.trim() ? `${cur}\n${restore.text}` : restore.text));
    if (restore.refs?.length) setRefs((cur) => [...cur, ...restore.refs!.filter((p) => !cur.includes(p))]);
    if (restore.images?.length) setImages((cur) => [...cur, ...restore.images!].slice(0, MAX_IMAGES));
    area.current?.focus();
  }, [client, restore]);

  /**
   * Decodes and adds pictures. All attachments travel in one frame, so each new picture gets an equal share of what the frame
   * has left; what exceeds the count or the budget is reported, the rest still attach.
   */
  const attach = async (files: File[]) => {
    if (!files.length) return;
    const st = client.getState();
    const active = st.model;
    const inInstant = st.desktopAuto?.available ? (st.desktopAuto.mode === "instant" || st.desktopAuto.mode === "manual") : active?.capabilities?.instant === true;
    if (inInstant && active?.capabilities?.instant && active.input?.includes("image") !== true) {
      actions.notify(t("instant.textOnly"));
      return;
    }
    const room = MAX_IMAGES - imagesRef.current.length;
    if (files.length > room) actions.notify(t("attach.tooMany", { n: MAX_IMAGES }));
    const wanted = files.slice(0, Math.max(0, room));
    const added: ImageRef[] = [];
    for (const [i, file] of wanted.entries()) {
      const used = [...imagesRef.current, ...added].reduce((n, im) => n + im.data.length, 0);
      const share = Math.floor((FRAME_BUDGET_CHARS - used) / (wanted.length - i));
      if (share < MIN_IMAGE_CHARS) {
        actions.notify(t("attach.tooBig"));
        break;
      }
      try {
        added.push(await prepareImage(file, share));
      } catch {
        actions.notify(t("attach.failed"));
      }
    }
    if (added.length) setImages((cur) => [...cur, ...added].slice(0, MAX_IMAGES));
  };

  // Drop anywhere on the page, not only on the box.
  useEffect(() => {
    let depth = 0;
    const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
    const enter = (e: DragEvent) => hasFiles(e) && (depth++, setDragging(true));
    const leave = (e: DragEvent) => hasFiles(e) && --depth <= 0 && ((depth = 0), setDragging(false));
    const over = (e: DragEvent) => hasFiles(e) && e.preventDefault();
    const drop = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      setDragging(false);
      // On the desktop a file dropped on the sidebar opens a chat in its folder (drop.ts); its pictures are not for this box.
      const toSidebar = e.target instanceof Element && e.target.closest(`[data-drop="${WORKSPACE_DROP}"]`) !== null;
      if (!toSidebar) void attach(imageFiles(e.dataTransfer));
    };
    document.addEventListener("dragenter", enter);
    document.addEventListener("dragleave", leave);
    document.addEventListener("dragover", over);
    document.addEventListener("drop", drop);
    return () => {
      document.removeEventListener("dragenter", enter);
      document.removeEventListener("dragleave", leave);
      document.removeEventListener("dragover", over);
      document.removeEventListener("drop", drop);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const draft = text.trim();
  const hasInput = !!draft || images.length > 0 || refs.length > 0 || pastes.length > 0;
  const previews = previewItemsFromRefs(images, (i) => t("preview.image", { n: i + 1 }));
  const mode = (streaming || resolving) ? (streaming && hasInput ? "steer" : streaming && queue.length ? "deliver" : "stop") : "send";
  const blocked = readOnly || reconnecting || (!!control && !control.you);
  const canInject = streaming && ready && !blocked;
  const firstQueued = queue[0];

  const removePaste = (index: number) => {
    setPastes((cur) => cur.filter((_, i) => i !== index));
    setExpandedPaste((cur) => cur === index ? undefined : cur !== undefined && cur > index ? cur - 1 : cur);
  };

  const restorePaste = (index: number) => {
    const el = area.current;
    const paste = pastes[index];
    if (blocked || !el || paste === undefined) return;
    el.setRangeText(paste, el.selectionStart, el.selectionEnd, "end");
    setText(el.value);
    removePaste(index);
    el.focus();
  };

  const submit = (inject = false) => {
    if (blocked || resolving || (inject && !canInject)) return;
    if (hasInput) {
      if (images.length && imageUnsupported) {
        actions.notify(t("instant.textOnly"));
        return;
      }
      const sent = images;
      const message = composePasteMessage(mentionText(cwd ?? "", refs), draft, pastes);
      setText("");
      setImages([]);
      setRefs([]);
      setPastes([]);
      setExpandedPaste(undefined);
      void (inject ? actions.injectNow(message, sent) : actions.send(message, sent));
    } else if (streaming && queue.length) void actions.deliverQueueNow();
  };
  const onButton = () => {
    if (!blocked) mode === "stop" ? void actions.stop() : submit();
  };

  const BUTTON = {
    send: { icon: <ArrowUpIcon />, title: t("composer.send") },
    steer: { icon: <ArrowUpIcon />, title: t("composer.steer") },
    deliver: { icon: <BoltIcon />, title: t("composer.deliver") },
    stop: { icon: <StopIcon />, title: t("composer.stop") },
  }[mode];

  return (
    <div id="composer-wrap" className={dragging ? "dragging" : undefined}>
      {(images.length > 0 || refs.length > 0 || pastes.length > 0 || dragging) && (
        <div className="att-tray">
          {refs.map((path) => (
            <div key={path} className="att-ref" title={path}>
              <FileIcon className="i" />
              <span>{baseName(path)}</span>
              <button type="button" title={t("attach.removeRef")} aria-label={t("attach.removeRef")} onClick={() => setRefs((cur) => cur.filter((p) => p !== path))}>
                <CloseIcon />
              </button>
            </div>
          ))}
          {images.map((im, i) => (
            <div key={i} className="att-thumb">
              <ImageZoom items={previews} index={i} className="att-thumb-zoom">
                <img alt="" src={`data:${im.mimeType};base64,${im.data}`} />
              </ImageZoom>
              <button type="button" title={t("attach.remove")} aria-label={t("attach.remove")} onClick={() => setImages((cur) => cur.filter((_, k) => k !== i))}>
                <CloseIcon />
              </button>
            </div>
          ))}
          {pastes.map((paste, i) => (
            <PasteCard
              key={i}
              text={paste}
              index={i}
              expanded={expandedPaste === i}
              blocked={blocked}
              onToggle={() => setExpandedPaste((cur) => cur === i ? undefined : i)}
              onRemove={() => removePaste(i)}
              onRestore={() => restorePaste(i)}
            />
          ))}
          {dragging && <div className="att-drop">{t(desktop ? "attach.dropDesktop" : "attach.drop")}</div>}
        </div>
      )}
      {queue.length > 0 && (
        <div className="queue" aria-label={t("composer.queueAria")}>
          {queue.length === 1 && firstQueued ? (
            <div className="queue-row">
              <span className="queue-tag">{t(firstQueued.mode === "followUp" ? "composer.queuedFollowUp" : "composer.queuedLabel")}</span>
              <span className="queue-text" title={firstQueued.text}>{firstQueued.text}</span>
              <span className="queue-actions">
                <button type="button" className="queue-btn" disabled={blocked} title={t("composer.recall")} onClick={() => void actions.removeQueued(0, true)}>
                  {t("composer.queueEdit")}
                </button>
                <button type="button" className="queue-btn" disabled={blocked} title={t("composer.queueDeleteTitle")} onClick={() => void actions.removeQueued(0, false)}>
                  {t("composer.queueDelete")}
                </button>
                {canInject && (
                  <button type="button" className="queue-btn steer inject-now" title={t("composer.deliver")} onClick={() => void actions.deliverQueueNow()}>
                    <BoltIcon /> {t("composer.inject")}
                  </button>
                )}
              </span>
            </div>
          ) : (
            <>
              <div className="queue-head" data-expanded={queueExpanded || undefined}>
                <button
                  type="button"
                  className="queue-toggle"
                  aria-expanded={queueExpanded}
                  title={t(queueExpanded ? "composer.queueCollapse" : "composer.queueExpand")}
                  onClick={() => setQueueExpanded((v) => !v)}
                >
                  <ChevronDown className="i queue-chev" aria-hidden="true" />
                  <span>{t("composer.queuedPrompts")}</span>
                  <span className="queue-count">({queue.length})</span>
                  {!queueExpanded && firstQueued && <span className="queue-preview">{firstQueued.text}</span>}
                </button>
                <span className="queue-actions">
                  <button type="button" className="queue-btn" onClick={() => setQueueExpanded((v) => !v)}>
                    {t(queueExpanded ? "composer.queueCollapse" : "composer.queueExpand")}
                  </button>
                  {canInject && (
                    <button type="button" className="queue-btn steer inject-now" title={t("composer.deliver")} onClick={() => void actions.deliverQueueNow()}>
                      <BoltIcon /> {t("composer.inject")}
                    </button>
                  )}
                </span>
              </div>
              {queueExpanded && (
                <div className="queue-list">
                  {queue.map((q, i) => (
                    <div key={`${i}:${q.text}`} className="queue-item">
                      <span className="queue-badge" data-mode={q.mode}>{t(q.mode === "followUp" ? "composer.queuedFollowUp" : "composer.queuedLabel")}</span>
                      <span className="queue-text" title={q.text}>{q.text}</span>
                      <span className="queue-actions">
                        <button type="button" className="queue-btn" disabled={blocked} title={t("composer.recall")} onClick={() => void actions.removeQueued(i, true)}>
                          {t("composer.queueEdit")}
                        </button>
                        <button type="button" className="queue-btn" disabled={blocked} title={t("composer.queueDeleteTitle")} onClick={() => void actions.removeQueued(i, false)}>
                          {t("composer.queueDelete")}
                        </button>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
      <form
        id="composer"
        data-has-queue={queue.length > 0 || undefined}
        autoComplete="off"
        onSubmit={(e) => {
          e.preventDefault();
          onButton();
        }}
      >
        {FEATURES.attachButton && !imageUnsupported && (
          <>
            <button type="button" className="icon" title={t("composer.attach")} aria-label={t("composer.attach")} onClick={() => picker.current?.click()}>
              <PlusIcon />
            </button>
            <input
              ref={picker}
              type="file"
              accept="image/*"
              multiple
              hidden
              onChange={(e) => {
                const files = imageFiles({ files: e.currentTarget.files } as DataTransfer);
                e.currentTarget.value = ""; // the same picture can be picked again
                if (files.length) void attach(files);
              }}
            />
          </>
        )}
        <textarea
          ref={area}
          rows={1}
          value={text}
          readOnly={blocked || resolving}
          placeholder={streaming ? t("composer.placeholderBusy") : t("composer.placeholder")}
          onChange={(e) => setText(e.target.value)}
          onPaste={(e) => {
            const files = imageFiles(e.clipboardData);
            if (files.length) {
              e.preventDefault();
              void attach(files);
              return;
            }
            if (blocked || resolving) return;
            const el = e.currentTarget;
            const paste = foldedPaste(e.clipboardData.getData("text/plain"), el.value, el.selectionStart);
            if (paste === undefined) return;
            e.preventDefault();
            setPastes((cur) => [...cur, paste]);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit(streaming && (e.ctrlKey || e.metaKey));
            }
          }}
        />
        <button ref={ringBtn} type="button" className="icon" aria-haspopup="dialog" aria-label={modelTooltip} title={modelTooltip} onClick={(e) => (e.stopPropagation(), setPopover((v) => !v))}>
          <Ring state={resolving ? "work" : ringState} level={instant ? "off" : autoAvailable && autoMode === "auto" ? "auto" : level} spin={ringPulse} />
        </button>
        <button type="submit" id="send" data-mode={mode} title={BUTTON.title} aria-label={BUTTON.title} disabled={blocked || (!resolving && mode === "send" && !hasInput)}>
          {BUTTON.icon}
        </button>
      </form>
      {popover && <ModelPopover anchor={ringBtn} onClose={() => setPopover(false)} />}
      {locked && control?.controller && <ControlLock controller={control.controller} onTakeOver={() => void actions.takeControl()} />}
    </div>
  );
}
