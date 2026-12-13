// Evaluate archived DIL expressions over data only. No host objects or callable properties.
(function () {
  "use strict";
  const priority = new Map([["||",0.5],["&&",1],["===",2],["!==",2],["<",2],[">",2],["+",3],["-",3],["*",4],["/",4]]);
  function requireValue(ok) {
    if (!ok) throw new Error("Unsupported GenUI expression");
  }

  function compile(source) {
    const lex = /\s*("(?:[^"\\]|\\.)*"|`[^`]*`|\d+(?:\.\d+)?|[a-zA-Z_]\w*|===|!==|&&|\|\||=>|\.\.\.|\S)/gy;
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
      if (take("{")) {
        const fields = [];
        do {
          const key = name();
          expect(":");
          fields.push([key, expression()]);
        } while (take(","));
        expect("}");
        return env => Object.fromEntries(fields.map(([key,read]) => [key,scalar(read(env))]));
      }
      if (take("[")) {
        if (take("]")) return () => [];
        if (tokens[pos] !== "...") {
          const entries = [];
          do { entries.push(expression()); } while (take(","));
          expect("]");
          return env => entries.map(entry => dataValue(entry(env)));
        }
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
      if (id === "Object") {
        expect("."); expect("keys"); expect("(");
        const value = expression();
        expect(")"); expect("."); expect("length");
        return env => {
          const record = value(env);
          requireValue(record && typeof record === "object");
          return Object.keys(record).length;
        };
      }
      if (id === "Math") {
        expect(".");
        const fn = new Map([["round", Math.round], ["min", Math.min], ["max", Math.max]]).get(name());
        requireValue(fn);
        expect("(");
        const values = args();
        return env => fn(...values.map(f => scalar(f(env))));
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
          const optional = tokens[pos] === "||";
          value = env => field(left(env),index(env),optional);
        } else {
          const op = tokens[pos];
          if (!(priority.get(op) > level)) break;
          pos++;
          const right = expression(priority.get(op));
          value = op === "&&" ? env => scalar(left(env)) && scalar(right(env))
            : op === "||" ? env => scalar(left(env)) || scalar(right(env))
            : env => binary(op,scalar(left(env)),scalar(right(env)));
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
  function dataValue(value) {
    if (value && typeof value === "object") return value;
    return scalar(value);
  }
  function scalar(value) {
    requireValue(typeof value === "boolean" || Number.isFinite(value) ||
      typeof value === "string" && value.length <= 16384);
    return value;
  }
  function field(object,key,optional = false) {
    if (optional && object && typeof object === "object" && Number.isInteger(key) && !Object.hasOwn(object,key)) return "";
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
    if (typeof value === "string" && key === "toUpperCase") return scalar(value.toUpperCase());
    if (typeof value === "string" && key === "indexOf") return value.indexOf(scalar(first));
    requireValue(Array.isArray(value) && value.length <= 512);
    if (key === "includes") return value.includes(scalar(first));
    if (key === "join") return scalar(value.map(scalar).join(scalar(first)));
    requireValue(typeof first === "function");
    if (key === "map") return value.map((x,i) => dataValue(first(x,i)));
    if (key === "sort") return value.slice().sort((a,b) => scalar(first(a,b)));
    if (key === "find") return value.find(first);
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
    const setters = new Map(spec.states.map(s => [s.setter,s.name]));
    function action(handler,env) {
      const match = /^(?:\(\s*(\w*)\s*\)|(\w+))\s*=>\s*([\s\S]+)$/.exec(handler);
      const body = match ? match[3] : handler;
      const calls = body.startsWith("{") && body.endsWith("}")
        ? body.slice(1,-1).split(";").map(s => s.trim()).filter(Boolean) : [body];
      const updates = calls.map(call => {
        const parts = /^(\w+(?:\.\w+)?)\(([\s\S]*)\)$/.exec(call);
        const target = parts ? parts[1] : call;
        requireValue(setters.has(target) || (target === "GenUI.copy" && calls.length === 1));
        return {target, argument:parts?.[2]};
      });
      return input => {
        env.get(budget).left = 10000;
        const scope = new Map(env);
        if (match) scope.set(match[1] || match[2],input);
        const state = new Map(spec.states.map(s => [s.name,env.get(s.name)]));
        for (const {target,argument} of updates) {
          let next = argument ? read(argument,scope) : input;
          if (target === "GenUI.copy") {
            navigator.clipboard.writeText(String(scalar(next))).catch(() => {});
            return;
          }
          const name = setters.get(target);
          if (typeof next === "function") next = next(state.get(name));
          state.set(name,Array.isArray(next) ? next.map(dataValue) : scalar(next));
        }
        refresh(state);
      };
    }

    function svg(markup,env) {
      // Resolve conditional fragments before passing the result to the viewer's SVG allowlist.
      return markup.replace(/\{#if\s+([^{}]+)\}([\s\S]*?)\{\/if\}/g, (_,test,body) => {
        const branches = body.split(/\{:else(?:\s+if\s+([^{}]+))?\}/);
        for (let i=0; i<branches.length; i+=2) {
          const condition = i ? branches[i-1] : test;
          if (!condition || read(condition,env)) return branches[i];
        }
        return "";
      }).replace(/\{([^{}]+)\}/g, (_,s) => String(scalar(read(s,env)))
        .replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll('"',"&quot;"));
    }
    function bindField(item,source,env) {
      const target = /^(\w+)(?:\[(.+)\])?(\s*\|\|\s*"")?$/.exec(source);
      requireValue(target && spec.states.some(s => s.name === target[1]));
      const key = target[2] && scalar(read(target[2],env));
      const name = target[1];
      const value = env.get(name);
      const initial = key === undefined ? value : field(value,key,Boolean(target[3]));
      requireValue(typeof initial === "string");
      item.options.selected = item.options.default = initial;
      item.options.change = next => {
        const current = formState.get(name);
        formState.set(name,key === undefined ? next : {...current,[key]:next});
        if (item.component === "radio-group" && spec.conditional) refresh(formState);
      };
    }
    const formState = new Map();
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
          const split = node.otherwise ?? node.children.length;
          const branch = read(node.expression,env) ? node.children.slice(0,split) : node.children.slice(split);
          output.push(...expand(branch,env));
        } else if (node.kind === "image") {
          output.push(node);
        } else if (node.kind === "svg") {
          output.push({kind:"svg", markup:svg(node.markup,env)});
        } else if (node.kind === "markdown") {
          output.push({kind:"markdown", text:node.text.replace(/\{([^{}]+)\}/g, (_,s) => scalar(read(s,env)))});
        } else {
          const options = {...node.options};
          const item = {kind:"layout", component:node.component, options, children:expand(node.children,env)};
          if (node.component === "pressable") {
            const branch = node.children.find(child => child.component === "if");
            if (branch) {
              item.expandable = true;
              item.expanded = Boolean(read(branch.expression,env));
            }
          }
          for (const [key,source] of Object.entries(node.bindings || {})) {
            if (spec.prompt && ["onClick","onChange","disabled"].includes(key)) continue;
            if (spec.prompt && key === "checked" && node.component === "checkbox") {
              const match = /^(\w+)\.includes\((\w+)\)$/.exec(source);
              requireValue(match && Array.isArray(formState.get(match[1])));
              const value = scalar(read(match[2],env));
              options.checked = formState.get(match[1]).includes(value);
              options.change = checked => {
                const list = formState.get(match[1]);
                formState.set(match[1],checked ? [...list,value] : list.filter(x => x !== value));
              };
            } else if (spec.prompt && key === "value" && ["radio-group","select","textarea","input"].includes(node.component)) {
              bindField(item,source,env);
            } else if (spec.prompt && key === "options") {
              const map = /^(\w+\.\w+)\.map\(\((\w+),(\w+)\)=>\(\{label:("[A-Z]+")\[\3\]\+("(?:[^"\\]|\\.)*")\+\2,value:\4\[\3\]\}\)\)$/.exec(source);
              requireValue(map);
              const labels = read(map[1],env);
              const keys = JSON.parse(map[4]);
              requireValue(Array.isArray(labels) && labels.length === keys.length);
              options.options = labels.map((label,i) => ({value:keys[i],label:keys[i]+JSON.parse(map[5])+scalar(label)}));
            } else if (key === "onClick" || key === "onChange") item.activate = action(source,env);
            else if (key === "options") options.options = JSON.parse(source);
            else options[key] = scalar(read(source,env));
          }
          if (spec.prompt && node.component === "button") {
            options.prompt = [() => {
              const local = new Map(env).set(budget,{left:10000});
              for (const [name,value] of formState) local.set(name,value);
              try { return scalar(read(spec.prompt,local)); } catch { return null; }
            }];
          }
          output.push(item);
        }
      }
      return output;
    }
    function refresh(state) {
      const env = new Map(Object.entries(spec.data));
      env.set(budget,{left:10000});
      for (const field of spec.states) {
        const initial = state ? state.get(field.name) : spec.prompt ? field.literal : read(field.initial,env);
        if (spec.prompt && !state) formState.set(field.name,initial);
        env.set(field.name,initial);
      }
      for (const [name,source] of Object.entries(spec.computed)) {
        if (Array.isArray(source)) {
          env.set(name,source.map(row => Object.fromEntries(Object.entries(row).map(([key,value]) =>
            [key,typeof value === "string" && value.startsWith("`") ? read(value,env) : value]))));
        } else env.set(name,read(source,env));
      }
      const focus = Array.from(root.querySelectorAll("input,button")).indexOf(document.activeElement);
      const next = document.createElement("div");
      draw(next,expand([model],env));
      if (root.querySelector("details[open]") && next.querySelector("details")) next.querySelector("details").open = true;
      root.replaceChildren(...next.childNodes);
      root.querySelectorAll("input,button")[focus]?.focus({preventScroll:true});
    }
    refresh();
  };
})();
