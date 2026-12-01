import { apiHandler } from '@/lib/server/route.mjs';

export const dynamic = 'force-dynamic';

export const GET = apiHandler(async ({ req, ctx }) => {
  const sp = new URL(req.url).searchParams;
  const statusFilter = (sp.get('status') || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const inboxId = (sp.get('inboxId') || '').trim();
  const assignee = (sp.get('assignee') || '').trim().toLowerCase();
  const policy = (sp.get('policy') || '').trim();
  const q = (sp.get('q') || '').trim().toLowerCase();
  const limit = Math.min(Math.max(Number(sp.get('limit') || 100), 1), 300);

  const all = await ctx.db.listCollection('tickets', { pageSize: 500 });
  const counts = { all: 0, needs_review: 0, open: 0, new: 0, reopened: 0, waiting_on_customer: 0, escalated: 0, resolved: 0, spam_quarantine: 0, policy_flagged: 0 };

  for (const t of all) {
    if (inboxId && t.inboxId !== inboxId) continue;
    if (t.status !== 'spam_quarantine') counts.all += 1;
    if (t.status in counts) counts[t.status] += 1;
    if ((t.matchedPolicies || []).some((p) => p !== 'pol_ai_hitl')) counts.policy_flagged += 1;
  }

  const filtered = all
    .filter((t) => {
      if (inboxId && t.inboxId !== inboxId) return false;
      if (statusFilter.length) {
        if (!statusFilter.includes(t.status)) return false;
      } else if (t.status === 'spam_quarantine') {
        return false;
      }
      if (assignee && String(t.assignee?.email || '').toLowerCase() !== assignee) return false;
      if (policy && !(t.matchedPolicies || []).includes(policy)) return false;
      if (q) {
        const hay = `${t.ticketNumber} ${t.subject} ${t.requester?.email || ''} ${t.requester?.name || ''} ${t.aiTriage?.summary || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    })
    .sort((a, b) => String(b.lastMessageAt || '').localeCompare(String(a.lastMessageAt || '')))
    .slice(0, limit);

  return { total: filtered.length, counts, tickets: filtered };
});
