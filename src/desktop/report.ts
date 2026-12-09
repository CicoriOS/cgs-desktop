export interface ReportContext {
  error_code: string;
  connection_id: string | null;
  generation: number | null;
  request_id: string | null;
  session_id?: string;
}

export interface ReportTarget {
  sessionPath?: string;
  sessionId?: string;
  context?: ReportContext;
}

export interface ReportScreenshot {
  dataUrl: string;
  sizeBytes: number;
}

export interface DesktopReport {
  captureScreenshot(): Promise<ReportScreenshot>;
  prepare(target: ReportTarget): Promise<{ id: string; sizeBytes: number; items: { name: string; sizeBytes: number }[] }>;
  submit(report: { id: string; title: string; body: string; screenshots: string[] }): Promise<{ ticket_id: number; ticket_no: string }>;
  discard(id: string): Promise<void>;
}

const TRANSPORT_CODES = /\b(?:gateway_(?:stream_(?:unknown|expired|lost)|replay_gap|seq_mismatch|closed|stopped|(?:ws_|connection_|stream_)?(?:timeout|disconnected|interrupted)|protocol_error)|daemon_ipc_closed|ws_(?:fatal(?:_disconnect)?|(?:connection_)?(?:closed|disconnected))|connection_(?:reset|lost|closed|interrupted)|transport_(?:closed|disconnected)|econnreset|epipe|enetunreach|ehostunreach)\b/i;
const TRANSPORT_MESSAGES: readonly (readonly [RegExp, string])[] = [
  [/request is unknown to gateway on reconnect/i, "gateway_stream_unknown"],
  [/server replay buffer overflowed while disconnected/i, "gateway_replay_gap"],
  [/\bGatewayMuxClient (?:is )?stopped\b/i, "gateway_stopped"],
  [/\bDaemon gateway (?:IPC (?:is )?closed|IPC send failed)\b/i, "daemon_ipc_closed"],
  [/\bDaemon gateway transport closed\b/i, "gateway_closed"],
  [/\bExpected seq \d+, got \d+\b/i, "gateway_seq_mismatch"],
  [/\b(?:gateway|ws|websocket|transport)\b[^\n]{0,100}\b(?:fatal disconnect|disconnected|connection reset|closed unexpectedly|abnormal closure)\b/i, "transport_disconnected"],
  [/\b(?:fatal(?:ly)? (?:closed|disconnected)|(?:closed|disconnected) abnormally)\b[^\n]{0,80}\b(?:gateway|ws|websocket|transport)\b/i, "transport_disconnected"],
];

/** omp stores transport failures as message text. Report explicit correlation values only; never guess from adjacent logs. */
export function streamReportContext(error: string | undefined): ReportContext | undefined {
  if (!error) return undefined;
  const errorCode = TRANSPORT_CODES.exec(error)?.[0]?.toLowerCase()
    ?? TRANSPORT_MESSAGES.find(([message]) => message.test(error))?.[1]
    ?? (/\bconnection[_-]?id\b/i.test(error) && /\b(?:fatal disconnect|disconnected|closed unexpectedly|connection reset)\b/i.test(error) ? "transport_disconnected" : undefined);
  if (!errorCode) return undefined;
  const value = (pattern: RegExp) => pattern.exec(error)?.[1] ?? null;
  const generation = value(/\b(?:generation|gen)["']?\s*[:=]\s*["']?(\d{1,15})\b/i);
  return {
    error_code: errorCode,
    connection_id: value(/\b(?:connection[_-]?id|conn)["']?\s*[:=]\s*["']?([\w-]{1,128})(?![\w-])/i),
    generation: generation === null ? null : Number(generation),
    request_id: value(/\b(?:request[_-]?id|req)["']?\s*[:=]\s*["']?([\w-]{1,128})(?![\w-])/i),
  };
}
