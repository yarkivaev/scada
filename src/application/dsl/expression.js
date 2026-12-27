// Recursive descent. No host expression evaluation or arbitrary property access.
const fields = {
  sample: { time: 'instant', value: 'number', offset: 'number' },
  op: { action: 'action', amount: 't', time: 'instant', id: 'string' },
  point: { time: 'instant', value: '°C' },
  edge: { time: 'instant' },
  previous: { time: 'instant', dn: 'mm', limit: 'duration' },
};
const priority = new Map([
  ['or', 1],
  ['and', 2],
  ['==', 3],
  ['>', 3],
  ['>=', 3],
  ['<', 3],
  ['<=', 3],
  ['+', 4],
  ['-', 4],
  ['*', 5],
  ['/', 5],
]);
export function requireThat(ok, message) {
  if (!ok) {
    throw new Error(message);
  }
}
function literal(type, value) {
  return {
    type,
    get: () => {
      return value;
    },
  };
}
export function numeric(value) {
  requireThat(Number.isFinite(value), 'Non-finite result');
  return value;
}
function binary(left, op, right) {
  const a = left.type;
  const b = right.type;
  let type = a;
  if (op === 'and' || op === 'or') {
    requireThat(a === 'bool' && b === 'bool', 'Expected two conditions');
    return {
      type: 'bool',
      get: (x) => {
        return op === 'and' ? left.get(x) && right.get(x) : left.get(x) || right.get(x);
      },
    };
  }
  if (a === 'instant' && op === '-' && b === 'instant') {
    type = 'duration';
  } else if (a === 'instant' && op === '+' && b === 'duration') {
    type = 'instant';
  } else if (op === '/' && a === 'duration' && b === 'duration') {
    type = 'number';
  } else if (op === '*' || op === '/') {
    requireThat(b === 'number' && ['number', 'duration', 't'].includes(a), 'Expected scalar factor');
  } else {
    requireThat(
      a === b &&
        ['number', 't', 'duration', 'mm', '°C', 'instant'].includes(a) &&
        (priority.get(op) === 3 || !['instant', '°C'].includes(a)),
      `Invalid units: ${a} ${op} ${b}`,
    );
  }
  if (priority.get(op) === 3) {
    type = 'bool';
  }
  return {
    type,
    get: (x) => {
      const leftValue = left.get(x);
      const resultValue = right.get(x);
      if (op === '==') {
        return leftValue === resultValue;
      }
      requireThat(
        leftValue !== null &&
          leftValue !== undefined &&
          resultValue !== null &&
          resultValue !== undefined,
        'Missing operand',
      );
      switch (op) {
        case '>':
          return leftValue > resultValue;
        case '<':
          return leftValue < resultValue;
        case '>=':
          return leftValue >= resultValue;
        case '<=':
          return leftValue <= resultValue;
        case '+':
          return numeric(leftValue + resultValue);
        case '-':
          return numeric(leftValue - resultValue);
        case '*':
          return numeric(leftValue * resultValue);
        case '/':
          return numeric(leftValue / resultValue);
        default:
          throw Error('Unknown operator');
      }
    },
  };
}
export function expression(text, scope, expected) {
  const tokens = text.match(/\d+(?:\.\d+)?|[a-zA-Z_]\w*|°C|==|>=|<=|\S/gu) || [];
  requireThat(tokens.length <= 160, 'Expression too large');
  let i = 0;
  function peek() {
    return tokens[i];
  }
  function take() {
    i += 1;
    return tokens[i - 1];
  }
  function want(k) {
    return requireThat(take() === k, `Expected ${k}`);
  }
  function checked(expr, type) {
    requireThat(
      !type || expr.type === type || (expr.type === 'none' && ['previous', 'duration'].includes(type)),
      `Expected ${type}, got ${expr.type}`,
    );
    return expr;
  }
  function read(min = 0) {
    const k = take();
    requireThat(k, 'Expected expression');
    let z;
    if (/^\d/u.test(k)) {
      const unit = ['t', 's', 'ms', 'mm', '°C'].includes(peek()) ? take() : 'number';
      z = literal(
        ['s', 'ms'].includes(unit) ? 'duration' : unit,
        numeric(Number(k) * (unit === 's' ? 1000 : 1)),
      );
    } else if (k === 'none') {
      z = literal('none', null);
    } else if (k === '(') {
      z = read();
      want(')');
    } else if (k === '{') {
      const props = [];
      for (const [name, type] of Object.entries(fields.previous)) {
        if (props.length) {
          want(',');
        }
        want(name);
        want(':');
        props.push([name, checked(read(), type)]);
      }
      want('}');
      z = {
        type: 'previous',
        get: (x) => {
          return Object.fromEntries(
            props.map(([fieldName, resultValue]) => {
              return [fieldName, resultValue.get(x)];
            }),
          );
        },
      };
    } else if (peek() === '(') {
      take();
      if (k === 'now') {
        requireThat(scope.size > 0, 'now requires a handler');
        z = {
          type: 'instant',
          get: (x) => {
            return x.time;
          },
        };
      } else if (k === 'latest') {
        const channel = take();
        const series = scope.get(channel);
        requireThat(['series<mm>', 'series<number>', 'series<bit>'].includes(series), 'Expected series');
        want(',');
        want('at');
        want('=');
        const at = checked(read(), 'instant');
        z = {
          type: series === 'series<mm>' ? 'mm' : 'number',
          get: (x) => {
            requireThat(at.get(x) === x.time, 'Only current as-of lookup supported');
            return Object.hasOwn(x.state.inputs, channel) ? x.state.inputs[channel] : null;
          },
        };
      } else {
        const arg = read();
        if (['floor', 'abs', 'millis'].includes(k)) {
          checked(arg, k === 'millis' ? 'instant' : 'number');
          z = {
            type: 'number',
            get: (x) => {
              const value = numeric(arg.get(x));
              return k === 'millis' ? value : Math[k](value);
            },
          };
        } else if (k === 'argmax') {
          checked(arg, 'batch');
          for (const sym of [',', 'by', '=', 'value', ',', 'ties', '=', 'first']) {
            want(sym);
          }
          z = {
            type: 'point',
            get: (x) => {
              return arg.get(x).peak;
            },
          };
        } else if (k === 'count') {
          requireThat(['batch', 'window'].includes(arg.type), 'Expected batch or window');
          z = {
            type: 'number',
            get: (x) => {
              return arg.get(x).length;
            },
          };
        } else if (k === 'max' && arg.type === 'window') {
          z = {
            type: 'duration',
            get: (x) => {
              return numeric(Math.max(...arg.get(x)));
            },
          };
        } else if (k === 'max' || k === 'min') {
          want(',');
          const other = checked(read(), arg.type);
          requireThat(['t', 'number', 'duration'].includes(arg.type), 'Expected numeric values');
          z = {
            type: arg.type,
            get: (x) => {
              return numeric(Math[k](numeric(arg.get(x)), numeric(other.get(x))));
            },
          };
        } else {
          throw Error(`Unknown function ${k}`);
        }
      }
      want(')');
    } else {
      requireThat(scope.has(k), `Unknown name ${k}`);
      z = {
        type: scope.get(k),
        get: (x) => {
          return x.locals.has(k) ? x.locals.get(k) : x.state.vars[k];
        },
      };
      if (peek() === '.') {
        take();
        const field = take();
        const base = z;
        requireThat(
          Object.hasOwn(fields, base.type) && Object.hasOwn(fields[base.type], field),
          `Unknown field ${field}`,
        );
        z = {
          type: fields[base.type][field],
          get: (x) => {
            return base.get(x)[field];
          },
        };
      } else if (peek() === '[') {
        checked(z, 'windows');
        take();
        const dn = checked(read(), 'mm');
        want(']');
        z = {
          type: 'window',
          get: (x) => {
            return x.state.vars[k].data[dn.get(x)] ?? [];
          },
        };
      }
    }
    if (peek() === 'exists') {
      take();
      const base = z;
      z = {
        type: 'bool',
        get: (x) => {
          return (base.get(x) ?? null) !== null;
        },
      };
    }
    while (priority.get(peek()) > min) {
      const op = take();
      z = binary(z, op, read(priority.get(op)));
    }
    return z;
  }
  const expr = checked(read(), expected);
  requireThat(i === tokens.length, `Unexpected token ${peek()}`);
  return Object.assign(expr.get, { type: expr.type });
}
