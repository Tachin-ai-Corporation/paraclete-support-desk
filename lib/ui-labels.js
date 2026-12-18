// lib/ui-labels.js: Human-friendly labels, relative timestamps, and visual mappings
// so raw enums and internal policy IDs never clutter the UI.

export function hueFor(str) {
  return [...String(str || 'u')].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 17);
}

export function formatAgo(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const mins = Math.floor(ms / 60_000);
  if (mins < 1) return 'now';
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d`;
  const weeks = Math.floor(days / 7);
  return `${weeks}w`;
}

export function formatAgoLong(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalMin = Math.floor(ms / 60_000);
  if (totalMin < 1) return 'just now';
  if (totalMin < 60) return `${totalMin}m ago`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin ? `${totalHours}h ${remMin}m ago` : `${totalHours}h ago`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours ? `${days}d ${remHours}h ago` : `${days}d ago`;
}

export function hasActiveDraft(ticket) {
  return Boolean(String(ticket?.activeDraft?.body || '').trim() || ticket?.hasDraft === true);
}

export function statusMeta(ticket) {
  const s = ticket?.status || 'open';
  if (s === 'new') return { label: 'New', pillClass: 'pill-cyan' };
  if (s === 'needs_review') {
    return hasActiveDraft(ticket)
      ? { label: 'Draft ready', pillClass: 'pill-busy' }
      : { label: 'Needs review', pillClass: 'pill-created' };
  }
  if (s === 'open') return { label: 'Open', pillClass: 'pill-cyan' };
  if (s === 'reopened') return { label: 'Reopened', pillClass: 'pill-created' };
  if (s === 'escalated') return { label: 'Escalated', pillClass: 'pill-failed' };
  if (s === 'waiting_on_customer') return { label: 'Waiting on reply', pillClass: 'pill-subtle' };
  if (s === 'resolved') {
    if (ticket?.resolution === 'no_action_needed') return { label: 'No action needed', pillClass: 'pill-subtle' };
    if (ticket?.resolution === 'duplicate') return { label: 'Duplicate', pillClass: 'pill-subtle' };
    return { label: 'Done', pillClass: 'pill-running' };
  }
  if (s === 'spam_quarantine') return { label: 'Spam', pillClass: 'pill-failed' };
  return { label: s, pillClass: 'pill-subtle' };
}

const POLICY_NAMES = Object.freeze({
  pol_soc2: 'SOC 2',
  pol_hipaa_phi: 'HIPAA',
  pol_gdpr_dsar: 'Privacy',
  pol_iso_incident: 'Security',
});

export function visiblePolicyLabels(policyIds = []) {
  return [...new Set((policyIds || []).filter((p) => p && p !== 'pol_ai_hitl'))]
    .map((id) => POLICY_NAMES[id] || id.replace(/^pol_/, '').replace(/_/g, ' '));
}

const AUDIT_LABELS = Object.freeze({
  'mail.inbound_received': 'Email received',
  'mail.external_reply_detected': 'Team email detected',
  'mail.outbound_sent': 'Reply sent',
  'mail.spam_quarantined': 'Filtered as spam',
  'mail.quarantine_released': 'Released from spam',
  'agent.triage_classified': 'Triaged by AI',
  'agent.draft_proposed': 'Draft created by AI',
  'agent.draft_revised': 'Draft updated by AI',
  'agent.auto_reply_sent': 'Auto-reply sent',
  'agent.note_posted': 'AI internal note',
  'human.draft_approved_as_is': 'Draft approved & sent',
  'human.draft_edited': 'Edited draft & sent',
  'human.internal_note_added': 'Internal note added',
  'ticket.assigned': 'Ticket assigned',
  'ticket.unassigned': 'Ticket unassigned',
  'ticket.status_changed': 'Status updated',
  'ticket.closed': 'Marked done',
  'policy.auto_reply_denied': 'Requires human review',
  'user.invited': 'Colleague invited',
  'user.role_changed': 'Role updated',
  'user.disabled': 'User disabled',
  'user.enabled': 'User enabled',
  'user.removed': 'User removed',
  'user.invite_resent': 'Invite resent',
  'security.settings_updated': 'Settings updated',
  'security.export_generated': 'Audit bundle exported',
});

export function friendlyAuditAction(action) {
  return AUDIT_LABELS[action] || String(action || '').replace(/[._]/g, ' ');
}
