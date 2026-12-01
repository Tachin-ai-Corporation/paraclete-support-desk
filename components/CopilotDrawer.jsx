'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useCopilot } from './CopilotContext.jsx';
import { SafeMarkdown } from './SafeMarkdown.jsx';
import { formatAgo } from '@/lib/ui-labels.js';

const GROUP_MS = 5 * 60_000;

function groupedWith(prev, msg) {
  if (!prev || prev.from !== msg.from || prev.pending || msg.pending) return false;
  return Date.parse(msg.timestamp) - Date.parse(prev.timestamp) < GROUP_MS;
}

function quickSuggestions(viewContext) {
  switch (viewContext?.page) {
    case 'ticket':
      return ['Draft a reply', 'Summarize this ticket', 'Check security policy'];
    case 'queue':
      return ['What needs attention first?', 'Triage open tickets'];
    case 'audit':
      return ['Verify audit integrity', 'Summarize 30d events'];
    case 'team':
      return ['Summarize team workload'];
    case 'settings':
      return ['Check inbox health'];
    default:
      return ['What is in the queue?'];
  }
}

function missionDetail(m) {
  if (m.status === 'blocked') return m.blocker || 'Needs help to continue.';
  if (m.status === 'needs_input') return 'Waiting for your answer in chat.';
  if (m.status === 'awaiting_approval') return 'Waiting for approval in Paraclete Dashboard.';
  if (m.progress?.current) return `Step ${Math.min(m.progress.done + 1, m.progress.total)} of ${m.progress.total}: ${m.progress.current}`;
  if (m.progress) return `${m.progress.done} of ${m.progress.total} steps done`;
  return m.status;
}

export function CopilotDrawer() {
  const copilot = useCopilot();
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState('');
  const [showJump, setShowJump] = useState(false);

  const scroller = useRef(null);
  const nearBottom = useRef(true);
  const lastEndRef = useRef('');
  const inputRef = useRef(null);

  const isOpen = Boolean(copilot?.isOpen);
  const messages = copilot?.messages || [];
  const pending = copilot?.pending || null;
  const missions = copilot?.missions || [];
  const reply = copilot?.reply || null;
  const agentName = copilot?.agentName || 'Agent';
  const viewContext = copilot?.viewContext || null;
  const canSend = copilot?.actor?.role !== 'viewer';

  const items = pending ? [...messages, pending] : messages;
  const lastItem = items[items.length - 1];
  const endKey = `${lastItem?.id || ''}|${reply?.kind || ''}|${isOpen}`;

  useLayoutEffect(() => {
    if (!isOpen || !scroller.current) return;
    if (endKey === lastEndRef.current) return;
    lastEndRef.current = endKey;
    const el = scroller.current;
    if (nearBottom.current || lastItem?.pending) {
      el.scrollTop = el.scrollHeight;
      setShowJump(false);
    } else {
      setShowJump(true);
    }
  }, [isOpen, endKey, lastItem]);

  useEffect(() => {
    if (isOpen) {
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [isOpen]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = '';
    if (draft) el.style.height = `${Math.min(el.scrollHeight, 150)}px`;
  }, [draft]);

  if (!copilot || !isOpen) return null;

  async function submitText(textToSend) {
    if (sending || !canSend) return;
    const clean = String(textToSend || '').trim();
    if (!clean) return;
    setSending(true);
    setSendErr('');
    const err = await copilot.sendMessage(clean);
    setSending(false);
    if (err) {
      setSendErr(err);
    } else if (textToSend === draft) {
      setDraft('');
    }
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function onScroll() {
    const el = scroller.current;
    if (!el) return;
    nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 96;
    if (nearBottom.current && showJump) setShowJump(false);
  }

  function jumpToBottom() {
    if (!scroller.current) return;
    scroller.current.scrollTo({ top: scroller.current.scrollHeight, behavior: 'smooth' });
    setShowJump(false);
  }

  const chips = quickSuggestions(viewContext);

  return (
    <aside className="copilot-drawer" aria-label={`${agentName} Copilot`}>
      <div className="copilot-head">
        <div className="row" style={{ gap: 10 }}>
          <span className="orb" aria-hidden="true" />
          <div>
            <strong>{agentName} Copilot</strong>
            <div className="muted" style={{ fontSize: '0.75rem' }}>Shortcut: Ctrl/⌘ + K</div>
          </div>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {copilot.agentDashboardUrl && (
            <a
              href={copilot.agentDashboardUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-ghost btn-xs"
              title="Open full Paraclete Dashboard"
            >
              Full chat ↗
            </a>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            onClick={() => copilot.setIsOpen(false)}
            aria-label="Close Copilot"
          >
            ✕
          </button>
        </div>
      </div>

      <div className="copilot-context-bar">
        <div className="copilot-context-label" title={viewContext?.label || 'General view'}>
          <span className="muted">Looking at:</span>{' '}
          <strong>{viewContext?.label || 'Support Desk'}</strong>
        </div>
        <button
          type="button"
          className={`picker-tab ${copilot.includeContext ? 'is-active' : ''}`}
          onClick={() => copilot.setIncludeContext((v) => !v)}
          title="Include what is currently on your screen with your message"
        >
          Context {copilot.includeContext ? 'On' : 'Off'}
        </button>
      </div>

      <div ref={scroller} className="copilot-log" onScroll={onScroll} role="log" aria-label="Copilot messages">
        {copilot.earlier?.hasMore && (
          <button
            type="button"
            className="btn btn-ghost btn-xs"
            style={{ alignSelf: 'center' }}
            disabled={copilot.earlier.loading}
            onClick={copilot.loadEarlier}
          >
            {copilot.earlier.loading ? 'Loading…' : 'Load earlier messages'}
          </button>
        )}

        {copilot.loading && items.length === 0 && (
          <p className="muted" style={{ textAlign: 'center', marginTop: 24 }}>Loading conversation…</p>
        )}

        {!copilot.loading && items.length === 0 && (
          <div className="copilot-welcome">
            <span className="orb" style={{ width: 38, height: 38 }} aria-hidden="true" />
            <h3>Ask {agentName}</h3>
            <p className="muted">
              {agentName} automatically sees whichever ticket, queue, or policy screen you have open and can triage, draft replies, or explain policy rules.
            </p>
          </div>
        )}

        {items.map((m, idx) => {
          const fromAgent = m.from === 'agent';
          const grouped = groupedWith(items[idx - 1], m);
          const ts = m.timestamp ? Date.parse(m.timestamp) : null;
          const rel = ts ? formatAgo(Math.max(0, Date.now() - ts)) : '';
          const unpicked = reply?.kind === 'not_picked_up' && reply.id === m.id;

          return (
            <article key={m.id} className={`copilot-msg ${fromAgent ? 'is-agent' : 'is-user'} ${grouped ? 'is-grouped' : ''}`}>
              {!grouped && (
                <div className="copilot-msg-meta">
                  <span>{fromAgent ? (m.sender_name || agentName) : 'You'}</span>
                  {m.pending ? <span>Sending…</span> : (
                    <time dateTime={m.timestamp || undefined} title={m.timestamp ? new Date(m.timestamp).toLocaleString() : ''}>
                      {rel === 'now' ? 'just now' : `${rel} ago`}
                    </time>
                  )}
                </div>
              )}

              {fromAgent ? (
                <div className="copilot-agent-body">
                  <SafeMarkdown>{m.text}</SafeMarkdown>
                </div>
              ) : (
                <div className="copilot-user-bubble">
                  <div>{m.text}</div>
                  {m.view_context?.label && (
                    <div className="copilot-ctx-chip">
                      on {m.view_context.ticketNumber || m.view_context.label}
                    </div>
                  )}
                </div>
              )}

              {Boolean(m.attachments?.length) && (
                <div className="row" style={{ gap: 6, marginTop: 4 }}>
                  {m.attachments.map((file, fIdx) => (
                    file.downloadable ? (
                      <a
                        key={`${file.gcsPath}-${fIdx}`}
                        href={`/api/v1/copilot/files?path=${encodeURIComponent(file.gcsPath)}`}
                        className="btn btn-secondary btn-xs"
                      >
                        ↓ {file.name}
                      </a>
                    ) : (
                      <span key={`${file.name}-${fIdx}`} className="badge">{file.name}</span>
                    )
                  ))}
                </div>
              )}

              {unpicked && (
                <p className="muted" style={{ fontSize: '0.76rem', margin: '4px 0 0' }}>
                  {agentName} hasn&apos;t picked this up yet — the VM may be busy or restarting.
                </p>
              )}
            </article>
          );
        })}

        {reply && reply.kind !== 'not_picked_up' && (
          <div className="copilot-typing" role="status">
            <span className="copilot-dots" aria-hidden="true"><span /><span /><span /></span>
            <span>
              {reply.kind === 'working'
                ? `${agentName} is working on "${reply.title}"`
                : `${agentName} is thinking…`}
            </span>
          </div>
        )}
      </div>

      {showJump && (
        <button type="button" className="btn btn-secondary btn-xs copilot-jump" onClick={jumpToBottom}>
          New messages ↓
        </button>
      )}

      {missions.length > 0 && (
        <div className="copilot-presence" aria-label="Active missions">
          {missions.map((m) => (
            <div key={m.id} className="copilot-mission">
              <div className="between" style={{ gap: 8 }}>
                {copilot.agentDashboardUrl ? (
                  <a
                    href={`${copilot.agentDashboardUrl}/work/${encodeURIComponent(m.id)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="copilot-mission-title"
                  >
                    {m.title} ↗
                  </a>
                ) : (
                  <strong className="copilot-mission-title">{m.title}</strong>
                )}
                <span className="pill pill-busy">{m.status}</span>
              </div>
              <div className="muted" style={{ fontSize: '0.76rem' }}>{missionDetail(m)}</div>
            </div>
          ))}
        </div>
      )}

      <div className="copilot-foot">
        {canSend && chips.length > 0 && (
          <div className="copilot-chips">
            {chips.map((c) => (
              <button
                key={c}
                type="button"
                className="picker-tab"
                disabled={sending}
                onClick={() => submitText(c)}
              >
                {c}
              </button>
            ))}
          </div>
        )}

        {sendErr && (
          <div className="alert alert-danger" style={{ padding: '8px 11px', fontSize: '0.8rem' }}>
            <div>{sendErr}</div>
          </div>
        )}

        {canSend ? (
          <form
            className="copilot-composer"
            onSubmit={(e) => {
              e.preventDefault();
              submitText(draft);
            }}
          >
            <textarea
              ref={inputRef}
              rows={1}
              className="copilot-input"
              disabled={sending}
              placeholder={
                copilot.includeContext && viewContext?.ticketNumber
                  ? `Ask ${agentName} about ${viewContext.ticketNumber}…`
                  : `Message ${agentName}…`
              }
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submitText(draft);
                }
              }}
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={sending || !draft.trim()}>
              {sending ? '…' : 'Send'}
            </button>
          </form>
        ) : (
          <p className="muted" style={{ fontSize: '0.8rem', margin: 0 }}>
            Viewer role is read-only. Ask an admin for Agent access to chat with {agentName}.
          </p>
        )}
      </div>
    </aside>
  );
}
