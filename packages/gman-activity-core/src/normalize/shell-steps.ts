// Reads a shell command line into the simple commands it runs, for risk-flags.ts.
//
// It knows quotes, comments, line continuations, heredocs, redirections, subshells and
// command substitutions; it doesn't expand anything. One pass, linear in the input, and
// it never throws: past a limit it stops and returns what it has read.

export interface Command {
  words: string[];
  /** Files it redirects output into. */
  writes: string[];
  /** Heredoc and here-string text. */
  bodies: string[];
  /** What followed it: "|" when its output goes to the next command. */
  op: string;
}
/** "(" and ")" mark where a subshell or substitution begins and ends. */
export type Step = Command | "(" | ")";

const MAX_STEPS = 4000;
const MAX_NESTING = 24;
/** Enough of a substitution's text to recognise `$(mktemp -d)`. */
const MAX_SUBSTITUTION_TEXT = 256;

const blank = (): Command => ({ words: [], writes: [], bodies: [], op: "" });

class Reader {
  readonly steps: Step[] = [];
  private i = 0;
  private muted = 0;
  constructor(private readonly src: string) {}

  private push(s: Step): void {
    if (this.muted > 0) return;
    if (this.steps.length >= MAX_STEPS) this.i = this.src.length;
    else this.steps.push(s);
  }

  /** Reads commands up to the `)` that closes this level, or the end of the text. */
  read(nesting = 0): void {
    const { src } = this;
    if (nesting > MAX_NESTING) {
      this.i = src.length;
      return;
    }
    let cmd = blank();
    let word = "";
    let has = false;
    let next: "word" | "write" | "body" | "skip" = "word";
    let heredocs: Array<{ end: string; tabs: boolean; into: string[] }> = [];

    const endWord = () => {
      if (!has) return;
      if (next === "word") cmd.words.push(word);
      else if (next === "write") cmd.writes.push(word);
      else if (next === "body") cmd.bodies.push(word);
      word = "";
      has = false;
      next = "word";
    };
    const endCommand = (op: string) => {
      endWord();
      next = "word";
      cmd.op = op;
      if (cmd.words.length > 0 || cmd.writes.length > 0) this.push(cmd);
      cmd = blank();
    };
    const add = (s: string) => {
      word += s;
      has = true;
    };
    /** `2>`: the number belongs to the redirection, not the command. */
    const redirect = (kind: typeof next) => {
      if (/^\d{1,3}$/.test(word)) {
        word = "";
        has = false;
      }
      endWord();
      next = kind;
    };

    while (this.i < src.length) {
      const c = src[this.i];
      const d = src[this.i + 1];
      if (c === "\\") {
        if (d === "\n") this.i += 2;
        else if (d === "\r" && src[this.i + 2] === "\n") this.i += 3;
        else {
          add(d ?? "");
          this.i += 2;
        }
      } else if (c === "'") {
        const end = src.indexOf("'", this.i + 1);
        add(src.slice(this.i + 1, end < 0 ? src.length : end));
        this.i = end < 0 ? src.length : end + 1;
      } else if (c === '"') {
        this.i++;
        add(this.doubleQuoted(nesting));
      } else if (c === "$") add(this.dollar(nesting, false));
      else if (c === "`") add(this.backticks(nesting));
      else if (c === "#" && !has) {
        const end = src.indexOf("\n", this.i);
        this.i = end < 0 ? src.length : end;
      } else if (c === " " || c === "\t" || c === "\r") {
        endWord();
        this.i++;
      } else if (c === "\n") {
        endCommand("\n");
        this.i++;
        for (const h of heredocs) h.into.push(this.heredoc(h.end, h.tabs));
        heredocs = [];
      } else if (c === "(") {
        this.i++;
        if (d === ")") {
          // name() { ... }
          this.i++;
          word = "";
          has = false;
          cmd = blank();
        } else if (!has && cmd.words.every((w) => STARTS_COMMAND.has(w))) {
          if (d === "(" && this.skipArithmetic()) continue;
          this.push("(");
          this.read(nesting + 1);
          this.push(")");
        } else {
          // An array or a pattern: not commands.
          const from = this.i - 1;
          this.muted++;
          this.read(nesting + 1);
          this.muted--;
          add(src.slice(from, Math.min(this.i, from + MAX_SUBSTITUTION_TEXT)));
        }
      } else if (c === ")") {
        endCommand(")");
        this.i++;
        if (nesting > 0) return;
      } else if (c === ";") {
        endCommand(";");
        this.i++;
      } else if (c === "&" && d === ">") {
        redirect("write");
        this.i += src[this.i + 2] === ">" ? 3 : 2;
      } else if (c === "&" || c === "|") {
        const pipe = c === "|" && d !== "|";
        endCommand(pipe ? "|" : d === c ? c + c : c);
        this.i += d === c || (pipe && d === "&") ? 2 : 1;
      } else if ((c === "<" || c === ">") && d === "(") {
        this.i++;
        add(this.substitution(nesting));
      } else if (c === "<") {
        if (src.startsWith("<<<", this.i)) {
          redirect("body");
          this.i += 3;
        } else if (d === "<") {
          const m = /^<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([^\s;&|<>()'"]+))/.exec(src.slice(this.i, this.i + 256));
          redirect("word");
          if (m) heredocs.push({ end: m[2] ?? m[3] ?? m[4], tabs: m[1] === "-", into: cmd.bodies });
          this.i += m ? m[0].length : 2;
        } else {
          redirect("skip");
          this.i += d === "&" ? 2 : 1;
        }
      } else if (c === ">") {
        const toFd = d === "&" && /[\d-]/.test(src[this.i + 2] ?? "");
        redirect(toFd ? "skip" : "write");
        this.i += d === ">" || d === "|" || d === "&" ? 2 : 1;
      } else {
        add(c);
        this.i++;
      }
    }
    endCommand("");
  }

  private heredoc(end: string, tabs: boolean): string {
    const { src } = this;
    const from = this.i;
    while (this.i < src.length) {
      const nl = src.indexOf("\n", this.i);
      const stop = nl < 0 ? src.length : nl;
      const at = this.i;
      const line = src.slice(at, stop).replace(/\r$/, "");
      this.i = stop + 1;
      if ((tabs ? line.replace(/^\t+/, "") : line) === end) return src.slice(from, at);
    }
    this.i = src.length;
    return src.slice(from);
  }

  /** After the opening quote, up to and past the closing one. */
  private doubleQuoted(nesting: number): string {
    const { src } = this;
    let out = "";
    while (this.i < src.length) {
      const c = src[this.i];
      if (c === '"') {
        this.i++;
        break;
      }
      if (c === "\\") {
        const d = src[this.i + 1] ?? "";
        if (d !== "\n") out += '"\\$`'.includes(d) ? d : c + d;
        this.i += 2;
      } else if (c === "$") out += this.dollar(nesting, true);
      else if (c === "`") out += this.backticks(nesting);
      else {
        out += c;
        this.i++;
      }
    }
    return out;
  }

  private dollar(nesting: number, quoted: boolean): string {
    const { src } = this;
    const from = this.i;
    const d = src[from + 1];
    if (d === "(") {
      this.i += 2;
      if (src[from + 2] === "(" && this.skipArithmetic()) return "$((…))";
      this.i = from + 1;
      return "$" + this.substitution(nesting);
    }
    if (d === "{") {
      let open = 0;
      while (this.i < src.length) {
        const c = src[this.i++];
        if (c === "{") open++;
        else if (c === "}" && --open === 0) break;
      }
      return src.slice(from, this.i);
    }
    if (d === "'" && !quoted) {
      this.i += 2;
      let out = "";
      while (this.i < src.length && src[this.i] !== "'") {
        if (src[this.i] === "\\") this.i++;
        out += src[this.i++] ?? "";
      }
      this.i++;
      return out;
    }
    this.i++;
    return d === '"' && !quoted ? "" : "$";
  }

  /** At the `(` of a substitution. Its commands become steps; its text is returned, cut short. */
  private substitution(nesting: number): string {
    const from = this.i++;
    this.push("(");
    this.read(nesting + 1);
    this.push(")");
    return this.src.slice(from, Math.min(this.i, from + MAX_SUBSTITUTION_TEXT));
  }

  private backticks(nesting: number): string {
    const { src } = this;
    const from = ++this.i;
    while (this.i < src.length && src[this.i] !== "`") this.i += src[this.i] === "\\" ? 2 : 1;
    const text = src.slice(from, this.i);
    this.i++;
    if (this.muted === 0 && nesting < MAX_NESTING) {
      const inner = new Reader(text);
      inner.read(nesting + 1);
      this.push("(");
      for (const s of inner.steps) this.push(s);
      this.push(")");
    }
    return `$(${text.slice(0, MAX_SUBSTITUTION_TEXT)})`;
  }

  /** Just past the first `(` of `((`: skips to the closing `))` if there is one. */
  private skipArithmetic(): boolean {
    const end = this.src.indexOf("))", this.i);
    if (end < 0) return false;
    this.i = end + 2;
    return true;
  }
}

/** Words after which the shell still expects a command. */
export const STARTS_COMMAND: ReadonlySet<string> = new Set(["if", "then", "else", "elif", "while", "until", "do", "!", "{", "time"]);

export function shellSteps(text: string): Step[] {
  const r = new Reader(text);
  r.read();
  return r.steps;
}
