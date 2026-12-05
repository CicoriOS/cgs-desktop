let activeContext;

export async function activate(ctx) {
  activeContext = ctx;
  const { storage, ui } = ctx;
  console.log(`Activated ${ctx.plugin.id}`);
  await storage.set("pid", process.pid);
  await storage.set("starts", (storage.get("starts") ?? 0) + 1);
  const render = () => ui.renderSettings([{ title: "Fixture preferences", controls: [
    { kind: "switch", id: "remember", label: "Remember choice", value: storage.get("remember") ?? false },
    { kind: "button", id: "reset", label: "Reset choice", buttonLabel: "Reset" },
  ] }]);
  ui.onSettingsAction(async ({ id, value }) => {
    if (id === "remember") await storage.set(id, value);
    else if (id === "reset") await storage.delete("remember");
    render();
  });
  render();
}

export async function deactivate() {
  const { storage } = activeContext;
  activeContext = undefined;
  await storage.set("stops", (storage.get("stops") ?? 0) + 1);
}
