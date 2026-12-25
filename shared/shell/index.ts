/**
 * AIDA Shell — public surface.
 *
 * See SHELL_DESIGN.md for the full architecture. Currently implemented:
 * lexer (quoting/escaping), parser (grammar → AST), argv parsing, cursor
 * context and completion. The pipeline executor is server-only
 * (server/src/services/shell/pipeline.ts); expansion is a later rollout step.
 */

export {
  tokenize,
  wordText,
  wordIsQuoted,
  ShellParseError,
  type Token,
  type TokenType,
  type Word,
  type Segment,
} from "./lexer";

export {
  parse,
  isSimpleCommand,
  MAX_PIPELINE_STAGES,
  MAX_AST_DEPTH,
  type Node,
  type CommandNode,
  type PipelineNode,
  type AndOrNode,
  type ListNode,
  type RedirectNode,
} from "./parser";

export { parseArgs, hasFlag, type ParsedArgs, type ArgSpec } from "./args";

export { cursorContext, quoteWord, type CursorContext, type CursorWord, type OpenQuote } from "./cursor";

export {
  tabTarget,
  applyCompletion,
  commonPrefix,
  commandWordSpan,
  fillCommandWord,
  type AppliedCompletion,
  type CommandWordSpan,
} from "./complete";

export { globMatch, type GlobOptions } from "./glob";
