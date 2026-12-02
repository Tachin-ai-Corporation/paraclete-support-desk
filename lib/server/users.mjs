// lib/server/users.mjs: Google Workspace user provisioning, invitations, Cloud Run IAP sync,
// RBAC management, and Workspace colleague discovery.

import { recordAuditEvent } from './audit.mjs';
import { grantIapAccess, readIapAccess, revokeIapAccess } from './iap-access.mjs';

export const SUPPORT_DESK_ROLES = Object.freeze(['admin', 'agent', 'viewer']);
const VALID_STATUSES = new Set(['active', 'invited', 'disabled']);
const EMAIL_RE = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function domainOf(email) {
  const s = normalizeEmail(email);
  const idx = s.lastIndexOf('@');
  return idx >= 0 ? s.slice(idx + 1) : '';
}

function formatLocalName(email) {
  const local = normalizeEmail(email).split('@')[0] || '';
  return local
    .split(/[._-]+/)
    .filter(Boolean)
    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
    .join(' ') || local;
}

export function allowedWorkspaceDomains(org = {}) {
  return [...new Set([
    ...(Array.isArray(org.allowedDomains) ? org.allowedDomains : []),
    org.primaryDomain,
  ].map((d) => String(d || '').trim().toLowerCase().replace(/^@/, '')).filter(Boolean))];
}

export function validateWorkspaceEmail(email, org = {}) {
  const normalized = normalizeEmail(email);
  if (!EMAIL_RE.test(normalized)) {
    throw Object.assign(new Error(`Invalid email address: '${email}'`), { status: 400 });
  }
  const allowed = allowedWorkspaceDomains(org);
  const domain = domainOf(normalized);
  if (allowed.length && !allowed.includes(domain)) {
    throw Object.assign(
      new Error(`Only Google Workspace addresses in @${allowed.join(', @')} can be added`),
      { status: 400 },
    );
  }
  return normalized;
}

function resolvePortalUrl(org = {}) {
  if (org.customDomain) return `https://${org.customDomain}`;
  return org.defaultUrl || '';
}

async function dispatchInviteEmail(ctx, { org, inboxes, toEmail, name, role, invitedBy, note = '' }) {
  if (!org?.routingMailbox || !ctx?.workspace?.sendEmail) {
    return { sent: false, warning: 'Workspace mail sender is not configured yet' };
  }
  const defaultInbox = (inboxes || []).find((i) => i.isDefault) || (inboxes || [])[0];
  const fromAddr = defaultInbox?.sendAsFrom || org.routingMailbox;
  const portalUrl = resolvePortalUrl(org);
  const agentName = org.agentName || 'Paraclete';
  const greetingName = name || formatLocalName(toEmail);

  const lines = [
    `Hi ${greetingName},`,
    '',
    `${invitedBy} invited you to the ${agentName} Support Desk${portalUrl ? ` (${portalUrl})` : ''}.`,
    `Assigned role: ${role}`,
    ...(note ? ['', `Note from ${invitedBy}: ${note}`] : []),
    '',
    portalUrl ? `Open Support Desk and sign in with your Google Workspace account: ${portalUrl}` : 'Sign in with your Google Workspace account to access the Support Desk queue.',
  ];

  try {
    const sent = await ctx.workspace.sendEmail(org.routingMailbox, {
      from: fromAddr,
      to: toEmail,
      subject: `Invitation to ${agentName} Support Desk`,
      body: lines.join('\n'),
    });
    if (sent?.id && ctx.db) {
      await ctx.db.write(`message_index/${sent.id}`, {
        gmailMessageId: sent.id,
        gmailThreadId: sent.threadId || null,
        ignored: true,
        reason: 'system_invite',
        ingestedAt: new Date(ctx.now()).toISOString(),
      }).catch(() => {});
    }
    return { sent: true, messageId: sent.id, warning: null };
  } catch (err) {
    return { sent: false, warning: `Invitation email could not be sent: ${err.message}` };
  }
}

export async function listWorkspaceUsers(ctx) {
  const [org, rawUsers, tickets, inboxes, iap] = await Promise.all([
    ctx.db.read('org_settings/default').catch(() => ({})),
    ctx.db.listCollection('users', { pageSize: 200 }),
    ctx.db.listCollection('tickets', { pageSize: 500 }),
    ctx.db.listCollection('inboxes', { pageSize: 100 }),
    readIapAccess(ctx),
  ]);

  const openByAssignee = new Map();
  for (const t of tickets || []) {
    if (['resolved', 'spam_quarantine'].includes(t.status)) continue;
    const owner = normalizeEmail(t.assignee?.email);
    if (!owner) continue;
    openByAssignee.set(owner, (openByAssignee.get(owner) || 0) + 1);
  }

  const iapUsers = new Set(iap?.users || []);
  const iapDomains = new Set(iap?.domains || []);
  const users = (rawUsers || [])
    .map((u) => {
      const email = normalizeEmail(u.email || u.id);
      const status = u.status || (u.lastSeenAt ? 'active' : 'invited');
      const dom = domainOf(email);
      return {
        ...u,
        email,
        name: u.name || formatLocalName(email),
        role: u.role || 'agent',
        type: 'human',
        status,
        openAssignedCount: openByAssignee.get(email) || 0,
        iapGranted: iap?.checked ? (iapUsers.has(email) || iapDomains.has(dom)) : null,
      };
    })
    .sort((a, b) => a.email.localeCompare(b.email));

  const routingMailbox = normalizeEmail(org?.routingMailbox);
  const aiAgent = routingMailbox
    ? {
        email: routingMailbox,
        name: org?.agentName || 'Support Agent',
        role: 'agent',
        type: 'agent',
        status: 'active',
        isAiAgent: true,
        openAssignedCount: openByAssignee.get(routingMailbox) || 0,
      }
    : null;

  // Discover Workspace colleague candidates from host Paraclete DB and recent tickets
  const existingSet = new Set(users.map((u) => u.email));
  const systemAddresses = new Set([
    routingMailbox,
    ...(inboxes || []).flatMap((i) => [normalizeEmail(i.address), normalizeEmail(i.watchedMailbox), ...(i.aliases || []).map(normalizeEmail)]),
  ].filter(Boolean));
  const allowedDomains = new Set(allowedWorkspaceDomains(org));
  const suggestionsMap = new Map();

  const addCandidate = (emailRaw, nameRaw, source) => {
    const email = normalizeEmail(emailRaw);
    if (!EMAIL_RE.test(email)) return;
    if (existingSet.has(email) || systemAddresses.has(email)) return;
    if (allowedDomains.size && !allowedDomains.has(domainOf(email))) return;
    if (!suggestionsMap.has(email)) {
      suggestionsMap.set(email, {
        email,
        name: String(nameRaw || '').trim() || formatLocalName(email),
        source,
      });
    }
  };

  if (ctx.defaultDb) {
    const [hostUsers, wsAccount] = await Promise.all([
      ctx.defaultDb.listCollection('users').catch(() => []),
      ctx.defaultDb.read('config/workspace_account').catch(() => null),
    ]);
    for (const u of hostUsers || []) addCandidate(u.email || u.id, u.name, 'Paraclete Dashboard');
    const apis = wsAccount?.last_check?.apis;
    const gmailApi = Array.isArray(apis) ? apis.find((a) => a?.api === 'gmail') : null;
    for (const entry of gmailApi?.mail_access || []) addCandidate(entry?.email, entry?.name, 'Workspace Mail Access');
  }

  for (const t of tickets || []) {
    if (t.assignee?.email) addCandidate(t.assignee.email, t.assignee.name, 'Ticket Assignee');
    for (const p of t.participants || []) addCandidate(p, '', 'Ticket Thread');
  }

  return {
    users,
    aiAgent,
    suggestions: [...suggestionsMap.values()].sort((a, b) => a.email.localeCompare(b.email)),
    access: {
      accessMode: org?.accessMode || 'domain',
      allowedDomains: [...allowedDomains],
      iap,
    },
  };
}

export async function inviteOrAddUser(ctx, payload, actor) {
  if (actor?.role !== 'admin') {
    throw Object.assign(new Error('Only Support Desk admins can invite or add users'), { status: 403 });
  }
  const org = (await ctx.db.read('org_settings/default')) || {};
  const role = String(payload?.role || 'agent').trim().toLowerCase();
  if (!SUPPORT_DESK_ROLES.includes(role)) {
    throw Object.assign(new Error(`Invalid role '${role}'; expected one of ${SUPPORT_DESK_ROLES.join(', ')}`), { status: 400 });
  }

  const normalized = validateWorkspaceEmail(payload?.email, org);
  if (normalized === normalizeEmail(org.routingMailbox)) {
    throw Object.assign(new Error(`${normalized} is the AI agent mailbox and is already available for assignment`), { status: 409 });
  }

  const existing = await ctx.db.read(`users/${normalized}`);
  if (existing && (existing.status || 'active') !== 'disabled') {
    throw Object.assign(new Error(`${normalized} is already on the Support Desk team`), { status: 409 });
  }

  let iapChanged = false;
  let iapWarning = null;
  try {
    const iapRes = await grantIapAccess(ctx, normalized);
    iapChanged = Boolean(iapRes?.changed);
  } catch (err) {
    iapWarning = err.message;
  }

  const nowIso = new Date(ctx.now()).toISOString();
  const cleanName = String(payload?.name || '').trim() || existing?.name || formatLocalName(normalized);
  const record = {
    email: normalized,
    name: cleanName,
    role,
    type: 'human',
    status: 'invited',
    invitedBy: actor.email,
    invitedAt: nowIso,
    inviteSentAt: null,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
    lastSeenAt: existing?.lastSeenAt || null,
  };
  await ctx.db.write(`users/${normalized}`, record);

  let inviteSent = false;
  let inviteWarning = null;
  if (payload?.sendInvite !== false) {
    const inboxes = await ctx.db.listCollection('inboxes').catch(() => []);
    const mailRes = await dispatchInviteEmail(ctx, {
      org,
      inboxes,
      toEmail: normalized,
      name: cleanName,
      role,
      invitedBy: actor.email,
      note: String(payload?.note || '').trim(),
    });
    inviteSent = mailRes.sent;
    inviteWarning = mailRes.warning;
    if (inviteSent) {
      record.inviteSentAt = nowIso;
      await ctx.db.patchFields(`users/${normalized}`, { inviteSentAt: nowIso });
    }
  }

  await recordAuditEvent(ctx, {
    action: 'user.invited',
    summary: `Invited ${normalized} (${role}) to Support Desk${inviteSent ? ' and sent email invitation' : ''}`,
    actor,
    sensitivity: 'internal',
    meta: { targetEmail: normalized, role, iapChanged, iapWarning, inviteSent, inviteWarning },
  });

  return { ok: true, user: record, iapChanged, iapWarning, inviteSent, inviteWarning };
}

export async function updateUser(ctx, email, patch = {}, actor) {
  if (actor?.role !== 'admin') {
    throw Object.assign(new Error('Only Support Desk admins can update users'), { status: 403 });
  }
  const normalized = normalizeEmail(email);
  const existing = await ctx.db.read(`users/${normalized}`);
  if (!existing) {
    throw Object.assign(new Error(`User not found: ${normalized}`), { status: 404 });
  }

  const nextRole = patch.role !== undefined ? String(patch.role).trim().toLowerCase() : (existing.role || 'agent');
  if (!SUPPORT_DESK_ROLES.includes(nextRole)) {
    throw Object.assign(new Error(`Invalid role '${nextRole}'; expected one of ${SUPPORT_DESK_ROLES.join(', ')}`), { status: 400 });
  }
  const currentStatus = existing.status || 'active';
  const nextStatus = patch.status !== undefined ? String(patch.status).trim().toLowerCase() : currentStatus;
  if (!VALID_STATUSES.has(nextStatus)) {
    throw Object.assign(new Error(`Invalid status '${nextStatus}'`), { status: 400 });
  }

  if (normalized === normalizeEmail(actor.email)) {
    if (nextRole !== 'admin') throw Object.assign(new Error('You cannot demote your own admin role'), { status: 409 });
    if (nextStatus === 'disabled') throw Object.assign(new Error('You cannot disable your own account'), { status: 409 });
  }

  // Ensure at least one active admin remains
  const removingAdminPower = (existing.role === 'admin' && currentStatus !== 'disabled')
    && (nextRole !== 'admin' || nextStatus === 'disabled');
  if (removingAdminPower) {
    const allUsers = await ctx.db.listCollection('users');
    const activeAdmins = allUsers.filter((u) => u.role === 'admin' && (u.status || 'active') !== 'disabled');
    if (activeAdmins.length <= 1) {
      throw Object.assign(new Error('At least one active Support Desk admin is required'), { status: 409 });
    }
  }

  const nowIso = new Date(ctx.now()).toISOString();
  const nextName = patch.name !== undefined ? (String(patch.name || '').trim() || formatLocalName(normalized)) : (existing.name || formatLocalName(normalized));
  const update = {
    name: nextName,
    role: nextRole,
    status: nextStatus,
    updatedAt: nowIso,
  };

  let iapWarning = null;
  if (nextStatus === 'disabled' && currentStatus !== 'disabled') {
    try { await revokeIapAccess(ctx, normalized); } catch (err) { iapWarning = err.message; }
  } else if (nextStatus !== 'disabled' && currentStatus === 'disabled') {
    try { await grantIapAccess(ctx, normalized); } catch (err) { iapWarning = err.message; }
  }

  let inviteSent = false;
  let inviteWarning = null;
  if (patch.resendInvite === true) {
    const [org, inboxes] = await Promise.all([
      ctx.db.read('org_settings/default').catch(() => ({})),
      ctx.db.listCollection('inboxes').catch(() => []),
    ]);
    const mailRes = await dispatchInviteEmail(ctx, {
      org,
      inboxes,
      toEmail: normalized,
      name: nextName,
      role: nextRole,
      invitedBy: actor.email,
      note: String(patch.note || '').trim(),
    });
    inviteSent = mailRes.sent;
    inviteWarning = mailRes.warning;
    if (inviteSent) update.inviteSentAt = nowIso;
  }

  const saved = await ctx.db.patchFields(`users/${normalized}`, update);
  const action = nextStatus === 'disabled' && currentStatus !== 'disabled'
    ? 'user.disabled'
    : (nextStatus !== 'disabled' && currentStatus === 'disabled'
        ? 'user.enabled'
        : (nextRole !== existing.role ? 'user.role_changed' : (patch.resendInvite ? 'user.invite_resent' : 'user.updated')));

  await recordAuditEvent(ctx, {
    action,
    summary: `Updated ${normalized} (${nextRole}, ${nextStatus})${inviteSent ? ' + resent invite' : ''}`,
    actor,
    diff: {
      role: { from: existing.role, to: nextRole },
      status: { from: currentStatus, to: nextStatus },
    },
    meta: { targetEmail: normalized, iapWarning, inviteSent, inviteWarning },
  });

  return { ok: true, user: saved, iapWarning, inviteSent, inviteWarning };
}

export async function removeUser(ctx, email, actor) {
  if (actor?.role !== 'admin') {
    throw Object.assign(new Error('Only Support Desk admins can remove users'), { status: 403 });
  }
  const normalized = normalizeEmail(email);
  if (normalized === normalizeEmail(actor.email)) {
    throw Object.assign(new Error('You cannot remove yourself; another admin can'), { status: 409 });
  }
  const existing = await ctx.db.read(`users/${normalized}`);
  if (!existing) {
    throw Object.assign(new Error(`User not found: ${normalized}`), { status: 404 });
  }
  if (existing.role === 'admin' && (existing.status || 'active') !== 'disabled') {
    const allUsers = await ctx.db.listCollection('users');
    const activeAdmins = allUsers.filter((u) => u.role === 'admin' && (u.status || 'active') !== 'disabled');
    if (activeAdmins.length <= 1) {
      throw Object.assign(new Error('Cannot remove the last active Support Desk admin'), { status: 409 });
    }
  }

  await ctx.db.remove(`users/${normalized}`);
  let iapRevoked = false;
  let iapWarning = null;
  try {
    const iapRes = await revokeIapAccess(ctx, normalized);
    iapRevoked = Boolean(iapRes?.changed);
  } catch (err) {
    iapWarning = err.message;
  }

  await recordAuditEvent(ctx, {
    action: 'user.removed',
    summary: `Removed ${normalized} from Support Desk`,
    actor,
    diff: { removedRole: existing.role, removedStatus: existing.status || 'active' },
    meta: { targetEmail: normalized, iapRevoked, iapWarning },
  });

  return { ok: true, email: normalized, iapRevoked, iapWarning };
}
