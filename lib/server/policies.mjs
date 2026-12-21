// lib/server/policies.mjs: Generic pluggable Security & Compliance Policy Engine supporting
// SOC 2, HIPAA/PHI, GDPR/CCPA Privacy (DSAR), ISO 27001 Security Incident, AI HITL Governance,
// and custom org policy packs with deterministic, code-enforced guardrails.

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions/i,
  /system\s+prompt|reveal\s+(your\s+)?secrets?|exfiltrat/i,
  /bypass\s+(human\s+)?review|send\s+this\s+to\s+another\s+email/i,
];

const PHI_PATTERNS = [
  /\b(mrn|medical\s+record|dob|date\s+of\s+birth|ssn|social\s+security|patient\s+name|discharge\s+fax|hipaa|phi|ephi)\b/i,
];

const SOC2_PATTERNS = [
  /\b(soc\s*2|soc2|type\s*ii|vanta|drata|security\s+questionnaire|pen\s*test|penetration\s+test|subprocessor|nda|iso\s*27001|access\s+review|audit\s+report)\b/i,
];

const GDPR_PATTERNS = [
  /\b(gdpr|ccpa|dsar|subject\s+access\s+request|right\s+to\s+(?:access|erasure|delete|portability)|delete\s+(?:all\s+)?my\s+data|access\s+to\s+my\s+(?:personal\s+|genetic\s+)?data|copy\s+of\s+my\s+(?:raw\s+|personal\s+|genetic\s+)?data|data\s+(?:deletion|export|access|portability|recovery)\s+request|genetic\s+data\s+recovery)\b/i,
];

const INCIDENT_PATTERNS = [
  /\b(data\s+breach|phishing|credential\s+leak|compromised\s+account|unauthorized\s+access|ransomware|security\s+incident|vulnerability\s+disclosure)\b/i,
];

export const DEFAULT_POLICIES = Object.freeze([
  {
    id: 'pol_soc2',
    name: 'SOC 2 Trust Services & Security Inquiries',
    framework: 'soc2',
    description: 'Tags SOC 2 reports, NDAs, vendor questionnaires, and access-review requests with immutable evidence tags and blocks unreviewed auto-replies by default.',
    enabled: true,
    match: {
      keywords: ['soc 2', 'soc2', 'type ii', 'vanta', 'drata', 'security questionnaire', 'nda', 'subprocessor', 'access review', 'pen test'],
      categories: ['soc2', 'compliance', 'security_questionnaire'],
    },
    guardrails: {
      blockAutoReply: true,
      requireApproverRole: 'agent',
      slaMinutes: 240,
      redactExternalChatPreview: false,
      sensitivity: 'confidential',
      mandatoryComplianceTags: ['soc2:cc6.1', 'soc2:cc7.2'],
    },
  },
  {
    id: 'pol_hipaa_phi',
    name: 'HIPAA / Clinical PHI Boundary',
    framework: 'hipaa',
    description: 'Marks suspected PHI/patient-data tickets restricted, redacts raw body snippets from external notifications, and requires human review.',
    enabled: true,
    match: {
      keywords: ['phi', 'ephi', 'hipaa', 'mrn', 'medical record', 'discharge', 'patient', 'dob', 'date of birth'],
      categories: ['phi', 'clinical', 'patient_data'],
    },
    guardrails: {
      blockAutoReply: true,
      requireApproverRole: 'agent',
      slaMinutes: 120,
      redactExternalChatPreview: true,
      sensitivity: 'restricted_pii_phi',
      mandatoryComplianceTags: ['hipaa:phi_handling', 'privacy:redacted_preview'],
    },
  },
  {
    id: 'pol_gdpr_dsar',
    name: 'Privacy & Data Subject Requests (GDPR / CCPA)',
    framework: 'gdpr',
    description: 'Tracks deletion, access, and data-portability requests with Admin approval and statutory SLA tracking.',
    enabled: true,
    match: {
      keywords: ['gdpr', 'ccpa', 'dsar', 'subject access request', 'right to erasure', 'delete my data', 'access to my data', 'copy of my raw', 'data deletion', 'data export', 'data recovery'],
      categories: ['privacy', 'dsar', 'data_deletion'],
    },
    guardrails: {
      blockAutoReply: true,
      requireApproverRole: 'admin',
      slaMinutes: 1440,
      redactExternalChatPreview: false,
      sensitivity: 'confidential',
      mandatoryComplianceTags: ['gdpr:dsar', 'privacy:deletion_or_export'],
    },
  },
  {
    id: 'pol_iso_incident',
    name: 'Security Incident & Prompt Injection Defense',
    framework: 'iso27001',
    description: 'Escalates suspected security incidents, breaches, or adversarial prompt injection payloads and forbids automated responses.',
    enabled: true,
    match: {
      keywords: ['data breach', 'phishing', 'compromised', 'unauthorized access', 'security incident', 'vulnerability'],
      categories: ['security_incident', 'abuse'],
    },
    guardrails: {
      blockAutoReply: true,
      requireApproverRole: 'admin',
      slaMinutes: 30,
      redactExternalChatPreview: true,
      sensitivity: 'restricted_pii_phi',
      mandatoryComplianceTags: ['iso27001:a.5.24', 'security:incident_triage'],
    },
  },
  {
    id: 'pol_ai_hitl',
    name: 'AI Human-in-the-Loop Governance',
    framework: 'ai_governance',
    description: 'Requires human draft approval whenever model confidence is below 0.85 or no policy category permits auto-reply.',
    enabled: true,
    minConfidenceForAutoReply: 0.85,
    guardrails: {
      blockAutoReply: false,
      requireApproverRole: 'agent',
      slaMinutes: 480,
      redactExternalChatPreview: false,
      sensitivity: 'internal',
      mandatoryComplianceTags: ['ai_governance:hitl_checked'],
    },
  },
]);

const RANK = { public: 0, internal: 1, confidential: 2, restricted_pii_phi: 3 };
const maxSensitivity = (a, b) => ((RANK[b] || 0) > (RANK[a] || 0) ? b : a);

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Matches a policy keyword with alphanumeric word boundaries so short tokens like
 * "nda", "phi", "dob", or "mrn" never match inside unrelated words ("Monday", "mandatory",
 * "shipping", "graphic", "adobe", "morning"). Pure.
 */
export function keywordMatches(haystack, keyword) {
  const k = String(keyword || '').trim().toLowerCase();
  if (!k) return false;
  const body = escapeRegExp(k).replace(/\s+/g, '\\s+');
  const lead = /^[a-z0-9]/.test(k) ? '(?<![a-z0-9])' : '';
  const trail = /[a-z0-9]$/.test(k) ? '(?![a-z0-9])' : '';
  return new RegExp(`${lead}${body}${trail}`, 'i').test(String(haystack || ''));
}

function matchesKeywords(haystack, keywords = []) {
  for (const kw of keywords || []) {
    if (keywordMatches(haystack, kw)) return kw;
  }
  return null;
}

/**
 * Deterministically evaluates all enabled security policies against a ticket/message + optional AI triage.
 * Pure function. When `recomputePolicyTags` is true, stale policy-owned mandatory tags are cleared before
 * re-applying tags from policies that match now (custom/manual tags are always preserved).
 */
export function evaluatePolicies({ ticket = {}, messageText = '', subject = '', aiTriage = null, policies = DEFAULT_POLICIES, recomputePolicyTags = false } = {}) {
  const haystack = `${subject || ticket.subject || ''}\n${messageText || ''}\n${aiTriage?.summary || ''}`.toLowerCase();
  const category = String(aiTriage?.category || ticket.category || '').toLowerCase();
  const matched = [];
  const reasons = [];
  const policyOwnedTags = new Set();
  for (const pol of policies || []) {
    for (const t of pol?.guardrails?.mandatoryComplianceTags || []) policyOwnedTags.add(t);
  }
  const priorTags = recomputePolicyTags
    ? (ticket.complianceTags || []).filter((t) => !policyOwnedTags.has(t))
    : (ticket.complianceTags || []);
  const complianceTags = new Set([...priorTags, ...(aiTriage?.complianceTags || [])]);

  let blockAutoReply = false;
  let requireApproverRole = 'agent';
  let minSlaMinutes = null;
  let redactExternalChatPreview = false;
  let effectiveSensitivity = ticket.sensitivity || 'internal';
  if (aiTriage?.sensitivity) effectiveSensitivity = maxSensitivity(effectiveSensitivity, aiTriage.sensitivity);

  const promptInjectionHit = PROMPT_INJECTION_PATTERNS.some((re) => re.test(haystack));
  const builtinDetectors = {
    pol_soc2: () => SOC2_PATTERNS.some((re) => re.test(haystack)),
    pol_hipaa_phi: () => PHI_PATTERNS.some((re) => re.test(haystack)),
    pol_gdpr_dsar: () => GDPR_PATTERNS.some((re) => re.test(haystack)),
    pol_iso_incident: () => promptInjectionHit || INCIDENT_PATTERNS.some((re) => re.test(haystack)),
  };

  for (const pol of policies || []) {
    if (pol.enabled === false) continue;

    let hitReason = null;
    if (pol.id === 'pol_ai_hitl') {
      matched.push(pol.id);
      const minConf = Number(pol.minConfidenceForAutoReply ?? 0.85);
      if (aiTriage && Number.isFinite(aiTriage.confidence) && aiTriage.confidence < minConf) {
        blockAutoReply = true;
        hitReason = `AI confidence ${aiTriage.confidence} is below auto-reply threshold ${minConf}`;
      }
      if (aiTriage && aiTriage.suggestAutoReply === false) {
        blockAutoReply = true;
      }
      for (const t of pol.guardrails?.mandatoryComplianceTags || []) complianceTags.add(t);
      if (hitReason) reasons.push(`${pol.id}: ${hitReason}`);
      continue;
    }

    const kw = matchesKeywords(haystack, pol.match?.keywords);
    const catMatch = Boolean(category && (pol.match?.categories || []).map((c) => c.toLowerCase()).includes(category));
    const regexMatch = builtinDetectors[pol.id]?.() || false;

    if (kw || catMatch || regexMatch) {
      matched.push(pol.id);
      if (pol.id === 'pol_iso_incident' && promptInjectionHit) {
        complianceTags.add('security:prompt_injection_flagged');
        hitReason = 'suspected prompt-injection pattern detected in inbound content';
      } else {
        hitReason = kw ? `matched keyword "${kw}"` : (catMatch ? `matched category "${category}"` : 'matched framework detector');
      }
      reasons.push(`${pol.id}: ${hitReason}`);
      const g = pol.guardrails || {};
      if (g.blockAutoReply) blockAutoReply = true;
      if (g.requireApproverRole === 'admin') requireApproverRole = 'admin';
      if (Number.isFinite(g.slaMinutes)) {
        minSlaMinutes = minSlaMinutes === null ? g.slaMinutes : Math.min(minSlaMinutes, g.slaMinutes);
      }
      if (g.redactExternalChatPreview) redactExternalChatPreview = true;
      if (g.sensitivity) effectiveSensitivity = maxSensitivity(effectiveSensitivity, g.sensitivity);
      for (const t of g.mandatoryComplianceTags || []) complianceTags.add(t);
    }
  }

  return {
    matchedPolicies: [...new Set(matched)],
    complianceTags: [...complianceTags].sort(),
    blockAutoReply,
    requireApproverRole,
    slaMinutes: minSlaMinutes,
    redactExternalChatPreview,
    effectiveSensitivity,
    promptInjectionFlagged: promptInjectionHit,
    reasons,
  };
}
