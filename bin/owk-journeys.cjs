const fs = require('fs');
const path = require('path');
const io = require('./workflow-io.cjs');

const text = value => typeof value === 'string' && value.trim().length > 0;

// A journey groups existing checks. Its prose is for the operator, never a shell input.
function validate(items, checks, root) {
  if (!Array.isArray(items)) throw new Error('verify.journeys 必须是数组');
  const seen = new Set();
  return items.map(item => {
    if (!text(item?.id) || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(item.id) || seen.has(item.id)) {
      throw new Error('journey.id 非法或重复');
    }
    seen.add(item.id);
    for (const field of ['goal', 'launch', 'ready', 'expected', 'evidence', 'cleanup']) {
      if (!text(item[field])) throw new Error(item.id + ' 缺少 ' + field);
    }
    for (const field of ['steps', 'checks', 'paths']) {
      const list = item[field];
      if (!Array.isArray(list) || !list.length || !list.every(text) ||
          (field !== 'steps' && list.length !== new Set(list).size)) throw new Error(item.id + ' 无效的 ' + field);
    }
    const bound = item.checks.map(id => {
      const check = checks.find(c => c.id === id);
      if (!check || !check.required || check.suite !== 'development') {
        throw new Error(item.id + ' 需要有效的 development 必检项 ' + id);
      }
      return check;
    });
    if (!bound.some(c => ['api', 'browser', 'metric', 'manual'].includes(c.kind) ||
        (c.kind === 'command' && text(c.binding.expect?.stdout_contains)))) {
      throw new Error(item.id + ' 缺少行为检查或带输出断言的命令');
    }
    for (const name of item.paths) {
      if (path.isAbsolute(name) || /[:\\]/.test(name) || name.split('/').some(s => !s || ['.', '..', '.git'].includes(s)) ||
          !fs.statSync(io.inside(root, name), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(item.id + ' 路径不存在或不安全 ' + name);
      }
    }
    return item;
  });
}

function select(contract, options) {
  if (!options.journey) return null;
  if (options.cmd || options.checkIds || (options.suite && options.suite !== 'development')) {
    throw new Error('--journey 只用于 development，不能与 --cmd 或 --check 合用');
  }
  const item = contract.verify.journeys.find(j => j.id === options.journey);
  if (!item) throw new Error('未知 journey ' + options.journey);
  return item;
}

function report(contract, results, suite = 'development') {
  if (suite !== 'development') return [];
  return contract.verify.journeys.map(item => {
    const checks = item.checks.map(id => {
      const c = results.find(r => r.check_id === id);
      return { id, status: c?.status || 'not_selected', run_id: c?.run_id || null,
        log_ref: c?.log_ref || null, artifacts: c?.artifacts || [] };
    });
    return { ...io.redactValue(item), checks, passed: checks.every(c => c.status === 'pass') };
  });
}

module.exports = { validate, select, report };
