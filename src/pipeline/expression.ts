import { parse, tokenizer, type AnyNode, type Pattern } from 'acorn';

// Rendering and request planning must see exactly the same expressions.
// Tokenize only when a nested object, literal or comment could hide a close.
export function* expressionSpans(template: string) {
  let start = template.indexOf('${{');
  while (start !== -1) {
    const body = start + 3;
    let close = template.indexOf('}}', body);
    if (close === -1) return;
    if (template.indexOf('}}', close + 1) !== -1 && /['"`{\/]/.test(template.slice(body, close))) {
      const source = template.slice(body);
      try {
        for (const token of topLevelTokens(source)) {
          if (token.type.label === '}' && source.startsWith('}}', token.start)) {
            close = body + token.start;
            break;
          }
        }
      } catch {
        // Legacy filters such as join(/) accept unquoted, non-JS arguments.
      }
    }
    const end = close + 2;
    yield { start, end, expr: template.slice(body, close).trim() };
    start = template.indexOf('${{', end);
  }
}

function* topLevelTokens(source: string) {
  let depth = 0;
  for (const token of tokenizer(source, { ecmaVersion: 'latest' })) {
    if (!depth) yield token;
    const label = token.type.label;
    if (label === '(' || label === '[' || label === '{' || label === '${') depth++;
    else if (label === ')' || label === ']' || label === '}') depth--;
  }
}

export function splitTopLevel(expr: string, delimiter: '|' | ','): string[] {
  const splitBare = () => {
    if (delimiter === '|') return expr.split(/(?<!\|)\|(?!\|)/).map(s => s.trim());
    const comma = expr.indexOf(',');
    return comma < 0 ? [expr] : [expr.slice(0, comma).trim(), expr.slice(comma + 1).trim()];
  };
  if (!/['"`()\[\]{}\/]/.test(expr)) return splitBare();
  const segments: string[] = [];
  let start = 0;
  try {
    for (const token of topLevelTokens(expr)) {
      if (token.type.label === delimiter) {
        segments.push(expr.slice(start, token.start).trim());
        start = token.end;
        if (delimiter === ',') break; // replace takes the entire remainder as its second argument.
      }
    }
  } catch {
    // Keep legacy non-JavaScript filter arguments, such as the bare slash in join(/).
    return splitBare();
  }
  segments.push(expr.slice(start).trim());
  return segments;
}

// Only free references to item and index trigger implicit batches. Object keys,
// member names and local bindings must never multiply a single POST.
function bind(pattern: Pattern, names: Set<string>) {
  switch (pattern.type) {
    case 'Identifier': names.add(pattern.name); break;
    case 'AssignmentPattern': bind(pattern.left, names); break;
    case 'RestElement': bind(pattern.argument, names); break;
    case 'ArrayPattern': for (const part of pattern.elements) if (part) bind(part, names); break;
    case 'ObjectPattern':
      for (const part of pattern.properties) bind(part.type === 'RestElement' ? part.argument : part.value as Pattern, names);
  }
}

export function sourceReads(expr: string) {
  const reads = { data: false, root: false, row: false, writes: false };
  // Resolve uses after the walk. Declarations (including hoisted var) may
  // appear after a reference. Each use keeps its own chain of lexical scopes.
  type Scope = Set<string>;
  const uses: { name: string; scopes: Scope[] }[] = [];
  function visit(node: AnyNode, scopes: Scope[], vars: Scope) {
    const local = scopes[0];
    switch (node.type) {
      case 'Identifier':
        uses.push({ name: node.name, scopes });
        return;
      case 'ThisExpression':
        reads.data = reads.root = true;
        return;
      case 'MemberExpression':
        if (node.object.type === 'ThisExpression' && !scopes.some(s => s.has('this'))) {
          const key = !node.computed && node.property.type === 'Identifier' ? node.property.name
            : node.property.type === 'Literal' ? node.property.value : undefined;
          if (key === 'item' || key === 'index') reads.row = true;
        }
        visit(node.object, scopes, vars);
        if (node.computed) visit(node.property, scopes, vars);
        return;
      case 'Property':
      case 'MethodDefinition':
      case 'PropertyDefinition':
        if (node.computed) visit(node.key, scopes, vars);
        if (node.value) visit(node.value, scopes, vars);
        return;
      case 'LabeledStatement': return visit(node.body, scopes, vars);
      case 'BreakStatement':
      case 'ContinueStatement': return;
      case 'ArrowFunctionExpression':
      case 'FunctionExpression':
      case 'FunctionDeclaration': {
        if (node.type === 'FunctionDeclaration' && node.id) bind(node.id, local);
        const params = new Set<string>();
        if (node.type !== 'ArrowFunctionExpression') params.add('this');
        if (node.id) bind(node.id, params);
        for (const param of node.params) {
          bind(param, params);
          visit(param, [params, ...scopes], vars);
        }
        const body = new Set<string>();
        visit(node.body, [body, params, ...scopes], body);
        return;
      }
      case 'ClassDeclaration':
      case 'ClassExpression':
        if (node.type === 'ClassDeclaration' && node.id) bind(node.id, local);
        scopes = [new Set(['this']), ...scopes];
        if (node.id) bind(node.id, scopes[0]);
        break;
      case 'VariableDeclaration':
        for (const decl of node.declarations) bind(decl.id, node.kind === 'var' ? vars : local);
        break;
      case 'SwitchStatement': {
        visit(node.discriminant, scopes, vars);
        const cases = [new Set<string>(), ...scopes];
        for (const branch of node.cases) visit(branch, cases, vars);
        return;
      }
      case 'StaticBlock':
        vars = new Set();
        scopes = [vars, ...scopes];
        break;
      case 'ForStatement':
      case 'ForOfStatement':
      case 'ForInStatement':
      case 'BlockStatement':
      case 'CatchClause':
        scopes = [new Set(), ...scopes];
        if (node.type === 'CatchClause' && node.param) bind(node.param, scopes[0]);
        break;
      case 'UnaryExpression': if (node.operator === 'delete') reads.writes = true; break;
      case 'AssignmentExpression':
      case 'UpdateExpression': reads.writes = true; break;
    }
    for (const value of Object.values(node)) {
      for (const child of Array.isArray(value) ? value : [value]) {
        if (child && typeof child.type === 'string') visit(child, scopes, vars);
      }
    }
  }
  try {
    const global = new Set<string>();
    visit(parse(`(${expr})`, { ecmaVersion: 'latest' }), [global], global);
    for (const { name, scopes } of uses) {
      if (scopes.some(s => s.has(name))) continue;
      if (name === 'data' || name === 'root') reads[name] = true;
      if (name === 'item' || name === 'index') reads.row = true;
    }
    return reads;
  } catch {
    return { data: true, root: true, row: false, writes: true };
  }
}

/** Filter arguments are literal. Only the expression before the first filter runs. */
export function referencesRow(expr: string): boolean {
  const input = splitTopLevel(expr, '|')[0];
  // resolvePath supports dotted array indices such as item.0.id, which
  // are valid in a pipeline but not in JavaScript.
  return /^item(?:\.[\w$]+)*$/.test(input) || sourceReads(input).row;
}
