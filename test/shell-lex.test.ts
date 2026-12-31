import { describe, expect, test } from "bun:test"

import { scanShell } from "../src/shell-lex.ts"

// Facts table from docs/shell-classifier-design.md: which metacharacters fire
// per state, what heredocs do, and what counts as ambiguous. Words stay
// byte-compatible with the deleted shellPathWords for redirect-attached and
// ; | & whitespace flushing.

describe("scanShell metacharacter facts by state", () => {
  test("bare ( starts subshell grouping", () => {
    expect(scanShell("(cd src && npm test)").dynamic).toEqual(["subshell-grouping"])
  })

  test("bare $( is a command substitution", () => {
    expect(scanShell("echo $(whoami)").dynamic).toEqual(["command-substitution"])
  })

  test("double-quoted $ stays dynamic", () => {
    expect(scanShell('echo "result: $(whoami)"').dynamic).toEqual(["command-substitution"])
  })

  test("bare backtick is dynamic", () => {
    expect(scanShell("echo `date`").dynamic).toEqual(["backticks"])
  })

  test("double-quoted backtick is dynamic", () => {
    expect(scanShell('echo "`date`"').dynamic).toEqual(["backticks"])
  })

  test("<( and >( are process substitutions", () => {
    expect(scanShell("diff <(sort a) <(sort b)").dynamic).toEqual(["process-substitution"])
    expect(scanShell("echo >(tee out)").dynamic).toEqual(["process-substitution"])
  })

  test("single quotes neutralize every metacharacter", () => {
    const scan = scanShell("echo 'a (b) `date` $(whoami) <(x)'")
    expect(scan.dynamic).toEqual([])
    expect(scan.ambiguous).toBe(false)
    expect(scan.words).toEqual(["echo", "a (b) `date` $(whoami) <(x)"])
  })

  test("double-quoted parens are literal text", () => {
    const scan = scanShell('git commit -m "feat(x): y (#12)"')
    expect(scan.dynamic).toEqual([])
    expect(scan.words[3]).toBe("feat(x): y (#12)")
  })

  test("backslash-escaped parens are literal", () => {
    const scan = scanShell("find . \\( -name a \\)")
    expect(scan.dynamic).toEqual([])
    expect(scan.words).toEqual(["find", ".", "(", "-name", "a", ")"])
  })

  test("a lone unquoted ) is neither dynamic nor ambiguous", () => {
    const scan = scanShell("case $1 in start) echo up ;; esac")
    expect(scan.dynamic).toEqual([])
    expect(scan.ambiguous).toBe(false)
    expect(scan.words).toEqual(["case", "$1", "in", "start", "echo", "up", "esac"])
  })

  test("escaped dollar keeps the following paren from substitution", () => {
    const scan = scanShell("echo \\$(date)")
    expect(scan.ambiguous).toBe(false)
    expect(scan.dynamic).toEqual(["subshell-grouping"])
  })

  test("words containing quoted spans are flagged", () => {
    const scan = scanShell('git commit -m "sudo rm" ls')
    expect(scan.words).toEqual(["git", "commit", "-m", "sudo rm", "ls"])
    expect(scan.quoted).toEqual([false, false, false, true, false])
  })

  test("mixed quoted-bare words count as quoted", () => {
    const scan = scanShell("echo 'a'b sudo")
    expect(scan.words).toEqual(["echo", "ab", "sudo"])
    expect(scan.quoted).toEqual([false, true, false])
  })

  test("live text drops quoted spans but keeps bare structure", () => {
    const scan = scanShell('git commit -m "sudo rm" && ls')
    expect(scan.live).not.toContain("sudo")
    expect(scan.live).toContain("&&")
    expect(scanShell(":(){ :|:& };:").live).toContain(":(){")
  })

  test("double-quoted \\$ neutralizes the substitution", () => {
    const scan = scanShell('echo "\\$(date)"')
    expect(scan.dynamic).toEqual([])
    expect(scan.words).toEqual(["echo", "$(date)"])
  })

  test("dynamic kinds are de-duplicated", () => {
    expect(scanShell("echo $(a) $(b)").dynamic).toEqual(["command-substitution"])
  })
})

describe("scanShell escape resolution", () => {
  test("double-quoted \\q is literal text, not ambiguous", () => {
    const scan = scanShell('cat "link\\q/script"')
    expect(scan.ambiguous).toBe(false)
    expect(scan.words).toEqual(["cat", "link\\q/script"])
  })

  test("double-quoted escape set resolves as bash does", () => {
    const scan = scanShell('echo "a\\$b\`c\\"d\\\\e"')
    expect(scan.words).toEqual(["echo", "a$b`c\"d\\e"])
  })

  test("single-quoted backslash stays literal", () => {
    expect(scanShell("printf '%s\\n'").words).toEqual(["printf", "%s\\n"])
  })

  test("bare escape resolves into the word", () => {
    expect(scanShell("cat link\\/script").words).toEqual(["cat", "link/script"])
  })
})

describe("scanShell word splitting compatibility", () => {
  const redirectWords: Record<string, string[]> = {
    ">": ["printf", "x", ">link/target"],
    ">>": ["printf", "x", ">>link/target"],
    "2>": ["printf", "x", "2>link/target"],
    "<": ["printf", "x", "<link/target"],
    ">|": ["printf", "x", ">", "link/target"],
    "<>": ["printf", "x", "<>link/target"],
    "&>": ["printf", "x", ">link/target"],
    "&>>": ["printf", "x", ">>link/target"],
  }
  test.each(Object.entries(redirectWords))(
    "redirect %s splits words like shellPathWords",
    (redirect, words) => {
      expect(scanShell(`printf x ${redirect}link/target`).words).toEqual(words)
    },
  )

  test("; | & and whitespace flush words", () => {
    expect(scanShell("true&&./link/script").words).toEqual(["true", "./link/script"])
    expect(scanShell("true;./link/script").words).toEqual(["true", "./link/script"])
    expect(scanShell("true|./link/script").words).toEqual(["true", "./link/script"])
    expect(scanShell("a\nb").words).toEqual(["a", "b"])
  })

  test("quotes mid-word join one word", () => {
    expect(scanShell('cat ./"link"/script').words).toEqual(["cat", "./link/script"])
    expect(scanShell(`git commit -m 'unescape'\\''d (arg)'`).words).toEqual(["git", "commit", "-m", "unescape'd (arg)"])
  })
})

describe("scanShell heredocs", () => {
  const quoted = "git commit -F - <<'MSG'\nfeat(x): body $(literal) `ticks`\nMSG\n"
  test("quoted-delimiter bodies emit no facts and no words", () => {
    const scan = scanShell(quoted)
    expect(scan.dynamic).toEqual([])
    expect(scan.ambiguous).toBe(false)
    expect(scan.words).toEqual(["git", "commit", "-F", "-"])
  })

  test("quoted-delimiter body also works with no trailing newline", () => {
    expect(scanShell(quoted.trimEnd()).ambiguous).toBe(false)
  })

  test("unquoted body parens are text, $() fires", () => {
    expect(scanShell("cat <<EOF\nhello (there) $USER\nEOF\n").dynamic).toEqual([])
    expect(scanShell("cat <<EOF\nsum=$((1+2))\nEOF\n").dynamic).toEqual(["command-substitution"])
  })

  test("unquoted body backticks and <( fire", () => {
    expect(scanShell("cat <<EOF\nticks `date` here\nEOF").dynamic).toEqual(["backticks"])
    expect(scanShell("cat <<EOF\nsee <(ls)\nEOF").dynamic).toEqual(["process-substitution"])
  })

  test("unquoted body \\ escapes the next character", () => {
    expect(scanShell("cat <<EOF\nliteral \\$(no) expansion\nEOF").dynamic).toEqual([])
  })

  test("unterminated body is ambiguous", () => {
    expect(scanShell("cat <<EOF\nunterminated body").ambiguous).toBe(true)
  })

  test("<<< herestring is not a heredoc", () => {
    const scan = scanShell('echo hi <<< "here (string)"')
    expect(scan.ambiguous).toBe(false)
    expect(scan.words).toEqual(["echo", "hi", "<<<", "here (string)"])
  })

  test("<<- matches a tab-indented delimiter", () => {
    const scan = scanShell("cat <<-EOF\n\tbody text\n\tEOF\n")
    expect(scan.ambiguous).toBe(false)
    expect(scan.dynamic).toEqual([])
  })

  test("escaped delimiter quote body", () => {
    expect(scanShell("cat <<\\EOF\nrun $(this) not\nEOF").dynamic).toEqual([])
  })

  test("two heredocs on one line queue in order", () => {
    const scan = scanShell("compare <<A <<B\none\nA\ntwo\nB\n")
    expect(scan.ambiguous).toBe(false)
    expect(scan.words).toEqual(["compare"])
  })

  test("malformed or variable delimiters are ambiguous", () => {
    expect(scanShell("cat <<").ambiguous).toBe(true)
    expect(scanShell("cat << EOF\nx\nEOF\n").ambiguous).toBe(true)
    expect(scanShell("cat <<$D\nx\nEOF\n").ambiguous).toBe(true)
  })
})

describe("scanShell ambiguity (fail-closed)", () => {
  test("unbalanced quotes are ambiguous", () => {
    expect(scanShell('echo "unclosed').ambiguous).toBe(true)
    expect(scanShell("echo 'unclosed").ambiguous).toBe(true)
    expect(scanShell('git commit -m "feat(x): forgot to close').ambiguous).toBe(true)
  })

  test("trailing backslash at end of input is ambiguous", () => {
    expect(scanShell("echo a \\").ambiguous).toBe(true)
    expect(scanShell('echo "a\\').ambiguous).toBe(true)
  })
})
