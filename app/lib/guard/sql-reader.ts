/**
 * Splits SQL into its statements for the evidence classifier. Comments are
 * removed and quoted text is emptied, so `select '; drop table x'` stays one
 * SELECT and `-- tidy up\nDROP TABLE x` is a DROP.
 */

export interface SqlStatement {
  /** Lower case, no comments, quoted text emptied. Starts with `\` for a psql
   *  meta-command. */
  code: string;
  /** Contents of its dollar-quoted strings, and of every string in a `DO`: the
   *  code of the block. */
  bodies: string[];
}

// Each unclosed dollar quote costs a search to the end of the text.
const MAX_OPEN_DOLLAR_QUOTES = 50;

function split(sql: string, backslashEscapes: boolean): { statements: SqlStatement[]; open: boolean } {
  const statements: SqlStatement[] = [];
  const n = sql.length;
  let code = '';
  let bodies: string[] = [];
  let open = false;
  let openDollarQuotes = 0;
  const end = () => {
    const trimmed = code.trim();
    if (trimmed) statements.push({ code: trimmed.toLowerCase(), bodies });
    code = '';
    bodies = [];
  };

  let i = 0;
  while (i < n) {
    const ch = sql[i] as string;
    if (ch === ';') {
      end();
      i++;
    } else if (ch === '-' && sql[i + 1] === '-') {
      const eol = sql.indexOf('\n', i);
      i = eol === -1 ? n : eol;
    } else if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1; // PostgreSQL nests block comments
      i += 2;
      while (i < n && depth > 0) {
        if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else if (sql.startsWith('/*', i)) { depth++; i += 2; }
        else i++;
      }
      if (depth > 0) open = true;
      code += ' ';
    } else if (ch === "'" || ch === '"') {
      const escapes = ch === "'" && (backslashEscapes || /(?:^|[^\w$])e$/i.test(code.slice(-2)));
      const start = ++i;
      while (i < n && sql[i] !== ch) i += escapes && sql[i] === '\\' ? 2 : 1;
      if (i >= n) open = true;
      // The code of a DO block can also stand in plain quotes.
      if (ch === "'" && /^\s*do\b/i.test(code.slice(0, 80))) bodies.push(sql.slice(start, i));
      i++;
      code += ch + ch;
    } else if (ch === '$' && openDollarQuotes < MAX_OPEN_DOLLAR_QUOTES && !/[\w$]$/.test(code.slice(-1))) {
      const tag = /^\$(?:[a-z_]\w*)?\$/i.exec(sql.slice(i, i + 80))?.[0];
      const close = tag ? sql.indexOf(tag, i + tag.length) : -1;
      if (tag && close !== -1) {
        bodies.push(sql.slice(i + tag.length, close));
        code += '$$';
        i = close + tag.length;
      } else {
        if (tag) openDollarQuotes++;
        code += ch;
        i++;
      }
    } else if (ch === '\\') {
      // A psql meta-command ends the statement before it and runs to the end of
      // its line or to `\\`. `\;` and `\\` themselves only separate.
      end();
      if (sql[i + 1] === ';' || sql[i + 1] === '\\') {
        i += 2;
      } else {
        const rest = /^\\[^\n\\]*/.exec(sql.slice(i))?.[0] ?? ch;
        code = rest;
        end();
        i += rest.length;
      }
    } else {
      code += ch;
      i++;
    }
  }
  end();
  return { statements, open };
}

/**
 * Every statement in the text. Where the text can be read in more than one way
 * (a backslash in front of a quote, a quote that never closes) the statements
 * of both readings are returned: the caller takes the worst.
 */
export function readSqlStatements(sql: string): SqlStatement[] {
  const { statements, open } = split(sql, false);
  if (/\\'/.test(sql)) statements.push(...split(sql, true).statements);
  if (open) {
    for (const part of sql.split(/[;\n]/)) {
      const code = part.trim().toLowerCase();
      if (code) statements.push({ code, bodies: [] });
    }
  }
  return statements;
}
