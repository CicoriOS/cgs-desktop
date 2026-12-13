// The desktop host owns selection, credentials and submission. No message content enters plugin workers.
const copy = {
  zh: {
    title: "自动模式", label: "在对话的模型选择器中使用",
    items: [
      { label: "自动", description: "仅判断下一条消息。分类和工作档可能计费；无可用余额或分类扣费被拒绝时转到即刻。" },
      { label: "手动选档", description: "可直接选择工作档。疯狗档只可手选，自动模式不会选中它。" },
      { label: "指定主智能体模型", description: "退出托管编排，使用设置中的子智能体配置。" },
    ],
  },
  en: {
    title: "Auto", label: "Use the model picker in a conversation",
    items: [
      { label: "Auto", description: "Classifies only your next message. Classification and work tiers may incur charges. With no available balance or a declined classification charge, Auto selects Instant." },
      { label: "Choose a tier", description: "Select any work tier directly. Auto never selects the highest tier." },
      { label: "Choose a main model", description: "Leave managed tiers and use the subagents from your settings." },
    ],
  },
};

export function activate(ctx) {
  function render() {
    const { title, label, items } = ctx.i18n.pick(copy, copy.en);
    ctx.ui.renderSettings([{ title, controls: [{ kind: "list", label, items }] }]);
  }
  render();
  ctx.i18n.onChange(render);
}
