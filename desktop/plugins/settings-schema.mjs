const text = (value) => typeof value === "string" && value.length <= 2048;
const descriptionOf = (value) => {
  if (value !== undefined && !text(value)) throw new TypeError("Invalid plugin setting description");
  return value;
};

export function parseSettings(sections) {
  const controls = new Map();
  let count = 0;
  function group(rows, depth) {
    if (depth > 8 || !Array.isArray(rows) || rows.length > 64) throw new TypeError("Invalid plugin settings layout");
    return rows.map((node) => {
      if (++count > 512) throw new TypeError("Plugin settings schema too large");
      const { kind, id, label, value, description } = node;
      if (kind === "section" || kind === "card" || kind === "accordion") {
        return { kind, title: title(node.title), controls: group(node.controls, depth + 1) };
      }
      if (kind === "tabs") return { kind, title: title(node.title), tabs: sectionsOf(node.tabs, depth + 1) };
      if (kind === "grid" || kind === "list") {
        if (!Array.isArray(node.items) || node.items.length > 256) throw new TypeError("Invalid plugin settings items");
        return { kind, label: title(label), items: node.items.map((item) => ({ label: title(item.label), description: descriptionOf(item.description) })) };
      }
      if (kind === "progress" && finite(value, 0, 1)) return { kind, label: title(label), value, description: descriptionOf(description) };
      if (!text(id) || !id || controls.has(id) || !text(label)) throw new TypeError("Invalid or duplicate plugin settings control");
      const base = { id, kind, label, description: descriptionOf(description) };
      let control;
      if (kind === "switch" && typeof value === "boolean") control = { ...base, value };
      else if (kind === "button" && text(node.buttonLabel)) control = { ...base, buttonLabel: node.buttonLabel };
      else if (kind === "input" && text(value) && (node.secret === undefined || typeof node.secret === "boolean")) {
        control = { ...base, value, placeholder: descriptionOf(node.placeholder),
          ...(node.secret !== undefined && { secret: node.secret }) };
      }
      else if (kind === "slider" && Number.isFinite(node.min) && Number.isFinite(node.max) && node.max > node.min &&
               finite(value, node.min, node.max) && finite(node.step, Number.EPSILON, node.max - node.min)) {
        control = { ...base, value, min: node.min, max: node.max, step: node.step };
      } else if (kind === "select" && text(value) && Array.isArray(node.options) && node.options.length <= 64) {
        const options = node.options.map((option) => ({ value: title(option.value), label: title(option.label) }));
        if (!options.some((option) => option.value === value) || new Set(options.map((option) => option.value)).size !== options.length) {
          throw new TypeError("Invalid plugin settings selection");
        }
        control = { ...base, value, options };
      } else throw new TypeError("Invalid plugin settings control");
      controls.set(id, control);
      return control;
    });
  }
  function sectionsOf(rows, depth) {
    if (!Array.isArray(rows) || rows.length > 32) throw new TypeError("Invalid plugin settings sections");
    return rows.map((section) => ({ title: title(section.title), controls: group(section.controls, depth) }));
  }
  return { schema: sectionsOf(sections, 0), controls };
}

function title(value) {
  if (!text(value)) throw new TypeError("Invalid plugin settings label");
  return value;
}
const finite = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;

export function settingsAction(controls, action) {
  const control = controls.get(action?.id);
  const value = action?.value;
  if (control) {
    if (control.kind === "button" && value === undefined) return { id: control.id };
    if (control.kind === "switch" && typeof value === "boolean" ||
        control.kind === "input" && text(value) ||
        control.kind === "slider" && finite(value, control.min, control.max) ||
        control.kind === "select" && control.options.some((option) => option.value === value)) return { id: control.id, value };
  }
  throw new Error("Invalid plugin settings action");
}
