import { ChevronLeft, ChevronRight } from "lucide-react";
import { type CSSProperties, type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopAutoMode, ModelPicker, ThinkingLevel } from "../../core/types";
import { useActions, useClientState } from "../client-context";
import { CheckIcon } from "../icons";
import { AUTO_TIERS, type AutoTier, isHot, levelColor, levelName, tierColor, tierName } from "../ring";
import { useT } from "../../i18n";

/** Off, then Auto (omp picks the effort per turn), then the efforts the live model offers, low to high. */
function ThinkingSlider({ steps, current, onPick }: { steps: string[]; current: string; onPick: (level: string) => void }) {
  const t = useT();
  const at = Math.max(0, steps.indexOf(current));
  const [value, setValue] = useState(at);
  useEffect(() => setValue(at), [at]);
  const last = Math.max(1, steps.length - 1);
  const step = steps[value] ?? "auto";
  const c1 = levelColor(step);
  const style = { "--t": String(value / last), "--c1": c1, "--c2": `color-mix(in srgb, ${c1} 45%, #fff)` } as CSSProperties;
  return (
    <div className="think">
      <div className="think-now">
        {t("pop.effort")}<b>{levelName(step)}</b>
      </div>
      <div className={`sl${isHot(step) ? " hot" : ""}`} style={style}>
        <span className="sand" aria-hidden />
        <input
          type="range"
          min={0}
          max={steps.length - 1}
          step={1}
          value={value}
          aria-label={t("pop.thinking")}
          aria-valuetext={levelName(step)}
          onChange={(e) => setValue(Number(e.currentTarget.value))}
          onPointerUp={(e) => {
            const picked = steps[Number(e.currentTarget.value)] ?? "auto";
            if (picked !== current) onPick(picked);
          }}
          onKeyUp={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Home" || e.key === "End" || e.key === "PageUp" || e.key === "PageDown") {
              const picked = steps[Number(e.currentTarget.value)] ?? "auto";
              if (picked !== current) onPick(picked);
            }
          }}
        />
        <div className="ticks">
          {steps.map((l, i) => (
            <span key={l} style={{ "--t": String(i / last) } as CSSProperties}>
              {levelName(l)}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

function AutoTierSlider({ current, onPick }: { current: AutoTier; onPick: (tier: AutoTier) => void }) {
  const t = useT();
  const at = Math.max(0, AUTO_TIERS.indexOf(current));
  const [value, setValue] = useState(at);
  useEffect(() => setValue(at), [at]);
  const last = AUTO_TIERS.length - 1;
  const step = AUTO_TIERS[value] ?? "auto";
  const c1 = tierColor(step);
  const style = { "--t": String(value / last), "--c1": c1, "--c2": `color-mix(in srgb, ${c1} 45%, #fff)` } as CSSProperties;
  const commit = (idx: number) => {
    const picked = AUTO_TIERS[idx];
    if (picked && picked !== current) onPick(picked);
  };
  return (
    <div className="think">
      <div className="think-now">
        {t("pop.mode")}<b>{tierName(step)}</b>
      </div>
      <div className={`sl auto-sl${step === "mad_dog" ? " hot" : ""}`} style={style}>
        <span className="sand" aria-hidden />
        <input
          type="range"
          min={0}
          max={last}
          step={1}
          value={value}
          aria-label={t("auto.sliderAria")}
          aria-valuetext={tierName(step)}
          onChange={(e) => setValue(Number(e.currentTarget.value))}
          onPointerUp={(e) => commit(Number(e.currentTarget.value))}
          onKeyUp={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Home" || e.key === "End" || e.key === "PageUp" || e.key === "PageDown") {
              commit(Number(e.currentTarget.value));
            }
          }}
        />
        <div className="ticks">
          {AUTO_TIERS.map((tier, i) => (
            <button
              key={tier}
              type="button"
              className="tick-btn"
              aria-pressed={tier === current}
              title={tier === "instant" ? t("instant.billNote") : tier === "auto" ? t("auto.billNote") : undefined}
              style={{ "--t": String(i / last) } as CSSProperties}
              onClick={() => {
                setValue(i);
                commit(i);
              }}
            >
              <span>{tierName(tier)}</span>
              {tier === "instant" && <span className="tier-free">{t("instant.free")}</span>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Thinking effort and model picker, anchored above (or below) the ring button. Picking a model keeps the card open with the new model's efforts. */
export function ModelPopover({ anchor, onClose }: { anchor: RefObject<HTMLElement | null>; onClose: () => void }) {
  const t = useT();
  const actions = useActions();
  const configured = useClientState((s) => s.thinking.configured);
  const model = useClientState((s) => s.model);
  const desktopAuto = useClientState((s) => s.desktopAuto);
  const autoAvailable = desktopAuto?.available === true;
  const autoMode: DesktopAutoMode = desktopAuto?.mode ?? "manual";
  const instant = autoAvailable ? autoMode === "instant" : model?.capabilities?.instant === true;
  const [manualOpen, setManualOpen] = useState(false);
  const [levels, setLevels] = useState<ThinkingLevel[]>();
  const [picker, setPicker] = useState<ModelPicker>();
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string>();
  const box = useRef<HTMLDivElement>(null);
  const manualButton = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const submenu = autoAvailable && manualOpen;
  const showList = !autoAvailable || submenu;
  const showThinking = !submenu && !instant && (!autoAvailable || autoMode === "manual");

  useEffect(() => {
    setManualOpen(false);
    setQuery("");
  }, [autoAvailable]);

  useEffect(() => {
    if (!showThinking) return;
    let active = true;
    setLevels(undefined);
    void actions.thinkingLevels().then((lv) => { if (active) setLevels(lv); }, (e) => {
      if (active) setError(e instanceof Error ? e.message : String(e));
    });
    return () => { active = false; };
  }, [actions, showThinking, model?.id, model?.provider]);

  useEffect(() => {
    if (!showList) return;
    let active = true;
    const timer = setTimeout(() => {
      void actions.pickerRows(query || undefined).then((pk) => {
        if (active) setPicker(pk);
      }, (e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    }, query ? 180 : 0);
    return () => { active = false; clearTimeout(timer); };
  }, [actions, showList, query, model?.id, model?.provider]);

  function back() {
    setManualOpen(false);
    setQuery("");
    setPicker(undefined);
    setError(undefined);
    restoreFocus.current = true;
  }

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (!box.current?.contains(e.target as Node) && !anchor.current?.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (submenu) back();
      else onClose();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [anchor, onClose, submenu]);

  // Anchored to the ring button: above it when there is room, else below, clamped to the viewport.
  useLayoutEffect(() => {
    if (restoreFocus.current) {
      restoreFocus.current = false;
      manualButton.current?.focus();
    }
    const el = box.current;
    const a = anchor.current?.getBoundingClientRect();
    if (!el || !a) return;
    const { offsetWidth: w, offsetHeight: h } = el;
    const above = a.top - h - 8;
    el.style.left = `${Math.max(8, Math.min(a.right - w, innerWidth - w - 8))}px`;
    el.style.top = `${above >= 8 ? above : Math.min(a.bottom + 8, Math.max(8, innerHeight - h - 8))}px`;
  });

  const steps = ["off", "auto", ...(levels ?? []).filter((l) => l !== "off")];
  const freeRows = autoAvailable ? [] : picker?.rows.filter((r) => r.capabilities?.instant) ?? [];
  const otherRows = picker?.rows.filter((r) => !r.capabilities?.instant) ?? [];
  const recent = picker?.rows.slice(0, picker.recent).filter((r) => !r.capabilities?.instant).length ?? 0;
  const rows = [...freeRows, ...otherRows];
  return (
    <div id="popover" ref={box} role="dialog" aria-label={t("pop.aria")}>
      {!submenu && autoAvailable && autoMode !== "manual" ? (
        <>
          <h4>{t("pop.autoMode")}</h4>
          <AutoTierSlider current={autoMode} onPick={(tier) => void actions.setDesktopAuto(tier)} />
        </>
      ) : (
        showThinking && (
          <>
            <h4>{t("pop.thinking")}</h4>
            {levels ? <ThinkingSlider steps={steps} current={configured} onPick={(l) => void actions.setThinking(l as ThinkingLevel | "auto")} /> : <div className="muted pad">{error ?? t("common.loading")}</div>}
          </>
        )
      )}
      {submenu ? (
        <button type="button" className="mrow" onClick={back} aria-label={t("right.back")}>
          <ChevronLeft className="i" aria-hidden="true" />{t("pop.specifyMain")}
        </button>
      ) : <h4>{t("pop.model")}</h4>}
      {!showList ? (
        <div>
          <button type="button" className="mrow" aria-pressed={autoMode !== "manual"} title={t("auto.billNote")} onClick={() => void actions.setDesktopAuto("auto")}>
            <span className="n">{t("auto.name")}</span>
            <span className="billing">{t("pop.autoBilling")}</span>
            <span className="ck">{autoMode !== "manual" && <CheckIcon />}</span>
          </button>
          <button type="button" className="mrow" ref={manualButton} onClick={() => setManualOpen(true)}>
            <span className="n">{t("pop.specifyMain")}</span>
            {autoMode === "manual" && <span className="ck"><CheckIcon /></span>}
            <ChevronRight className="i" aria-hidden="true" />
          </button>
        </div>
      ) : (
        <>
          <input className="search" autoFocus={submenu} placeholder={t("pop.search")} value={query} onChange={(e) => setQuery(e.target.value)} />
          <div>
            {rows.map((r, i) => {
              const display = r.capabilities?.instant ? t("instant.name") : (r.name || r.id);
              return (
                <div key={`${r.provider}/${r.id}/${r.role ?? ""}`}>
                  {i === freeRows.length + recent && i > 0 && <div className="sep" />}
                  <button type="button" className="mrow" onClick={() => {
                    if (submenu) back();
                    void actions.setModel(r.provider, r.id, r.role);
                  }}>
                    <span className="n">{display}</span>
                    <span className="p">{r.capabilities?.instant ? <span className="tier-free">{t("instant.free")}</span> : r.provider}</span>
                    <span className="ck">{(!submenu || autoMode === "manual") && r.current && <CheckIcon />}</span>
                  </button>
                  {r.capabilities?.instant && <p className="instant-model-note">{t("instant.billNote")}</p>}
                </div>
              );
            })}
            {picker && !rows.length && <div className="muted pad">{t("pop.none")}</div>}
            {!picker && <div className="muted pad">{error ?? t("common.loading")}</div>}
          </div>
        </>
      )}
    </div>
  );
}
