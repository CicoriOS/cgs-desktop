export type Tone = "ok" | "warn" | "high";
export const toneOf = (percent: number): Tone => (percent >= 80 ? "high" : percent >= 50 ? "warn" : "ok");
