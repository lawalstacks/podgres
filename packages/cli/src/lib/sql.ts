export function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let inDollarQuote = false;
  let dollarTag = '';

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];

    if (ch === '$') {
      const rest = sql.slice(i);
      const match = rest.match(/^\$([^$]*)\$/);
      if (match) {
        const tag = match[0];
        if (!inDollarQuote) {
          inDollarQuote = true;
          dollarTag = tag;
          current += tag;
          i += tag.length - 1;
          continue;
        } else if (tag === dollarTag) {
          inDollarQuote = false;
          current += tag;
          i += tag.length - 1;
          dollarTag = '';
          continue;
        }
      }
    }

    if (ch === ';' && !inDollarQuote) {
      const stmt = current.trim();
      if (stmt) statements.push(stmt);
      current = '';
    } else {
      current += ch;
    }
  }

  const last = current.trim();
  if (last) statements.push(last);

  return statements;
}

export function parseSqlStatements(sql: string): string[] {
  return splitStatements(sql);
}

export function extractDelta(fullSql: string, existingSql: string): string {
  const fullStmts = splitStatements(fullSql);
  const existingStmts = splitStatements(existingSql);

  const normalize = (s: string) => s
    .replace(/--.*$/gm, '')
    .replace(/"[^"]*"/g, m => m.replace(/"/g, '').toLowerCase())
    .replace(/\bIF NOT EXISTS\b/gi, '')
    .replace(/\bIF EXISTS\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  const existingNormalized = new Set(existingStmts.map(normalize));

  return fullStmts
    .filter(stmt => !existingNormalized.has(normalize(stmt)))
    .map(stmt => stmt.endsWith(';') ? stmt : stmt + ';')
    .join('\n');
}
