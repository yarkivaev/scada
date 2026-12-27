import { createHash } from 'node:crypto';
import { requireThat as check, expression } from './expression.js';
export function digest(resultValue) {
  return createHash('sha256').update(JSON.stringify(resultValue)).digest('hex');
}
const reserved = new Set(['none', 'machine', 'constructor', 'prototype', 'exists', 'and', 'or']);
function declare(scope, k, type) {
  check(/^[A-Za-z]\w*$/u.test(k) && !reserved.has(k) && !scope.has(k), `Invalid or duplicate name ${k}`);
  scope.set(k, type);
}
function parse(text) {
  check(
    typeof text === 'string' && text.length <= 32768 && !text.includes('\t'),
    'Program too large or contains tabs',
  );
  const root = [];
  const levels = [root];
  let last;
  for (const [index, raw] of text.split(/\r?\n/u).entries()) {
    const code = raw.split('#')[0].trimEnd();
    if (code) {
      const line = index + 1;
      const depth = (code.length - code.trimStart().length) / 4;
      check(
        Number.isInteger(depth) && depth <= 12 && depth <= levels.length,
        `Invalid indentation at ${line}`,
      );
      if (depth === levels.length) {
        check(last?.text.endsWith(':'), `Unexpected indent at ${line}`);
        levels.push(last.body);
      }
      levels.length = depth + 1;
      last = { line, text: code.trim(), body: [] };
      levels[depth].push(last);
    }
  }
  return root;
}
const stop = Symbol('return');
function location(node, fn) {
  try {
    return fn();
  } catch (err) {
    throw Error(`Line ${node.line}: ${err.message}`);
  }
}
function block(nodes, scope, model) {
  check(nodes.length, 'Empty block');
  const compiled = nodes.map((node) => {
    return location(node, () => {
      const statement = node.text;
      function evaluate(sourceText, type) {
        return expression(sourceText, scope, type);
      }
      let matched;
      if (statement === 'return') {
        return () => {
          return stop;
        };
      }
      if ((matched = statement.match(/^(if|else if) (.+):$/u))) {
        const cond = evaluate(matched[2], 'bool');
        const run = block(node.body, new Map(scope), model);
        return { branch: matched[1], cond, run };
      }
      if ((matched = statement.match(/^match (.+):$/u))) {
        const value = evaluate(matched[1], 'action');
        const cases = new Map();
        for (const arm of node.body) {
          const pair = arm.text.split(/\s*=>\s*/u);
          check(pair.length === 2 && !arm.body.length, 'Invalid match branch');
          const run = block([{ ...arm, text: pair[1] }], new Map(scope), model);
          for (const key of pair[0].split(/,\s*/u)) {
            check(model.actions.includes(key) && !cases.has(key), 'Unknown or duplicate action');
            cases.set(key, run);
          }
        }
        check(cases.size === model.actions.length, 'Incomplete match');
        return (x) => {
          return cases.get(value(x))(x);
        };
      }
      if ((matched = statement.match(/^(\w+)(?:: (duration\?))? = (.+)$/u))) {
        const [, key, annotation, rhs] = matched;
        const type = scope.get(key);
        check(!type || model.mutable.has(key) || model.locals.has(key), `Cannot assign ${key}`);
        const resetTime = type === 'instant' && model.mutable.has(key) && rhs === 'none';
        const expr = evaluate(rhs, resetTime ? 'none' : type || (annotation ? 'duration' : undefined));
        if (!type) {
          declare(scope, key, annotation ? 'duration' : expr.type);
          model.locals.add(key);
        }
        return (x) => {
          const resultValue = expr(x);
          if (model.mutable.has(key)) {
            if (type === 'previous' && resultValue?.limit !== undefined && resultValue.limit !== null) {
              resultValue.limit = Math.round(resultValue.limit);
              check(
                Number.isSafeInteger(resultValue.limit) && resultValue.limit >= 0,
                'Invalid deadline',
              );
            }
            x.state.vars[key] = resultValue;
          } else {
            x.locals.set(key, resultValue);
          }
        };
      }
      if ((matched = statement.match(/^(\w+)\[(\w+)\]\.push\((.+)\)$/u))) {
        const [, name, key, value] = matched;
        check(scope.get(name) === 'windows', 'Expected windows');
        const dn = evaluate(key, 'mm');
        const dt = evaluate(value, 'duration');
        return (x) => {
          const w = x.state.vars[name];
          const k = String(dn(x));
          const resultValue = dt(x);
          check(
            Number.isFinite(Number(k)) && Number.isSafeInteger(resultValue) && resultValue >= 0,
            'Invalid window item',
          );
          check(
            Object.hasOwn(w.data, k) || Object.keys(w.data).length < w.keys,
            'Window key limit exceeded',
          );
          w.data[k] ??= [];
          const a = w.data[k];
          a.push(resultValue);
          if (a.length > w.size) {
            a.shift();
          }
        };
      }
      if ((matched = statement.match(/^emit (\w+)\((.+)\) at (.+) key (.+)$/u))) {
        const [, name, val, at, key] = matched;
        check(name === model.output && model.kind !== 'timeline', 'Unknown event output');
        if (model.kind === 'number') {
          const value = evaluate(val, 'number');
          const time = evaluate(at, 'instant');
          const id = evaluate(key, 'number');
          return (x) => {
            x.emit(value(x), time(x), id(x));
          };
        }
        const measure = model.kind === 'mass';
        const value = evaluate(val, measure ? 't' : '°C');
        const time = evaluate(at, 'instant');
        const getKey = measure
          ? evaluate(key, 'string')
          : evaluate(key.match(/^\(machine, (.+)\)$/u)?.[1] ?? '', 'instant');
        return (x) => {
          x.emit(value(x), time(x), getKey(x));
        };
      }
      if ((matched = statement.match(/^mark (\w+)\((on|off)\) at ([\w.]+)( provisional)?$/u))) {
        const [, name, mode, at, temp] = matched;
        check(name === model.output && model.kind === 'timeline', 'Unknown timeline');
        const time = evaluate(at, 'instant');
        return (x) => {
          x.mark(mode, time(x), Boolean(temp));
        };
      }
      if ((matched = statement.match(/^(cancel|arm) (\w+)(?: strictly_after (.+))?$/u))) {
        const [, op, key, at] = matched;
        check(model.timer === key && (op === 'arm') === Boolean(at), 'Invalid timer');
        const time = at && evaluate(at, 'instant');
        return (x) => {
          x.state.alarm = time ? Math.round(time(x)) + 1 : null;
          check(
            !time || (Number.isSafeInteger(x.state.alarm) && x.state.alarm > x.time),
            'Invalid timer time',
          );
        };
      }
      throw Error(`Unsupported statement ${statement}`);
    });
  });
  compiled.forEach((op, i) => {
    return check(op.branch !== 'else if' || compiled[i - 1]?.branch, 'Unexpected else if');
  });
  return (x) => {
    let taken = false;
    for (const op of compiled) {
      if (op.branch) {
        if (op.branch === 'if') {
          taken = false;
        }
        if (!taken && op.cond(x)) {
          taken = true;
          if (op.run(x) === stop) {
            return stop;
          }
        }
      } else if (op(x) === stop) {
        return stop;
      }
    }
    return null;
  };
}

function validatePorts(model) {
  const { inputs, operationType, handlers, params } = model;
  if (model.kind === 'number') {
    const hasSample = Object.keys(handlers).some((key) => {
      return key.startsWith('sample:');
    });
    check(hasSample && (!model.timer || handlers.timer), 'Missing handler');
    check(Object.values(inputs).every((port) => {
      return ['series<number>', 'series<bit>'].includes(port);
    }), 'Invalid numeric input');
    return;
  }
  check(
    { mass: handlers.event, temp: handlers.session, timeline: handlers.rise }[model.kind] &&
      (!model.timer || handlers.timer),
    'Missing handler',
  );
  if (params.minimum !== undefined) {
    check(
      Number.isInteger(params.minimum) &&
        params.minimum >= (model.kind === 'timeline' ? 2 : 1) &&
        params.minimum <= (params.size ?? 10000),
      'Invalid minimum',
    );
  }
  if (params.factor !== undefined) {
    check(params.factor > 0, 'Invalid factor');
  }
  check(
    Object.values(inputs).every((statement) => {
      return {
        mass: [operationType],
        temp: ['series<°C>'],
        timeline: ['series<bit>', 'series<mm>'],
      }[model.kind].includes(statement);
    }),
    'Invalid input type for output',
  );
  check(new Set(Object.values(inputs)).size === Object.keys(inputs).length, 'Repeated input type');
  check(model.kind === 'timeline' || !model.timer, 'Only timeline supports a timer');
}

export function compile(text, overrides = {}, operation = null) {
  const [head, ...nodes] = parse(text);
  const name = head?.text.match(/^source (\w+) per machine$/u)?.[1];
  check(name && !head.body.length, 'Expected source NAME per machine');
  const scope = new Map();
  const vars = {};
  const params = {};
  const inputs = {};
  const handlers = {};
  let started = false;
  const operationType = operation ? `events<${operation.name}>` : null;
  const model = {
    operationType,
    actions: operation ? [...operation.actions] : [],
    validateOperation: operation?.validate,
    name,
    mutable: new Set(),
    inputs,
    params,
    handlers,
  };
  nodes.forEach((node) => {
    location(node, () => {
      let matched;
      const statement = node.text;
      if (statement.startsWith('on ')) {
        started = true;
      } else {
        check(!started, 'Declarations must precede handlers');
      }
      if ((matched = statement.match(/^input (\w+): (events<\w+>|series<(?:°C|bit|mm|number)>)$/u))) {
        if (matched[2].startsWith('events')) {
          check(
            matched[2] === operationType &&
              model.actions.length &&
              typeof model.validateOperation === 'function',
            'Unsupported operation type',
          );
        }
        declare(scope, matched[1], matched[2]);
        inputs[matched[1]] = matched[2];
      } else if (
        (matched = statement.match(
          /^output (\w+): (series<t> hold|series<number> hold|events<Temperature>|timeline<on, off>)$/u,
        ))
      ) {
        check(!model.output, 'One output required');
        declare(scope, matched[1], 'output');
        model.output = matched[1];
        model.kind = {
          'series<t> hold': 'mass',
          'series<number> hold': 'number',
          'events<Temperature>': 'temp',
          'timeline<on, off>': 'timeline',
        }[matched[2]];
      } else if (
        (matched = statement.match(
          /^(state|param) (\w+)(?:: (instant\?|\{time: instant, dn: mm\?, limit: duration\?\}\?))? = (.+)$/u,
        ))
      ) {
        const [, kind, k, record, sourceText] = matched;
        const w = sourceText.match(/^windows<mm, duration>\((\w+), keys=(\d+)\)$/u);
        if (record === 'instant?') {
          check(kind === 'state' && sourceText === 'none', 'Expected optional instant state');
          declare(scope, k, 'instant');
          model.mutable.add(k);
          vars[k] = null;
        } else if (w) {
          const size = params[w[1]] ?? Number(w[1]);
          const keys = Number(w[2]);
          check(
            kind === 'state' &&
              Number.isInteger(size) &&
              size >= 2 &&
              size <= 1000 &&
              keys >= 1 &&
              keys <= 128,
            'Invalid window bounds',
          );
          declare(scope, k, 'windows');
          vars[k] = { size, keys, data: {} };
        } else {
          const expr = expression(sourceText, new Map(), record ? 'previous' : undefined);
          declare(scope, k, record ? 'previous' : expr.type);
          if (kind === 'param') {
            const value = Object.hasOwn(overrides, k) ? overrides[k] : expr();
            check(
              Number.isFinite(value) &&
                (expr.type !== 'duration' || (Number.isSafeInteger(value) && value >= 0)),
              `Invalid parameter ${k}`,
            );
            params[k] = value;
          } else {
            model.mutable.add(k);
            vars[k] = expr();
          }
        }
      } else if ((matched = statement.match(/^timer (\w+)$/u))) {
        check(!model.timer, 'Only one timer');
        declare(scope, matched[1], 'timer');
        model.timer = matched[1];
      } else if ((matched = statement.match(/^on (.+?)(?: as (\w+))?:$/u))) {
        const [, event, arg] = matched;
        let channel;
        let signature;
        let type;
        if (event === model.timer && !arg) {
          signature = 'timer';
        } else if (model.kind === 'number' && Object.hasOwn(inputs, event)) {
          channel = event;
          type = 'sample';
          signature = `sample:${channel}`;
        } else if (operationType && scope.get(event) === operationType) {
          channel = event;
          type = 'op';
          signature = 'event';
        } else if (
          (matched = event.match(/^rise\((\w+)\)$/u)) &&
          scope.get(matched[1]) === 'series<bit>'
        ) {
          channel = matched[1];
          type = 'edge';
          signature = 'rise';
        } else if (
          (matched = event.match(/^close\(session\((\w+), gap > (\w+)\)\)$/u)) &&
          scope.get(matched[1]) === 'series<°C>' &&
          scope.get(matched[2]) === 'duration'
        ) {
          channel = matched[1];
          type = 'batch';
          signature = 'session';
          model.quiet = params[matched[2]];
        } else {
          throw Error(`Unknown event ${event}`);
        }
        check(!handlers[signature] && Boolean(model.output), 'Duplicate handler or missing output');
        const env = new Map(scope);
        if (type) {
          check(arg, 'Missing binding');
          declare(env, arg, type);
        }
        model.locals = new Set();
        handlers[signature] = { channel, arg, run: block(node.body, env, model) };
      } else {
        throw Error(`Unsupported declaration ${statement}`);
      }
    });
  });
  check(
    Object.keys(overrides).every((k) => {
      return Object.hasOwn(params, k);
    }),
    'Unknown override',
  );
  validatePorts(model);
  model.initial = {
    vars,
    inputs: {},
    alarm: null,
    batch: null,
    open: null,
    provisional: null,
    time: -1,
    offset: -1,
  };
  model.version = digest(['v0.1', text, params]);
  return model;
}
