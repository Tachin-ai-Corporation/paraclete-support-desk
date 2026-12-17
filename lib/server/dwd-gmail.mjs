// lib/server/dwd-gmail.mjs: Workspace Domain-Wide Delegation token signer (`iamcredentials.signJwt`),
// Gmail v1 REST operations (`watch`, `history.list`, `messages`, `threads`, `send`, `sendAs`),
// Google Docs read/render helper, multi-inbox header router, and HTML email sanitizer.

import { getGcpAccessToken } from './firestore.mjs';

const IAM_CREDS = 'https://iamcredentials.googleapis.com/v1';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me';
const DOCS_API = 'https://docs.googleapis.com/v1/documents';

const dwdCache = new Map();

/** Exposes lowercase email from `"Name <email>"` or bare email. Pure. */
export function extractEmail(value) {
  const s = String(value || '').trim();
  const angled = /<([^<>\s]+@[^<>\s]+)>/.exec(s);
  if (angled) return angled[1].toLowerCase();
  const bare = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(s);
  return bare ? bare[0].toLowerCase() : '';
}

export function displayName(value) {
  const s = String(value || '').trim();
  const m = /^(.*?)<[^<>\s]+@[^<>\s]+>$/.exec(s);
  return m ? m[1].trim().replace(/^["']|["']$/g, '').trim() : '';
}

function header(headers, name) {
  const h = (headers || []).find((x) => String(x?.name || '').toLowerCase() === name.toLowerCase());
  return h?.value ?? '';
}

function decodeBody(data, contentType) {
  const bytes = Buffer.from(String(data || ''), 'base64url');
  const charset = /charset\s*=\s*"?([^";\s]+)"?/i.exec(contentType || '')?.[1] || 'utf-8';
  try {
    return new TextDecoder(charset.toLowerCase(), { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  }
}

export function decodeHtmlEntities(text) {
  const MAP = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—' };
  return String(text ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : whole;
    }
    return MAP[code.toLowerCase()] ?? whole;
  });
}

export function htmlToText(html) {
  return decodeHtmlEntities(
    String(html ?? '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|head|title)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|ul|ol|h[1-6]|table|blockquote)\s*>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<[^>]+>/g, ''),
  ).replace(/[ \t\u00a0]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/** Strips dangerous tags/attributes from HTML email before sandboxed browser rendering. Pure. */
export function sanitizeEmailHtml(html) {
  return String(html || '')
    .replace(/<(script|iframe|object|embed|form|meta|base|link)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(script|iframe|object|embed|form|meta|base|link)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*["']\s*javascript:[^"']*["']/gi, '$1="#"');
}

/** Parses one full Gmail message into normalized headers, text, sanitized HTML, and attachment descriptors. */
export function parseGmailMessage(raw) {
  const plain = [];
  const html = [];
  const attachments = [];
  const walk = (part) => {
    if (!part) return;
    const type = String(part.mimeType || '').toLowerCase();
    const contentType = header(part.headers, 'Content-Type') || type;
    const disposition = header(part.headers, 'Content-Disposition');
    const isFile = Boolean(part.filename) || /^attachment/i.test(disposition);
    if (Array.isArray(part.parts) && part.parts.length) {
      for (const child of part.parts) walk(child);
    } else if (isFile) {
      attachments.push({
        partId: part.partId || '',
        filename: part.filename || `attachment-${attachments.length + 1}`,
        mimeType: type || 'application/octet-stream',
        size: Number(part.body?.size || 0),
        attachmentId: part.body?.attachmentId || null,
        inline: /^inline/i.test(disposition),
      });
    } else if (type === 'text/plain' && part.body?.data) {
      plain.push(decodeBody(part.body.data, contentType));
    } else if (type === 'text/html' && part.body?.data) {
      html.push(decodeBody(part.body.data, contentType));
    }
  };
  walk(raw?.payload);
  const headers = raw?.payload?.headers || [];
  const rawHtml = html.join('\n').trim();
  const textBody = plain.length ? plain.join('\n').replace(/\r\n/g, '\n').trim() : htmlToText(rawHtml);

  return {
    id: raw?.id || '',
    threadId: raw?.threadId || '',
    historyId: raw?.historyId ? String(raw.historyId) : null,
    labelIds: raw?.labelIds || [],
    snippet: decodeHtmlEntities(raw?.snippet || ''),
    from: header(headers, 'From'),
    to: header(headers, 'To'),
    cc: header(headers, 'Cc'),
    replyTo: header(headers, 'Reply-To'),
    deliveredTo: header(headers, 'Delivered-To'),
    subject: header(headers, 'Subject') || '(no subject)',
    date: header(headers, 'Date'),
    internalDate: raw?.internalDate ? Number(raw.internalDate) : null,
    messageIdHeader: header(headers, 'Message-ID'),
    inReplyTo: header(headers, 'In-Reply-To'),
    references: header(headers, 'References'),
    autoSubmitted: header(headers, 'Auto-Submitted'),
    precedence: header(headers, 'Precedence'),
    listId: header(headers, 'List-Id'),
    mailingList: header(headers, 'Mailing-list'),
    listUnsubscribe: header(headers, 'List-Unsubscribe'),
    xOriginalSender: header(headers, 'X-Original-Sender'),
    returnPath: header(headers, 'Return-Path'),
    xForwardedFor: header(headers, 'X-Forwarded-For'),
    xForwardedTo: header(headers, 'X-Forwarded-To'),
    authenticationResults: header(headers, 'Authentication-Results'),
    arcAuthenticationResults: headers
      .filter((x) => String(x?.name || '').toLowerCase() === 'arc-authentication-results')
      .map((x) => String(x?.value || '')),
    textBody,
    htmlSanitized: rawHtml ? sanitizeEmailHtml(rawHtml) : '',
    attachments,
  };
}

export const BOUNCE_LOCAL = /^(mailer-daemon|postmaster|bounces?)@/i;
export const NO_REPLY_LOCAL = /^(noreply|no-reply|donotreply|do-not-reply|auto-confirm)@/i;
export const AUTOMATED_LOCAL = /^(mailer-daemon|postmaster|noreply|no-reply|donotreply|do-not-reply|auto-confirm|bounces?)@/i;

const BODY_SENDER_RE = /(?:^|\n|--+\s*)\s*(?:From|Reply-To|User\s*Email|Customer\s*Email|Submitter)\s*:\s*([^\r\n]+)/gi;

/**
 * Resolves the effective customer/sender identity across web-form relays (`Reply-To` or
 * `"From: ..."` inside `noreply@` app notification bodies) and Google Group DMARC rewrites
 * (`X-Original-Sender`). Pure.
 */
export function resolveEffectiveSender(msg, { groupAddresses = [] } = {}) {
  const fromEmail = extractEmail(msg?.from);
  const fromName = displayName(msg?.from);
  const replyToEmail = extractEmail(msg?.replyTo);
  const replyToName = displayName(msg?.replyTo);
  const groupSet = new Set(groupAddresses.map(extractEmail).filter(Boolean));
  const isGroup = (addr) => Boolean(addr) && (groupSet.has(addr) || isGroupHeaderMatch(msg, [addr]));

  let candidate = { email: fromEmail, name: fromName, relayedBy: null };
  if (replyToEmail && replyToEmail !== fromEmail && !isGroup(replyToEmail) && !AUTOMATED_LOCAL.test(replyToEmail)) {
    candidate = { email: replyToEmail, name: replyToName || fromName, relayedBy: fromEmail || null };
  } else if (isGroup(fromEmail)) {
    const xOrig = extractEmail(msg?.xOriginalSender);
    if (xOrig && !isGroup(xOrig) && !AUTOMATED_LOCAL.test(xOrig)) {
      const cleanedName = fromName.replace(/\s*'?\s*via\s+.+$/i, '').replace(/^['"]+|['"]+$/g, '').trim();
      candidate = { email: xOrig, name: cleanedName, relayedBy: fromEmail || null };
    }
  }

  if (!candidate.email || AUTOMATED_LOCAL.test(candidate.email) || isGroup(candidate.email)) {
    const bodyHead = String(msg?.textBody || '').slice(0, 2500);
    for (const m of bodyHead.matchAll(BODY_SENDER_RE)) {
      const val = String(m[1] || '').trim();
      const bodyEmail = extractEmail(val);
      if (bodyEmail && !isGroup(bodyEmail) && !AUTOMATED_LOCAL.test(bodyEmail)) {
        return {
          email: bodyEmail,
          name: displayName(val) || '',
          relayedBy: candidate.email || fromEmail || null,
        };
      }
    }
  }
  return candidate;
}

export function isGroupHeaderMatch(msg, groupEmails = []) {
  const ml = String(msg?.mailingList || '').toLowerCase();
  const lid = String(msg?.listId || '').toLowerCase();
  for (const addr of groupEmails.map(extractEmail).filter(Boolean)) {
    const at = addr.lastIndexOf('@');
    if (at <= 0) continue;
    const tag = `<${addr.slice(0, at)}.${addr.slice(at + 1)}>`;
    if (ml.includes(`list ${addr}`) || lid.includes(tag)) return true;
  }
  return false;
}

/**
 * Detects Gmail `SPAM` false positives caused by cascading Google Group relays
 * (`external sender -> alias group -> support group -> agent mailbox`) where the outer group hop
 * rewrites the envelope sender and breaks strict DMARC alignment while upstream ARC hops show the
 * original sender passed SPF/DKIM/DMARC. Pure.
 *
 * @param {object} msg
 * @param {object} [o]
 * @param {string[]} [o.groupAddresses]
 * @param {string[]} [o.trustedRelayAliases]
 * @returns {{isFalsePositive: boolean, isUnconfiguredRelay: boolean, reason: string|null, relayDomain: string|null, matchedAlias: string|null}}
 */
export function detectRelayedGroupDmarcFalsePositive(msg, { groupAddresses = [], trustedRelayAliases = [] } = {}) {
  const none = { isFalsePositive: false, isUnconfiguredRelay: false, reason: null, relayDomain: null, matchedAlias: null };
  const labels = Array.isArray(msg?.labelIds) ? msg.labelIds : [];
  if (!labels.includes('SPAM') || labels.includes('TRASH')) return none;
  if (!isGroupHeaderMatch(msg, groupAddresses)) return none;

  const authRes = String(msg?.authenticationResults || '').toLowerCase();
  if (!authRes.includes('mx.google.com') || !/\bspf=pass\b/.test(authRes) || !/\bdmarc=fail\b/.test(authRes) || !/\barc=pass\b/.test(authRes)) {
    return none;
  }

  const arcHops = Array.isArray(msg?.arcAuthenticationResults) ? msg.arcAuthenticationResults : [];
  const parsedHops = arcHops
    .map((raw, idx) => {
      const s = String(raw || '').toLowerCase();
      const m = /\bi\s*=\s*(\d+)\b/.exec(s);
      return { index: m ? Number(m[1]) : (idx + 1), raw: s };
    })
    .filter((h) => h.raw.includes('mx.google.com') && /\b(?:spf|dkim|dmarc)=/.test(h.raw))
    .sort((a, b) => a.index - b.index);
  if (!parsedHops.length) return none;

  const earliest = parsedHops[0].raw;
  const originAuthenticated = /\bdmarc=pass\b/.test(earliest) || (/\bspf=pass\b/.test(earliest) && /\bdkim=pass\b/.test(earliest));
  if (!originAuthenticated) return none;

  const primaryDomains = new Set(groupAddresses.map((a) => extractEmail(a).split('@')[1]).filter(Boolean));
  let relayDomain = null;
  const arcDomainMatch = /\barc=pass\b[^;]*\b(?:spfdomain|dkdomain)=([a-z0-9.-]+)/i.exec(authRes);
  if (arcDomainMatch && !primaryDomains.has(arcDomainMatch[1].toLowerCase())) {
    relayDomain = arcDomainMatch[1].toLowerCase();
  }
  if (!relayDomain) {
    for (const hop of parsedHops) {
      const dkimMatch = /\bdkim=pass\b[^;]*\bheader\.i=@([a-z0-9.-]+)/i.exec(hop.raw);
      if (dkimMatch && !primaryDomains.has(dkimMatch[1].toLowerCase())) {
        relayDomain = dkimMatch[1].toLowerCase();
        break;
      }
    }
  }
  if (!relayDomain) return none;

  const aliasList = (trustedRelayAliases || []).map(extractEmail).filter(Boolean);
  const recipientHaystack = `${msg?.to || ''},${msg?.cc || ''},${msg?.xOriginalSender || ''}`.toLowerCase();
  const matchedAlias = aliasList.find((alias) => {
    const aliasDom = alias.split('@')[1] || '';
    return aliasDom === relayDomain && (recipientHaystack.includes(alias) || recipientHaystack.includes(`@${relayDomain}`));
  }) || null;

  if (matchedAlias) {
    return {
      isFalsePositive: true,
      isUnconfiguredRelay: false,
      reason: 'relayed_group_dmarc_fail',
      relayDomain,
      matchedAlias,
    };
  }
  return {
    isFalsePositive: false,
    isUnconfiguredRelay: true,
    reason: 'relayed_group_dmarc_fail_unconfigured',
    relayDomain,
    matchedAlias: null,
  };
}

const VOICEMAIL_SENDER_RE = /^(?:voice(?:mail)?(?:[._-]?no[._-]?reply)?|voicemail[._-]?notifications?)@/i;
const VOICEMAIL_SUBJECT_RE = /^(?:new\s+)?(?:voicemail|voice\s+message|missed\s+call|text\s+message)\s+from\b/i;
const TELEPHONY_BODY_CUE_RE = /\b(?:voice\.google\.com|play\s+message|missed\s+a\s+call|voicemail|transcript|callback_email)\b/i;
const PHONE_RE = /(?:\+\d[\d\s().-]{7,}\d|\(\d{3}\)[\s.-]*\d{3}[\s.-]*\d{4}|\d[\d\s().-]{7,}\d)/;
const UNTRANSCRIBED_RE = /^(?:unable\s+to\s+transcribe\b|transcript(?:ion)?\s+(?:not|un)available\b|no\s+transcript(?:ion)?\s+available\b)/i;

/**
 * Extracts caller phone, cleaned speech transcript, playback/callback URL, and message kind from
 * telephony / voicemail / missed-call / SMS relay emails (such as Google Voice). Returns null for
 * ordinary email. Pure.
 *
 * @param {object} msg
 * @returns {{kind: 'voicemail'|'missed_call'|'sms', callerPhone: string|null, callerName: string|null, callbackUrl: string|null, transcript: string, hasTranscript: boolean, isEmptyHangup: boolean}|null}
 */
export function parseVoicemailRelay(msg) {
  const fromEmail = extractEmail(msg?.from || '');
  const xOrigEmail = extractEmail(msg?.xOriginalSender || '');
  const subject = String(msg?.subject || '').trim();
  const body = String(msg?.textBody || '').replace(/\r\n/g, '\n').trim();

  const isTelephonySender = VOICEMAIL_SENDER_RE.test(fromEmail) || VOICEMAIL_SENDER_RE.test(xOrigEmail);
  const isTelephonySubject = VOICEMAIL_SUBJECT_RE.test(subject) && TELEPHONY_BODY_CUE_RE.test(body);
  if (!isTelephonySender && !isTelephonySubject) return null;

  const isVoicemail = /\b(?:voicemail|voice\s+message|play\s+message|transcript)\b/i.test(`${subject}\n${body}`);
  const isSms = /\b(?:new\s+)?text\s+message\s+from\b/i.test(subject);
  const isMissed = /\b(?:new\s+)?missed\s+call\s+from\b|\byou\s+missed\s+a\s+call\s+from\b/i.test(`${subject}\n${body}`);
  const kind = isSms ? 'sms' : (isMissed && !isVoicemail ? 'missed_call' : 'voicemail');

  const subjPhone = PHONE_RE.exec(subject)?.[0]?.trim() || null;
  const bodyPhone = PHONE_RE.exec(body.slice(0, 600))?.[0]?.trim() || null;
  const callerPhone = subjPhone || bodyPhone;

  let callerName = null;
  const subjFromMatch = /\bfrom\s+(.+)$/i.exec(subject);
  if (subjFromMatch) {
    let rawCaller = subjFromMatch[1].replace(/\.$/, '').trim();
    if (callerPhone) rawCaller = rawCaller.replace(callerPhone, '').replace(/[()]/g, '').trim();
    if (rawCaller && /[a-z]/i.test(rawCaller)) callerName = rawCaller;
  }

  const urls = [...body.matchAll(/https:\/\/[^\s<>()]+/gi)].map((m) => m[0]);
  const callbackUrl = urls.find((u) => /^https:\/\/voice\.google\.com\/.+/i.test(u))
    || urls.find((u) => /^https:\/\/voice\.google\.com\/?$/i.test(u))
    || null;

  const rawLines = body.split('\n');
  const kept = [];
  for (const rawLine of rawLines) {
    let line = rawLine.replace(/<https?:\/\/[^>]+>/gi, '').trim();
    if (!line) continue;
    if (/^https?:\/\/\S+$/i.test(line)) continue;
    if (/^hello\b[^.!?\n]*,?$/i.test(line)) continue;
    if (/^(?:new\s+)?(?:voicemail|voice\s+message|text\s+message|missed\s+call)\s+from\b/i.test(line)) continue;
    if (/^you\s+missed\s+a\s+call\s+from\b/i.test(line)) continue;
    if (/^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday),?\s+/i.test(line) && /\d{1,2}:\d{2}/.test(line)) continue;
    if (/^(?:to\s+avoid\s+missing\s+calls|play\s+message\b|call\s+back\b|your\s+account\b|help\s+center\b|help\s+forum\b|this\s+email\s+was\s+sent\s+to\s+you\s+because|google\s+llc\b|1600\s+amphitheatre\b|mountain\s+view\s+ca\b|to\s+unsubscribe\s+from\s+this\s+group)/i.test(line)) {
      break;
    }
    line = line.replace(/^transcript\s*:\s*/i, '').trim();
    if (!line) continue;
    kept.push(line);
  }
  const candidateTranscript = kept.join('\n').trim();
  const transcript = UNTRANSCRIBED_RE.test(candidateTranscript) ? '' : candidateTranscript;
  const hasTranscript = Boolean(transcript && transcript.length >= 2);
  const isEmptyHangup = kind === 'missed_call' && !hasTranscript;

  return {
    kind,
    callerPhone,
    callerName,
    callbackUrl,
    transcript,
    hasTranscript,
    isEmptyHangup,
  };
}

/**
 * Detects Gmail `SPAM` false positives for authenticated telephony/voicemail relays forwarded by
 * an internal Workspace user into a support Google Group (`telephony -> staff -> support group -> agent`)
 * where group DMARC `From:` rewriting (`"via support"`) + `To: staff@...` triggers Spam filtering
 * despite valid SPF/DKIM/ARC signatures. Pure.
 *
 * @param {object} msg
 * @param {object} [o]
 * @param {string[]} [o.groupAddresses]
 * @param {string[]} [o.internalDomains]
 * @returns {{isFalsePositive: boolean, reason: string|null}}
 */
export function detectAuthenticatedVoicemailSpamFalsePositive(msg, { groupAddresses = [], internalDomains = [] } = {}) {
  const none = { isFalsePositive: false, reason: null };
  const labels = Array.isArray(msg?.labelIds) ? msg.labelIds : [];
  if (!labels.includes('SPAM') || labels.includes('TRASH')) return none;
  if (!isGroupHeaderMatch(msg, groupAddresses)) return none;

  const voicemail = parseVoicemailRelay(msg);
  if (!voicemail || voicemail.isEmptyHangup) return none;

  const authRes = String(msg?.authenticationResults || '').toLowerCase();
  if (!authRes.includes('mx.google.com') || !/\bspf=pass\b/.test(authRes) || !/\bdkim=pass\b/.test(authRes) || !/\barc=pass\b/.test(authRes)) {
    return none;
  }

  const arcHops = (Array.isArray(msg?.arcAuthenticationResults) ? msg.arcAuthenticationResults : []).map((h) => String(h || '').toLowerCase());
  const allAuth = [authRes, ...arcHops].join('\n');
  const upstreamPassed = /\bdkim=pass\b/.test(allAuth) && /\bdmarc=pass\b/.test(allAuth);
  if (!upstreamPassed) return none;

  const domSet = new Set((internalDomains || []).map((d) => String(d || '').trim().toLowerCase()).filter(Boolean));
  const fwdText = `${msg?.xForwardedFor || ''},${msg?.xForwardedTo || ''}`.toLowerCase();
  const internalRelayed = domSet.size === 0 || [...domSet].some((dom) => (
    new RegExp(`\\bspfdomain=${dom.replace(/\./g, '\\.')}\\b`).test(allAuth)
    || fwdText.includes(`@${dom}`)
  ));
  if (!internalRelayed) return none;

  return { isFalsePositive: true, reason: 'authenticated_voicemail_relay_spam_bypass' };
}

/**
 * Matches one parsed Gmail message to the right inbox in `inboxes` using `List-Id`/`Mailing-list`,
 * `Delivered-To`, `To`, `Cc`, and fallback primary inbox. Standalone `SENT`-only messages sent
 * from the group alias to external/staff recipients do not match unless `To`/`Cc`/`INBOX` matches. Pure.
 */
export function matchInboxForMessage(msg, inboxes = []) {
  const list = inboxes.filter((i) => i && i.enabled !== false);
  if (!list.length) return null;

  for (const inb of list) {
    if (isGroupHeaderMatch(msg, [inb.address, ...(inb.aliases || [])])) return inb;
  }
  const labels = Array.isArray(msg?.labelIds) ? msg.labelIds : [];
  const standaloneSent = labels.includes('SENT') && !labels.includes('INBOX');
  const delivered = extractEmail(msg?.deliveredTo);
  const headerAddrs = standaloneSent
    ? `${msg?.to || ''},${msg?.cc || ''}`.toLowerCase()
    : `${msg?.to || ''},${msg?.cc || ''},${msg?.from || ''}`.toLowerCase();
  for (const inb of list) {
    const candidates = [inb.address, ...(inb.aliases || [])].map(extractEmail).filter(Boolean);
    if (candidates.some((addr) => addr === delivered || headerAddrs.includes(addr))) return inb;
  }
  return list.find((i) => i.isDefault && i.mode !== 'group_routing_mailbox') || null;
}

function encodePlainMime({ from = '', to, cc = '', subject, body, inReplyTo = '', refs = [] }) {
  const cleanBody = String(body || '').replace(/\r?\n/g, '\r\n').trim();
  const lines = [];
  if (from) lines.push(`From: ${from}`);
  lines.push(`To: ${to}`);
  if (cc) lines.push(`Cc: ${cc}`);
  lines.push(`Subject: ${subject}`);
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  if (refs.length) lines.push(`References: ${refs.join(' ')}`);
  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=UTF-8');
  lines.push('Content-Transfer-Encoding: base64');

  const b64 = Buffer.from(`${cleanBody}\r\n`, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n').trim();
  const mime = `${lines.join('\r\n')}\r\n\r\n${b64}`;
  return { raw: Buffer.from(mime, 'utf8').toString('base64url'), to, from, cc, subject };
}

export function buildOutboundMime({ from = '', to = '', cc = '', subject = '', body = '' } = {}) {
  const recipient = String(to || '').trim();
  const cleanBody = String(body || '').trim();
  const cleanSubj = String(subject || '').trim() || 'Paraclete Support Desk';
  if (!recipient) throw new Error('Email recipient is missing');
  if (!cleanBody) throw new Error('Email body cannot be empty');
  return encodePlainMime({ from, to: recipient, cc, subject: cleanSubj, body });
}

export function buildReplyMime({ original = {}, body, from = '', to = '', cc = '', subject = '' } = {}) {
  const recipient = String(to || original?.replyTo || original?.from || '').trim();
  const cleanBody = String(body || '').trim();
  if (!recipient) throw new Error('Reply recipient is missing');
  if (!cleanBody) throw new Error('Reply body cannot be empty');

  const subj = String(subject || '').trim()
    || (/^re:\s/i.test(original?.subject || '') ? original.subject : `Re: ${original?.subject || 'Support Request'}`);
  const inReplyTo = String(original?.messageIdHeader || '').trim();
  const refs = String(original?.references || '').trim().split(/\s+/).filter(Boolean);
  if (inReplyTo && !refs.includes(inReplyTo)) refs.push(inReplyTo);

  return encodePlainMime({ from, to: recipient, cc, subject: subj, body, inReplyTo, refs });
}

/** Creates a Workspace Gmail + Docs client signed via IAM Credentials `signJwt` DWD. */
export function createWorkspaceClient({
  dwdSigner,
  getGcpToken = () => getGcpAccessToken(),
  fetch = globalThis.fetch,
  now = Date.now,
} = {}) {
  async function getDwdToken(subjectEmail, scopes) {
    const scopeStr = [...scopes].sort().join(' ');
    const key = `${subjectEmail}|${scopeStr}`;
    const cached = dwdCache.get(key);
    if (cached && now() < cached.expiresAt - 90_000) return cached.token;

    const iat = Math.floor(now() / 1000);
    const claims = {
      iss: dwdSigner,
      sub: subjectEmail,
      scope: scopeStr,
      aud: OAUTH_TOKEN_URL,
      iat,
      exp: iat + 3600,
    };
    const gcpTok = await getGcpToken();
    const signRes = await fetch(
      `${IAM_CREDS}/projects/-/serviceAccounts/${encodeURIComponent(dwdSigner)}:signJwt`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${gcpTok}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ payload: JSON.stringify(claims) }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!signRes.ok) throw new Error(`DWD signJwt failed (${signRes.status}): ${await signRes.text()}`);
    const { signedJwt } = await signRes.json();

    const exRes = await fetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion: signedJwt,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!exRes.ok) throw new Error(`DWD OAuth exchange failed (${exRes.status}): ${await exRes.text()}`);
    const tok = await exRes.json();
    dwdCache.set(key, { token: tok.access_token, expiresAt: now() + (tok.expires_in || 3600) * 1000 });
    return tok.access_token;
  }

  async function gmailReq(mailbox, scopes, method, path, { query = {}, jsonBody = null } = {}) {
    const token = await getDwdToken(mailbox, scopes);
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      if (Array.isArray(v)) {
        for (const item of v) q.append(k, String(item));
      } else {
        q.set(k, String(v));
      }
    }
    const qs = q.toString();
    const res = await fetch(`${GMAIL_API}${path}${qs ? `?${qs}` : ''}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(jsonBody ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(jsonBody ? { body: JSON.stringify(jsonBody) } : {}),
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new Error(`Gmail ${method} ${path} failed (${res.status}): ${data?.error?.message || text}`);
      err.status = res.status;
      throw err;
    }
    return data ?? {};
  }

  const READ_SCOPE = ['https://www.googleapis.com/auth/gmail.readonly'];
  const SEND_SCOPE = ['https://www.googleapis.com/auth/gmail.send', 'https://www.googleapis.com/auth/gmail.readonly'];
  const DOCS_SCOPE = ['https://www.googleapis.com/auth/documents.readonly'];

  return {
    watchMailbox: (mailbox, topicName) => gmailReq(mailbox, READ_SCOPE, 'POST', '/watch', {
      jsonBody: { topicName, labelFilterBehavior: 'INCLUDE', labelIds: ['INBOX', 'SENT', 'SPAM'] },
    }),

    listHistory: (mailbox, startHistoryId) => gmailReq(mailbox, READ_SCOPE, 'GET', '/history', {
      query: { startHistoryId, historyTypes: ['messageAdded', 'labelAdded', 'labelRemoved'], maxResults: 100 },
    }),

    listMessages: (mailbox, { q = '', maxResults = 50, includeSpamTrash = false } = {}) => gmailReq(mailbox, READ_SCOPE, 'GET', '/messages', {
      query: { ...(q ? { q } : {}), maxResults, ...(includeSpamTrash ? { includeSpamTrash: true } : {}) },
    }),

    getMessage: async (mailbox, id) => parseGmailMessage(
      await gmailReq(mailbox, READ_SCOPE, 'GET', `/messages/${encodeURIComponent(id)}`, { query: { format: 'full' } }),
    ),

    getThread: async (mailbox, id) => {
      const thr = await gmailReq(mailbox, READ_SCOPE, 'GET', `/threads/${encodeURIComponent(id)}`, { query: { format: 'full' } });
      return { id: thr.id || id, messages: (thr.messages || []).map(parseGmailMessage) };
    },

    listSendAs: async (mailbox) => {
      const r = await gmailReq(mailbox, READ_SCOPE, 'GET', '/settings/sendAs');
      return (r.sendAs || []).map((a) => ({
        email: extractEmail(a.sendAsEmail),
        displayName: a.displayName || '',
        isPrimary: a.isPrimary === true,
        verificationStatus: a.verificationStatus || (a.isPrimary ? 'accepted' : 'unknown'),
      }));
    },

    sendReply: async (mailbox, { original, body, from, to, cc, subject }) => {
      const built = buildReplyMime({ original, body, from, to, cc, subject });
      const sent = await gmailReq(mailbox, SEND_SCOPE, 'POST', '/messages/send', {
        jsonBody: { raw: built.raw, ...(original?.threadId ? { threadId: original.threadId } : {}) },
      });
      return { id: sent.id, threadId: sent.threadId || original?.threadId, from: built.from || mailbox, to: built.to, subject: built.subject };
    },

    sendEmail: async (mailbox, { from, to, cc, subject, body }) => {
      const built = buildOutboundMime({ from, to, cc, subject, body });
      const sent = await gmailReq(mailbox, SEND_SCOPE, 'POST', '/messages/send', {
        jsonBody: { raw: built.raw },
      });
      return { id: sent.id, threadId: sent.threadId || null, from: built.from || mailbox, to: built.to, subject: built.subject };
    },

    readGoogleDocText: async (mailbox, docId) => {
      const token = await getDwdToken(mailbox, DOCS_SCOPE);
      const res = await fetch(`${DOCS_API}/${encodeURIComponent(docId)}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) throw new Error(`Docs API failed for ${docId} (${res.status})`);
      const doc = await res.json();
      const chunks = [];
      for (const el of doc?.body?.content || []) {
        for (const pe of el?.paragraph?.elements || []) {
          if (pe?.textRun?.content) chunks.push(pe.textRun.content);
        }
      }
      return { title: doc?.title || docId, text: chunks.join('').trim() };
    },
  };
}
