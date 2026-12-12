// Evaluate archived DIL expressions over data only. No host objects or callable properties.
(function () {
  "use strict";
  const priority = new Map([["===",1],["!==",1],["<",1],[">",1],["+",2],["-",2],["*",3],["/",3]]);
  function requireValue(ok) {
    if (!ok) throw new Error("Unsupported GenUI expression");
  }

  function compile(source) {
    const lex = /\s*("(?:[^"\\]|\\.)*"|`[^`]*`|\d+(?:\.\d+)?|[a-zA-Z_]\w*|===|!==|=>|\.\.\.|\S)/gy;
    const tokens = [];
    source = source.trim();
    while (lex.lastIndex < source.length) {
      const token = lex.exec(source);
      requireValue(token && tokens.length < 256);
      tokens.push(token[1]);
    }
    let pos = 0;
    function take(token) {
      if (tokens[pos] !== token) return false;
      pos++;
      return true;
    }
    function expect(token) { requireValue(take(token)); }
    function name() {
      const key = tokens[pos++];
      requireValue(key && /^[a-zA-Z_]\w*$/.test(key));
      return key;
    }
    function args() {
      const list = [];
      if (!take(")")) {
        do { list.push(expression()); } while (take(","));
        expect(")");
      }
      return list;
    }
    function primary() {
      const token = tokens[pos];
      if (take("(")) {
        const value = expression();
        expect(")");
        return value;
      }
      if (take("[")) {
        if (take("]")) return () => [];
        expect("...");
        const base = expression();
        expect(",");
        const entry = expression();
        expect("]");
        return env => {
          const list = base(env);
          requireValue(Array.isArray(list) && list.length < 512);
          return [...list, entry(env)];
        };
      }
      if (token?.startsWith("`")) {
        pos++;
        const parts = token.slice(1,-1).split(/\$\{([^{}]*)\}/);
        const fields = parts.map((s,i) => i % 2 ? compile(s) : () => s);
        return env => fields.map(f => scalar(f(env))).join("");
      }
      if (/^(?:"|\d|true$|false$)/.test(token)) {
        pos++;
        const literal = JSON.parse(token);
        return () => literal;
      }
      const id = name();
      if (id === "Math") {
        expect("."); expect("round"); expect("(");
        const value = expression();
        expect(")");
        return env => Math.round(scalar(value(env)));
      }
      if ((id === "Number" || id === "String") && take("(")) {
        const value = expression();
        expect(")");
        return env => (id === "Number" ? Number : String)(scalar(value(env)));
      }
      return env => {
        requireValue(env.has(id));
        return env.get(id);
      };
    }
    function expression(level = 0) {
      if (!level && (tokens[pos+1] === "=>" || (tokens[pos] === "(" &&
          (tokens[pos+3] === "=>" || tokens[pos+5] === "=>" && tokens[pos+2] === ",")))) {
        const parens = take("(");
        const names = [name()];
        if (parens && take(",")) names.push(name());
        if (parens) expect(")");
        expect("=>");
        const body = expression();
        return env => (...values) => {
          requireValue(--env.get(budget).left >= 0);
          const local = new Map(env);
          names.forEach((key,i) => local.set(key,values[i]));
          return body(local);
        };
      }
      let value = primary();
      while (pos < tokens.length) {
        const left = value;
        if (take(".")) {
          const key = name();
          if (take("(")) {
            const params = args();
            value = env => invoke(left(env), key, params.map(arg => arg(env)));
          } else value = env => field(left(env),key);
        } else if (take("[")) {
          const index = expression();
          expect("]");
          value = env => field(left(env),index(env));
        } else {
          const op = tokens[pos];
          if (!(priority.get(op) > level)) break;
          pos++;
          const right = expression(priority.get(op));
          value = env => binary(op,scalar(left(env)),scalar(right(env)));
        }
      }
      if (!level && take("?")) {
        const condition = value;
        const yes = expression();
        expect(":");
        const no = expression();
        return env => condition(env) ? yes(env) : no(env);
      }
      return value;
    }
    const result = expression();
    requireValue(pos === tokens.length);
    return result;
  }

  const budget = Symbol();
  function scalar(value) {
    requireValue(typeof value === "boolean" || Number.isFinite(value) ||
      typeof value === "string" && value.length <= 16384);
    return value;
  }
  function field(object,key) {
    requireValue(object != null && typeof object !== "function" && Object.hasOwn(object, scalar(key)));
    return object[key];
  }
  function binary(op,a,b) {
    switch (op) {
      case "===": return a === b;
      case "!==": return a !== b;
      case "<": return a < b;
      case ">": return a > b;
      case "+": return scalar(a+b);
      case "-": return a-b;
      case "*": return a*b;
      case "/": return a/b;
    }
  }
  function invoke(value,key,args) {
    const [first,second] = args;
    if (key === "toFixed" && Number.isFinite(value) && Number.isInteger(first) && first >= 0 && first <= 10)
      return value.toFixed(first);
    requireValue(Array.isArray(value) && value.length <= 512);
    if (key === "includes") return value.includes(scalar(first));
    if (key === "join") return scalar(value.map(scalar).join(scalar(first)));
    requireValue(typeof first === "function");
    if (key === "map") return value.map((x,i) => scalar(first(x,i)));
    if (key === "filter") return value.filter(first);
    if (key === "reduce") return value.reduce((n,x) => scalar(first(n,x)),scalar(second));
    throw new Error("Unsupported GenUI operation");
  }

  window.ccaLiveLayout = function (root, model, draw) {
    const spec = model.runtime;
    const expressions = new Map();
    function read(source,env) {
      if (!expressions.has(source)) expressions.set(source,compile(source));
      return expressions.get(source)(env);
    }
    function action(handler,env) {
      const match = /^(?:\(\s*(\w*)\s*\)|(\w+))\s*=>\s*(\w+(?:\.\w+)?)\(([\s\S]*)\)$/.exec(handler);
      const target = match ? match[3] : handler;
      requireValue(target === spec.setter || target === "GenUI.copy");
      return input => {
        env.get(budget).left = 10000;
        const scope = new Map(env);
        if (match) scope.set(match[1] || match[2],input);
        let next = match ? read(match[4],scope) : input;
        if (target === "GenUI.copy") {
          navigator.clipboard.writeText(String(scalar(next))).catch(() => {});
          return;
        }
        if (typeof next === "function") next = next(scope.get(spec.state));
        refresh(next);
      };
    }
    function expand(nodes,env) {
      const output = [];
      for (const node of nodes) {
        requireValue(--env.get(budget).left >= 0);
        if (node.component === "each") {
          const loop = /^(.+?)\s+as\s+(\w+)(?:\s*,\s*(\w+))?$/.exec(node.expression);
          requireValue(loop);
          const list = read(loop[1],env);
          requireValue(Array.isArray(list) && list.length <= 512);
          list.forEach((item,i) => {
            const local = new Map(env).set(loop[2],item);
            if (loop[3]) local.set(loop[3],i);
            output.push(...expand(node.children,local));
          });
        } else if (node.component === "if") {
          if (read(node.expression,env)) output.push(...expand(node.children,env));
        } else if (node.kind === "markdown") {
          output.push({kind:"markdown", text:node.text.replace(/\{([^{}]+)\}/g, (_,s) => scalar(read(s,env)))});
        } else {
          const options = {...node.options};
          const item = {kind:"layout", component:node.component, options, children:expand(node.children,env)};
          for (const [key,source] of Object.entries(node.bindings || {})) {
            if (key === "onClick" || key === "onChange") item.activate = action(source,env);
            else if (key === "options") options.options = JSON.parse(source);
            else options[key] = scalar(read(source,env));
          }
          output.push(item);
        }
      }
      return output;
    }
    function refresh(state) {
      const env = new Map(Object.entries(spec.data));
      env.set(budget,{left:10000});
      env.set(spec.state,state === undefined ? read(spec.initial,env) : state);
      for (const [name,source] of Object.entries(spec.computed)) env.set(name,read(source,env));
      const focus = Array.from(root.querySelectorAll("input,button")).indexOf(document.activeElement);
      const next = document.createElement("div");
      draw(next,expand([model],env));
      root.replaceChildren(...next.childNodes);
      root.querySelectorAll("input,button")[focus]?.focus({preventScroll:true});
    }
    refresh();
  };
})();
