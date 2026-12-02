import type { loginZh } from "./login.zh";

export const loginEn: Record<keyof typeof loginZh, string> = {
  "login.title": "Sign in to CGS",
  "login.lead": "Sign in to use every model Cicori Good Service offers.",
  "login.signIn": "Sign in with browser",

  "login.progress.title": "Creating the login session",
  "login.step.creating": "Creating the session",

  "login.waiting.title": "Approve in your browser",
  "login.waiting.body": "The sign-in page has opened. Sign in with your CGS account in the browser and approve this device.",
  "login.waiting.code": "Device code",
  "login.waiting.link": "Verification link",
  "login.waiting.open": "Open browser",
  "login.waiting.status": "Waiting for approval…",
  "login.waiting.remaining": "{time} left",

  "login.done.title": "Signed in",
  "login.done.account": "Signed in as {name}",
  "login.done.body": "Opening CGS Desktop…",

  "login.error.title": "Sign-in was not completed",
  "login.retry": "Retry",
  "login.back": "Back",

  "login.err.network": "Cannot reach the server; check the network and try again.",
  "login.err.timeout": "The server did not answer in time; try again.",
  "login.err.rate_limited": "Too many requests; try again later.",
  "login.err.server": "The server is temporarily unavailable; try again later.",
  "login.err.bad_response": "The server sent an unrecognised response.",
  "login.err.rejected": "The server rejected the request.",
  "login.err.denied": "The sign-in request was denied.",
  "login.err.expired": "The sign-in link expired; start again.",
  "login.err.cancelled": "Cancelled.",
  "login.err.models": "Could not fetch the model list; check the network and try again.",
  "login.err.device_limit": "Device limit reached for your account; remove an older device in the web console and retry.",
  "login.err.inactive_account": "Your account is inactive or suspended.",
  "login.err.internal": "Something went wrong during sign-in; try again.",
  "login.err.invalid_request": "The request was invalid; try again.",
  "login.err.configure_failed": "Signed in, but the local service did not start. Restart CGS Desktop.",
  "login.err.link_down": "The connection to the local service is down; try again.",
  "login.err.link_not_ready": "The local service is not ready yet; try again.",
  "login.err.call_failed": "The local service call failed.",
  "login.err.unknown_method": "The local service is an older version; update the CGS CLI.",
  "login.err.unknown": "Sign-in failed ({code}).",
};
