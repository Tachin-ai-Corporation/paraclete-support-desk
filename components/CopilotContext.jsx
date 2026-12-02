'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { CopilotDrawer } from './CopilotDrawer.jsx';

const AWAIT_REPLY_MS = 3 * 60_000;
const NOT_PICKED_UP_MS = 30_000;
const UNREAD_LOOKBACK = 20;
const MESSAGES_POLL_MS = 3000;
const PRESENCE_POLL_MS = 4000;

const instant = (v) => Date.parse(v) || 0;

function byTime(a, b) {
  return instant(a.timestamp) - instant(b.timestamp) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function mergeMessages(...lists) {
  const map = new Map();
  for (const list of lists) {
    for (const m of list || []) if (m?.id) map.set(m.id, m);
  }
  return [...map.values()].sort(byTime);
}

function pollSince(messages) {
  if (!messages.length) return null;
  let since = messages[messages.length - 1];
  for (const m of messages.slice(-UNREAD_LOOKBACK)) {
    if (m.from !== 'agent' && !m.processed && instant(m.timestamp) < instant(since.timestamp)) since = m;
  }
  return since.timestamp || null;
}

function computeReplyState({ messages, missions, sending, now }) {
  if (sending) return null;
  const last = messages[messages.length - 1];
  if (!last || last.from === 'agent') return null;
  const age = now - instant(last.timestamp);
  if (!last.processed) return age > NOT_PICKED_UP_MS ? { kind: 'not_picked_up', id: last.id } : { kind: 'thinking' };
  const active = (missions || []).find((m) => m.status === 'active');
  if (active) return { kind: 'working', title: active.title };
  return age < AWAIT_REPLY_MS ? { kind: 'thinking' } : null;
}

const CopilotCtx = createContext(null);

export function CopilotProvider({ children }) {
  const [isOpen, setIsOpen] = useState(false);
  const [includeContext, setIncludeContext] = useState(true);
  const [viewContext, setViewContext] = useState(null);
  const [meta, setMeta] = useState({ agentName: 'Agent', agentDashboardUrl: null, actor: null });
  const [messages, setMessages] = useState([]);
  const [missions, setMissions] = useState([]);
  const [pending, setPending] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [earlier, setEarlier] = useState({ known: false, hasMore: false, loading: false, error: '' });
  const [tickNow, setTickNow] = useState(() => Date.now());

  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const prevAgentCountRef = useRef(0);
  const prevMissionCountRef = useRef(0);

  // Restore drawer state across reloads cleanly
  useEffect(() => {
    try {
      if (window.sessionStorage.getItem('support_desk_copilot_open') === '1') setIsOpen(true);
    } catch {
      // ignore storage failure
    }
  }, []);

  useEffect(() => {
    try {
      window.sessionStorage.setItem('support_desk_copilot_open', isOpen ? '1' : '0');
    } catch {
      // ignore
    }
    if (typeof document !== 'undefined') {
      document.body.classList.toggle('copilot-docked', isOpen);
    }
    return () => {
      if (typeof document !== 'undefined') document.body.classList.remove('copilot-docked');
    };
  }, [isOpen]);

  // Global keyboard shortcut: Cmd/Ctrl + K toggles Copilot
  useEffect(() => {
    function onKey(e) {
      if ((e.metaKey || e.ctrlKey) && String(e.key || '').toLowerCase() === 'k') {
        e.preventDefault();
        setIsOpen((prev) => !prev);
      } else if (e.key === 'Escape' && isOpen) {
        const active = document.activeElement;
        if (active && active.closest?.('.copilot-drawer')) setIsOpen(false);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen]);

  const syncBootstrapMeta = useCallback((boot) => {
    if (!boot) return;
    setMeta((prev) => {
      const nextAgent = boot.org?.agentName || prev.agentName || 'Agent';
      const nextDash = boot.org?.agentDashboardUrl ?? prev.agentDashboardUrl ?? null;
      const nextActor = boot.actor || prev.actor;
      if (prev.agentName === nextAgent && prev.agentDashboardUrl === nextDash && prev.actor?.email === nextActor?.email && prev.actor?.role === nextActor?.role) {
        return prev;
      }
      return { agentName: nextAgent, agentDashboardUrl: nextDash, actor: nextActor };
    });
  }, []);

  const refreshMessages = useCallback(async ({ initial = false } = {}) => {
    if (initial && messagesRef.current.length === 0) setLoading(true);
    try {
      const since = pollSince(messagesRef.current);
      const url = since ? `/api/v1/copilot/messages?since=${encodeURIComponent(since)}` : '/api/v1/copilot/messages';
      const res = await fetch(url);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setError('');

      if (body.since && body.has_more) {
        setMessages([]);
        setEarlier({ known: false, hasMore: false, loading: false, error: '' });
        return;
      }
      const next = mergeMessages(messagesRef.current, body.messages || []);
      const agentCount = next.filter((m) => m.from === 'agent').length;
      if (prevAgentCountRef.current > 0 && agentCount > prevAgentCountRef.current) {
        window.dispatchEvent(new CustomEvent('support-desk:refresh'));
      }
      prevAgentCountRef.current = agentCount;
      setMessages(next);
      if (!body.since) {
        setEarlier((s) => (s.known ? s : { ...s, known: true, hasMore: Boolean(body.has_more) }));
      }
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  const refreshPresence = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/copilot/presence');
      if (!res.ok) return;
      const body = await res.json();
      const nextMissions = body.missions || [];
      if (prevMissionCountRef.current > 0 && nextMissions.length < prevMissionCountRef.current) {
        window.dispatchEvent(new CustomEvent('support-desk:refresh'));
      }
      prevMissionCountRef.current = nextMissions.length;
      setMissions(nextMissions);
    } catch {
      // background presence poll is best-effort
    }
  }, []);

  // Poll messages & presence while drawer is open or work is actively running
  const lastMsg = messages[messages.length - 1];
  const awaitingReply = Boolean(lastMsg && lastMsg.from !== 'agent' && (Date.now() - instant(lastMsg.timestamp) < AWAIT_REPLY_MS));
  const shouldPoll = isOpen || missions.length > 0 || awaitingReply;

  useEffect(() => {
    if (!shouldPoll) return;
    refreshMessages({ initial: isOpen });
    refreshPresence();

    const msgTimer = setInterval(() => {
      if (document.visibilityState !== 'hidden') {
        setTickNow(Date.now());
        refreshMessages();
      }
    }, MESSAGES_POLL_MS);

    const presTimer = setInterval(() => {
      if (document.visibilityState !== 'hidden') refreshPresence();
    }, PRESENCE_POLL_MS);

    const onVis = () => {
      if (document.visibilityState === 'visible') {
        setTickNow(Date.now());
        refreshMessages();
        refreshPresence();
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => {
      clearInterval(msgTimer);
      clearInterval(presTimer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [shouldPoll, isOpen, refreshMessages, refreshPresence]);

  const loadEarlier = useCallback(async () => {
    const oldest = messagesRef.current[0]?.timestamp;
    if (!oldest) return;
    setEarlier((s) => ({ ...s, loading: true, error: '' }));
    try {
      const res = await fetch(`/api/v1/copilot/messages?before=${encodeURIComponent(oldest)}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Could not load earlier messages');
      setMessages((prev) => mergeMessages(body.messages || [], prev));
      setEarlier({ known: true, hasMore: Boolean(body.has_more), loading: false, error: '' });
    } catch (e) {
      setEarlier((s) => ({ ...s, loading: false, error: e.message }));
    }
  }, []);

  const sendMessage = useCallback(async (rawText) => {
    const clean = String(rawText || '').trim();
    if (!clean) return 'Message cannot be empty';
    const ctxPayload = includeContext && viewContext
      ? { ...viewContext, includeContext: true }
      : { includeContext: false };

    setPending({
      id: `pending-${Date.now()}`,
      from: 'user',
      text: clean,
      timestamp: new Date().toISOString(),
      pending: true,
      view_context: ctxPayload.includeContext ? viewContext : null,
      attachments: [],
    });

    try {
      const res = await fetch('/api/v1/copilot/messages', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: clean, context: ctxPayload }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || 'Failed to send');
      setMessages((prev) => mergeMessages(prev, [body.message]));
      setTickNow(Date.now());
      refreshPresence();
      return null;
    } catch (e) {
      return e.message || 'Could not send message';
    } finally {
      setPending(null);
    }
  }, [includeContext, viewContext, refreshPresence]);

  const reply = computeReplyState({ messages, missions, sending: Boolean(pending), now: tickNow });
  const toggleOpen = useCallback(() => setIsOpen((v) => !v), []);

  // Deduplicate identical view contexts so reporting screen state never causes redundant renders
  const reportViewContext = useCallback((nextObj) => {
    setViewContext((prev) => {
      const prevKey = JSON.stringify(prev || null);
      const nextKey = JSON.stringify(nextObj || null);
      return prevKey === nextKey ? prev : (nextObj || null);
    });
  }, []);

  const value = useMemo(() => ({
    isOpen,
    setIsOpen,
    toggleOpen,
    includeContext,
    setIncludeContext,
    viewContext,
    setViewContext: reportViewContext,
    syncBootstrapMeta,
    agentName: meta.agentName,
    agentDashboardUrl: meta.agentDashboardUrl,
    actor: meta.actor,
    messages,
    missions,
    pending,
    reply,
    loading,
    error,
    earlier,
    loadEarlier,
    sendMessage,
  }), [
    isOpen,
    toggleOpen,
    includeContext,
    viewContext,
    reportViewContext,
    syncBootstrapMeta,
    meta.agentName,
    meta.agentDashboardUrl,
    meta.actor,
    messages,
    missions,
    pending,
    reply,
    loading,
    error,
    earlier,
    loadEarlier,
    sendMessage,
  ]);

  return (
    <CopilotCtx.Provider value={value}>
      {children}
      <CopilotDrawer />
    </CopilotCtx.Provider>
  );
}

export function useCopilot() {
  return useContext(CopilotCtx);
}

/** Reports what the signed-in user is currently viewing into the persistent Copilot drawer. */
export function useReportCopilotContext(ctxObj) {
  const copilot = useCopilot();
  const setViewContext = copilot?.setViewContext;
  const serialized = JSON.stringify(ctxObj || null);

  useEffect(() => {
    if (!setViewContext) return;
    setViewContext(serialized ? JSON.parse(serialized) : null);
  }, [setViewContext, serialized]);
}
