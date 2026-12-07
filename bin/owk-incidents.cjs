const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const io = require('./workflow-io.cjs');

const TRIGGERS = ['verify_failure', 'review_rejection', 'deploy_smoke_failure', 'scheduled_smoke_alert', 'manual'];
const LADDER_LEVELS = ['architecture_or_type', 'lint_with_fix_hint', 'regression_test', 'rule_or_doc'];

function incidentsFile(p) {
  return io.inside(p.v3Root, 'incidents/incidents.jsonl');
}

function readIncidents(p) {
  const file = incidentsFile(p);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

function normalizeSignature(text) {
  return String(text || '')
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\b[0-9a-f]{7,64}\b/gi, '<hex>')
    .replace(/\b\d{4}-\d\d-\d\d[T ][\d:.+Z-]+\b/g, '<time>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|bytes|KiB|MiB)\b/gi, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

function suggestLadderLevel(incident) {
  const sig = `${incident.category || ''} ${incident.summary || ''}`.toLowerCase();
  if (/type|schema|state|invariant|null|undefined|enum|contract|invalid_state/.test(sig)) {
    return 'architecture_or_type';
  }
  if (/lint|slug|import|config|secret|format|unused|missing_registration|naming|path/.test(sig)) {
    return 'lint_with_fix_hint';
  }
  if (/regression|race|timeout|status|http|api|ui|smoke|assertion|auth/.test(sig)) {
    return 'regression_test';
  }
  return 'regression_test';
}

function recordIncident(p, input) {
  const trigger = TRIGGERS.includes(input.trigger) ? input.trigger : 'manual';
  const severity = ['important', 'minor'].includes(input.severity) ? input.severity : 'important';
  const category = String(input.category || 'general').trim() || 'general';
  const summary = io.redact(String(input.summary || '').trim());
  if (!summary) throw new Error('incident 需要非空 summary');

  const keyPath = input.key_path ? io.redact(io.portable(String(input.key_path))) : null;
  const normalizedSig = normalizeSignature(input.signature || summary);
  if (input.pattern_fingerprint !== undefined && input.pattern_fingerprint !== null) {
    if (typeof input.pattern_fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(input.pattern_fingerprint)) {
      throw new Error('pattern_fingerprint 必须为 64 位小写十六进制 SHA-256 字符串');
    }
  }
  const patternFingerprint = input.pattern_fingerprint || io.hash({
    trigger_group: trigger === 'scheduled_smoke_alert' ? 'smoke' : trigger,
    category,
    key_path: keyPath,
    signature: normalizedSig
  });

  const existing = readIncidents(p);
  const priorMatches = existing.filter(item => item.pattern_fingerprint === patternFingerprint);
  const occurrences = priorMatches.length + 1;

  const entry = {
    schema_version: '3.0',
    incident_id: `inc-${crypto.randomUUID().slice(0, 12)}`,
    trigger,
    severity,
    category,
    key_path: keyPath,
    ticket_id: input.ticket_id || null,
    commit: input.commit || null,
    check_id: input.check_id || null,
    summary,
    pattern_fingerprint: patternFingerprint,
    occurrences,
    evidence_refs: Array.isArray(input.evidence_refs)
      ? input.evidence_refs.filter(r => typeof r === 'string' && r.trim()).map(r => io.redact(r.trim()))
      : [],
    hardening_candidate: severity === 'important' || occurrences >= 2,
    suggested_ladder_level: suggestLadderLevel({ category, summary }),
    recorded_at: new Date().toISOString()
  };

  io.append(incidentsFile(p), entry);
  return entry;
}

function scanProposals(p, options = {}) {
  const all = readIncidents(p);
  const cutoff = Number.isFinite(options.sinceDays)
    ? Date.now() - options.sinceDays * 86400000
    : null;
  const filtered = cutoff === null
    ? all
    : all.filter(item => Date.parse(item.recorded_at) >= cutoff);

  const grouped = new Map();
  for (const item of filtered) {
    const fp = item.pattern_fingerprint;
    if (!grouped.has(fp)) {
      grouped.set(fp, {
        pattern_fingerprint: fp,
        category: item.category,
        key_path: item.key_path,
        triggers: new Set(),
        severity: item.severity,
        occurrences: 0,
        latest_summary: item.summary,
        latest_at: item.recorded_at,
        suggested_ladder_level: item.suggested_ladder_level || suggestLadderLevel(item),
        incident_ids: [],
        evidence_refs: new Set()
      });
    }
    const g = grouped.get(fp);
    g.triggers.add(item.trigger);
    if (item.severity === 'important') g.severity = 'important';
    g.occurrences += 1;
    g.latest_summary = item.summary;
    g.latest_at = item.recorded_at;
    g.incident_ids.push(item.incident_id);
    for (const ref of item.evidence_refs || []) g.evidence_refs.add(ref);
  }

  const proposals = [...grouped.values()]
    .filter(g => g.occurrences >= (options.minOccurrences || 1))
    .map(g => ({
      proposal_id: `hp-${g.pattern_fingerprint.slice(0, 12)}`,
      pattern_fingerprint: g.pattern_fingerprint,
      priority: g.occurrences >= 2 && g.severity === 'important' ? 'high' : g.occurrences >= 2 || g.severity === 'important' ? 'medium' : 'low',
      occurrences: g.occurrences,
      severity: g.severity,
      category: g.category,
      key_path: g.key_path,
      triggers: [...g.triggers].sort(),
      ladder_level: g.suggested_ladder_level,
      summary: g.latest_summary,
      latest_at: g.latest_at,
      incident_ids: g.incident_ids,
      evidence_refs: [...g.evidence_refs],
      action: 'propose_hardening'
    }))
    .sort((a, b) => b.occurrences - a.occurrences || (a.severity === 'important' ? -1 : 1) || b.latest_at.localeCompare(a.latest_at));

  return {
    schema_version: '3.0',
    total_incidents: filtered.length,
    proposal_count: proposals.length,
    ladder_order: LADDER_LEVELS,
    proposals
  };
}

module.exports = {
  TRIGGERS,
  LADDER_LEVELS,
  incidentsFile,
  readIncidents,
  normalizeSignature,
  suggestLadderLevel,
  recordIncident,
  scanProposals
};
