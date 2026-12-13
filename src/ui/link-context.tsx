import { createContext, type ReactNode, useContext } from "react";

/** One symbol of the device fingerprint, named in both dictionaries (connect/connection.ts builds these). */
export interface LinkMark {
  readonly emoji: string;
  readonly zh: string;
  readonly en: string;
}

/** What this page's link to the device looks like, for the right side bar's Connection tab. Absent outside the Connect page. */
export interface LinkSnapshot {
  deviceName?: string;
  files?: boolean;
  /** The path the session actually uses; undefined before the first ready and while the link is down. */
  mode?: "p2p" | "relay";
  /** Where traffic goes: the P2P peer's `ip:port proto` when the path is P2P, the relay endpoint only over the relay. */
  address?: string;
  /** The device identity the user confirmed; empty until the handshake shows it. */
  fingerprint: readonly LinkMark[];
}

const Ctx = createContext<LinkSnapshot | undefined>(undefined);

export function LinkProvider({ link, children }: { link: LinkSnapshot; children: ReactNode }) {
  return <Ctx.Provider value={link}>{children}</Ctx.Provider>;
}

export function useLink(): LinkSnapshot | undefined {
  return useContext(Ctx);
}
