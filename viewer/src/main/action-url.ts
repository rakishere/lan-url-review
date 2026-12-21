// Detects URLs that likely perform an action when opened (sign-out, unsubscribe, one-time
// links, confirmations). The live pane does not auto-load these; the reviewer must click.

const RULES: Array<[RegExp, string]> = [
  [/log[-_]?(out|off)|sign[-_]?(out|off)/i, 'sign-out'],
  [/unsubscribe|opt[-_]?out/i, 'unsubscribe'],
  [/one[-_]?time|magic[-_]?link|\botp\b|passwordless/i, 'one-time link'],
  [/reset[-_]?password|password[-_]?reset|\breset\b/i, 'password reset'],
  [/confirm|verify|verification|activate|activation/i, 'confirmation/verification'],
  [/\b(delete|remove|cancel|revoke|deactivate)\b/i, 'delete/cancel'],
  [/\b(approve|accept|decline|reject)\b|invit(e|ation)/i, 'approve/accept'],
  [/[?&](token|code|key|ticket|nonce|otp|sig|signature|auth|session|state)=/i, 'contains a token'],
];

export function actionUrlReason(rawUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return 'not a valid address';
  }
  const target = decodeSafe(u.pathname + u.search);
  for (const [re, label] of RULES) if (re.test(target)) return label;
  return null;
}

function decodeSafe(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
