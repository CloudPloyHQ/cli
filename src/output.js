export class Output {
  constructor({ json, stdout = process.stdout, stderr = process.stderr }) {
    this.json = json;
    this.stdout = stdout;
    this.stderr = stderr;
  }

  info(msg) {
    if (!this.json) this.stderr.write(`${msg}\n`);
  }

  warn(msg) {
    this.stderr.write(`warning: ${msg}\n`);
  }

  log(entry, text) {
    if (this.json) this.stdout.write(`${JSON.stringify({ type: 'log', ...entry })}\n`);
    else this.stdout.write(`${text}\n`);
  }

  result(data, human) {
    if (this.json) {
      this.stdout.write(`${JSON.stringify({ ok: true, ...data })}\n`);
      return;
    }
    if (human === undefined) return;
    const lines = Array.isArray(human) ? human : [human];
    if (lines.length) this.stdout.write(`${lines.join('\n')}\n`);
  }

  error(err) {
    if (this.json) {
      const e = typeof err.toJSON === 'function' ? err.toJSON() : { code: 'error', message: String(err.message ?? err) };
      this.stdout.write(`${JSON.stringify({ ok: false, error: e })}\n`);
      return;
    }
    const code = err.code && err.code !== 'usage' ? ` [${err.code}]` : '';
    this.stderr.write(`error${code}: ${err.message ?? err}\n`);
  }
}

export function columns(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd());
}
