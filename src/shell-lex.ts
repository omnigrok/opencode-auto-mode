// Position-aware shell scanner. One scanner owns shell syntax for the whole
// classifier: quote states, escapes, and heredocs decide which metacharacters
// can actually execute code. Anything the shell itself could not parse is
// reported as ambiguous so callers fail closed.

export type DynamicKind =
  | "command-substitution" // $( or $(( bare or inside double quotes; also inside unquoted heredoc bodies
  | "backticks" // ` bare or inside double quotes; also inside unquoted heredoc bodies
  | "subshell-grouping" // unquoted unescaped ( ; a lone ) never qualifies
  | "process-substitution" // <( or >( unquoted

export type ShellScan = {
  words: string[] // for path mining and gitArguments; quote chars and shell-meaningless escapes resolved
  quoted: boolean[] // parallel to words; true when the word contains a quoted span — its text is data, not syntax
  live: string // command text with quoted spans and heredoc bodies removed; structure (parens, ;, |) preserved
  dynamic: DynamicKind[] // de-duplicated; empty = nothing here can execute code
  ambiguous: boolean // unbalanced quote, unterminated heredoc, trailing \ at EOF, malformed heredoc delimiter
}

type PendingHeredoc = { delimiter: string; quoted: boolean; stripTabs: boolean }

// Inside double quotes bash only removes the backslash before these; every
// other \c pair stays literal text (\n, \t, \q are deterministic).
const DOUBLE_QUOTE_ESCAPES = new Set(["$", "`", '"', "\\", "\n"])
// Flush characters kept byte-compatible with the old shellPathWords:
// whitespace, ;, |, & flush; ( and ) also flush but ( records the fact.
const FLUSH = /[\s;|&]/

function parseHeredocDelimiter(command: string, index: number): { heredoc: PendingHeredoc; next: number } | { malformed: true; next: number } {
  let i = index
  let stripTabs = false
  if (command[i] === "-") { stripTabs = true; i += 1 }
  const lead = command[i]
  if (lead === "'" || lead === '"') {
    const end = command.indexOf(lead, i + 1)
    if (end === -1) return { malformed: true, next: command.length }
    const delimiter = command.slice(i + 1, end)
    let next = end + 1
    if (!delimiter || (next < command.length && !FLUSH.test(command[next] ?? " ") && command[next] !== "(" && command[next] !== ")" && command[next] !== "<" && command[next] !== ">")) return { malformed: true, next }
    return { heredoc: { delimiter, quoted: true, stripTabs }, next }
  }
  if (lead === "\\" && i + 1 < command.length && !/[\s;|&()<>\\'"`$]/.test(command[i + 1] ?? "")) {
    // <<\EOF form quotes the delimiter; the backslash is consumed by bash.
    let j = i + 2
    while (j < command.length && !FLUSH.test(command[j] ?? " ") && !"()<>".includes(command[j] ?? "")) j += 1
    const delimiter = command.slice(i + 1, j)
    if (!delimiter || /["'`$\\]/.test(delimiter)) return { malformed: true, next: j }
    return { heredoc: { delimiter, quoted: true, stripTabs }, next: j }
  }
  let j = i
  while (j < command.length && !FLUSH.test(command[j] ?? " ") && !"()<>".includes(command[j] ?? "")) j += 1
  const delimiter = command.slice(i, j)
  // $ or backtick in a delimiter names a variable-expanded heredoc target the
  // scanner cannot resolve; fail closed. Quote characters mid-delimiter are
  // mixed-quoting forms outside this scanner's contract.
  if (!delimiter || /[$`'"\\]/.test(delimiter)) return { malformed: true, next: j }
  return { heredoc: { delimiter, quoted: false, stripTabs }, next: j }
}

export function scanShell(command: string): ShellScan {
  const words: string[] = []
  const quotedFlags: boolean[] = []
  const dynamic = new Set<DynamicKind>()
  let ambiguous = false
  let current = ""
  let currentQuoted = false
  let live = ""
  let mode: "bare" | "single" | "double" = "bare"
  const pending: PendingHeredoc[] = []
  let body: PendingHeredoc | null = null
  let bodyLine = ""
  const flush = () => {
    if (current) {
      words.push(current)
      quotedFlags.push(currentQuoted)
      current = ""
      currentQuoted = false
    }
  }

  let i = 0
  while (i < command.length) {
    const char = command[i] ?? ""

    if (body) {
      if (char === "\n") {
        const candidate = body.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine
        if (candidate === body.delimiter) {
          body = null
          if (pending.length > 0) { body = pending.shift() as PendingHeredoc; bodyLine = "" }
        } else bodyLine = ""
        i += 1
        continue
      }
      if (body.quoted) { bodyLine += char; i += 1; continue }
      if (char === "\\") {
        const next = command[i + 1]
        // A backslash-newline continuation inside a body changes line joining
        // the delimiter match depends on; fail closed.
        if (next === undefined) { ambiguous = true; i += 1; continue }
        if (next === "\n") { ambiguous = true; i += 2; continue }
        bodyLine += next
        i += 2
        continue
      }
      if (char === "$" && command[i + 1] === "(") { dynamic.add("command-substitution"); bodyLine += "$("; i += 2; continue }
      if (char === "`") { dynamic.add("backticks"); bodyLine += char; i += 1; continue }
      if ((char === "<" || char === ">") && command[i + 1] === "(") { dynamic.add("process-substitution"); bodyLine += `${char}(`; i += 2; continue }
      bodyLine += char
      i += 1
      continue
    }

    if (mode === "single") {
      if (char === "'") mode = "bare"
      else current += char
      i += 1
      continue
    }

    if (mode === "double") {
      if (char === '"') { mode = "bare"; i += 1; continue }
      if (char === "\\") {
        const next = command[i + 1]
        if (next === undefined) { ambiguous = true; i += 1; continue }
        if (DOUBLE_QUOTE_ESCAPES.has(next)) { if (next !== "\n") current += next; i += 2; continue }
        // bash keeps \c literal for other c; the word stays deterministic.
        current += `\\${next}`
        i += 2
        continue
      }
      if (char === "`") { dynamic.add("backticks"); current += char; i += 1; continue }
      if (char === "$" && command[i + 1] === "(") { dynamic.add("command-substitution"); current += "$("; i += 2; continue }
      current += char
      i += 1
      continue
    }

    // bare
    if (char === "'") { mode = "single"; currentQuoted = true; i += 1; continue }
    if (char === '"') { mode = "double"; currentQuoted = true; i += 1; continue }
    if (char === "\\") {
      const next = command[i + 1]
      if (next === undefined) { ambiguous = true; i += 1; continue }
      current += next
      live += next
      i += 2
      continue
    }
    if (char === "`") { dynamic.add("backticks"); current += char; live += char; i += 1; continue }
    if (char === "$" && command[i + 1] === "(") { dynamic.add("command-substitution"); current += "$("; live += "$("; i += 2; continue }
    if ((char === "<" || char === ">") && command[i + 1] === "(") { dynamic.add("process-substitution"); current += `${char}(`; live += `${char}(`; i += 2; continue }
    if (char === "<" && command[i + 1] === "<") {
      if (command[i + 2] === "<") { current += "<<<"; live += "<<<"; i += 3; continue }
      flush()
      live += "<<"
      const parsed = parseHeredocDelimiter(command, i + 2)
      if ("heredoc" in parsed) pending.push(parsed.heredoc)
      else ambiguous = true
      i = parsed.next
      continue
    }
    if (char === "(") { dynamic.add("subshell-grouping"); flush(); live += "("; i += 1; continue }
    if (char === ")") { flush(); live += ")"; i += 1; continue }
    if (char === "\n") {
      flush()
      live += "\n"
      if (pending.length > 0) { body = pending.shift() as PendingHeredoc; bodyLine = "" }
      i += 1
      continue
    }
    if (FLUSH.test(char)) { flush(); live += char; i += 1; continue }
    current += char
    live += char
    i += 1
  }

  flush()
  if (mode !== "bare") ambiguous = true
  if (body) {
    // bash implicitly terminates the final body line at end of input, so a
    // delimiter with no trailing newline is complete, not unterminated.
    const candidate = body.stripTabs ? bodyLine.replace(/^\t+/, "") : bodyLine
    if (candidate === body.delimiter) body = null
  }
  if (body !== null || pending.length > 0) ambiguous = true
  return { words, quoted: quotedFlags, live, dynamic: [...dynamic], ambiguous }
}
