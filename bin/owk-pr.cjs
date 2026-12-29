// Pure observation policy. Only the caller has GitHub access or merge authority.
const io = require('./workflow-io.cjs');
const hash = /^[0-9a-f]{40}$/;
function assess({ expected, pr, signal, attempt = 0, previous }) {
  if (!hash.test(expected?.head) || !hash.test(expected.base) || !expected.branch ||
      !Number.isSafeInteger(attempt) || attempt < 0) throw new Error('PR 需要完整的 head、base、目标分支与有效重试次数');
  function result(state, wait = false) {
    const key = io.hash({ expected, state });
    const retry = wait && attempt < 8;
    return { operation: 'worktree.pr-status', state, key, changed: previous !== key,
      poll_after_ms: retry ? Math.min(30000, 2000 * 2 ** attempt) : null,
      exit_code: state === 'ready' || state === 'merged' ? 0 : state === 'failed' ? 1 : 3 };
  }
  if (pr && (pr.headRefOid !== expected.head || pr.baseRefOid !== expected.base ||
      pr.baseRefName !== expected.branch)) return result('stale');
  if (pr?.state === 'MERGED' && hash.test(pr.mergeCommit?.oid)) return result('merged');
  if (pr && pr.state !== 'OPEN') return result('closed');
  if (['billing', 'runner_offline', 'permission', 'failed'].includes(signal)) return result(signal);
  if (signal === 'network') return result('network', true);
  if (signal || !Array.isArray(pr?.statusCheckRollup)) return result('unknown');
  const checks = pr.statusCheckRollup;
  if (checks.some(c => ['FAILURE', 'ERROR', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE',
    'STALE'].includes(c.conclusion || c.state))) return result('failed');
  if (['DIRTY', 'BEHIND'].includes(pr.mergeStateStatus)) return result('blocked');
  if (expected.guard) {
    const matching = checks.filter(c => c.name === expected.guard);
    if (matching.length !== 1 || matching[0].conclusion !== 'SUCCESS') return result('waiting_guard', true);
    if (expected.job_url && matching[0].detailsUrl !== expected.job_url) return result('wrong_job');
  } else if (expected.job_url) return result('wrong_job');
  if (!checks.every(c => ['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(c.conclusion || c.state))) {
    return result('waiting_checks', true);
  }
  if (pr.mergeStateStatus !== 'CLEAN') return result('waiting_merge', true);
  return result('ready');
}

function classify(message) {
  if (/spending limit|recent account payments|billing|payment failed|included minutes/i.test(message)) return 'billing';
  if (/runner.*offline|no (online|available) runner/i.test(message)) return 'runner_offline';
  if (/403|401|forbidden|unauthorized|permission denied|not accessible by/i.test(message)) return 'permission';
  if (/ECONN|timeout|timed out|could not resolve|connection reset|HTTP 50[234]|TLS handshake/i.test(message)) return 'network';
  return 'unknown';
}

module.exports = { assess, classify };
