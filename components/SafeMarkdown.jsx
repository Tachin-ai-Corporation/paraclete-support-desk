'use client';

import React from 'react';
import Link from 'next/link';

function renderInline(text, keyPrefix = 'in') {
  const s = String(text ?? '');
  const tokens = [];
  const RE = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\((?:https?:\/\/|\/)[^)\s]+\)|https?:\/\/[^\s<)]+)/g;
  let lastIdx = 0;
  let idx = 0;
  for (const m of s.matchAll(RE)) {
    if (m.index > lastIdx) tokens.push(s.slice(lastIdx, m.index));
    const tok = m[0];
    const k = `${keyPrefix}-${idx++}`;
    if (tok.startsWith('`') && tok.endsWith('`')) {
      tokens.push(<code key={k}>{tok.slice(1, -1)}</code>);
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      tokens.push(<strong key={k}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      tokens.push(<em key={k}>{tok.slice(1, -1)}</em>);
    } else if (tok.startsWith('[')) {
      const split = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      if (split) {
        const [, label, href] = split;
        if (href.startsWith('/')) {
          tokens.push(<Link key={k} href={href}>{label}</Link>);
        } else {
          tokens.push(<a key={k} href={href} target="_blank" rel="noopener noreferrer">{label}</a>);
        }
      } else {
        tokens.push(tok);
      }
    } else {
      tokens.push(<a key={k} href={tok} target="_blank" rel="noopener noreferrer">{tok}</a>);
    }
    lastIdx = m.index + tok.length;
  }
  if (lastIdx < s.length) tokens.push(s.slice(lastIdx));
  return tokens;
}

function isTableRow(line) {
  return /^\s*\|.+\|\s*$/.test(line);
}

function isTableSep(line) {
  return /^\s*\|(?:\s*:?-{2,}:?\s*\|)+\s*$/.test(line);
}

function parseCells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

export function SafeMarkdown({ children, className = '' }) {
  const src = String(children ?? '').replace(/\r\n/g, '\n');
  const lines = src.split('\n');
  const blocks = [];
  let i = 0;
  let bKey = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block
    if (/^\s*```/.test(line)) {
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^\s*```/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push(
        <pre key={`b-${bKey++}`} className="md-pre">
          <code>{codeLines.join('\n')}</code>
        </pre>,
      );
      continue;
    }

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Heading
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      const Tag = `h${Math.min(level + 1, 5)}`;
      blocks.push(<Tag key={`b-${bKey++}`}>{renderInline(hMatch[2], `h-${bKey}`)}</Tag>);
      i += 1;
      continue;
    }

    // GFM Table
    if (i + 1 < lines.length && isTableRow(line) && isTableSep(lines[i + 1])) {
      const headers = parseCells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) {
        rows.push(parseCells(lines[i]));
        i += 1;
      }
      blocks.push(
        <div key={`b-${bKey++}`} className="md-table-wrap">
          <table>
            <thead>
              <tr>{headers.map((h, idx) => <th key={idx}>{renderInline(h, `th-${bKey}-${idx}`)}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((r, rIdx) => (
                <tr key={rIdx}>
                  {headers.map((_, cIdx) => <td key={cIdx}>{renderInline(r[cIdx] || '', `td-${bKey}-${rIdx}-${cIdx}`)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        qLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(
        <blockquote key={`b-${bKey++}`}>{renderInline(qLines.join(' '), `bq-${bKey}`)}</blockquote>,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ul key={`b-${bKey++}`}>
          {items.map((it, idx) => <li key={idx}>{renderInline(it, `ul-${bKey}-${idx}`)}</li>)}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push(
        <ol key={`b-${bKey++}`}>
          {items.map((it, idx) => <li key={idx}>{renderInline(it, `ol-${bKey}-${idx}`)}</li>)}
        </ol>,
      );
      continue;
    }

    // Paragraph (coalesce contiguous plain lines)
    const pLines = [];
    while (
      i < lines.length
      && lines[i].trim()
      && !/^\s*```/.test(lines[i])
      && !/^(#{1,4})\s+/.test(lines[i])
      && !/^\s*>\s?/.test(lines[i])
      && !/^\s*[-*]\s+/.test(lines[i])
      && !/^\s*\d+\.\s+/.test(lines[i])
      && !(i + 1 < lines.length && isTableRow(lines[i]) && isTableSep(lines[i + 1]))
    ) {
      pLines.push(lines[i]);
      i += 1;
    }
    blocks.push(
      <p key={`b-${bKey++}`}>
        {pLines.map((pl, idx) => (
          <React.Fragment key={idx}>
            {idx > 0 && <br />}
            {renderInline(pl, `p-${bKey}-${idx}`)}
          </React.Fragment>
        ))}
      </p>,
    );
  }

  return <div className={`markdown ${className}`}>{blocks}</div>;
}
