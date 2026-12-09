// Human text on a terminal; JSON when --json is given or stdout is not a terminal. In JSON mode
// each command prints one result object (log lines before it, one JSON object per line), and
// progress notes go to stderr only for people.

export class Output {
  /**
   * @param {{json: boolean, stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream}} o
   */
  constructor({ json, stdout = process.stdout, stderr = process.stderr }) {
    this.json = json;
    this.stdout = stdout;
    this.stderr = stderr;
  }

  /** A progress note: stderr for people, nothing in JSON mode. */
  info(msg) {
    if (!this.json) this.stderr.write(`${msg}\n`);
  }

  /** A warning: stderr in both modes, so a JSON reader of stdout is not disturbed. */
  warn(msg) {
    this.stderr.write(`warning: ${msg}\n`);
  }

  /** One log line: NDJSON `{"type":"log",...}` or the bare text. */
  log(entry, text) {
    if (this.json) this.stdout.write(`${JSON.stringify({ type: 'log', ...entry })}\n`);
    else this.stdout.write(`${text}\n`);
  }

  /**
   * The command's result.
   * @param {object} data the JSON object (gets `ok: true` unless it says otherwise)
   * @param {string|string[]|undefined} human lines for people
   */
  result(data, human) {
    if (this.json) {
      this.stdout.write(`${JSON.stringify({ ok: true, ...data })}\n`);
      return;
    }
    if (human === undefined) return;
    const lines = Array.isArray(human) ? human : [human];
    if (lines.length) this.stdout.write(`${lines.join('\n')}\n`);
  }

  /** An error: `{"ok":false,"error":{code,message,...}}` on stdout in JSON mode, else stderr. */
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
