import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
  type StringStream
} from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { tags } from '@lezer/highlight'

interface LeanStreamState {
  commentDepth: number
  isDocComment: boolean
  inString: boolean
  inGuillemet: boolean
  afterDeclKeyword: boolean
}

const DECL_NAME_INTRODUCERS = new Set([
  'theorem',
  'lemma',
  'def',
  'structure',
  'class',
  'instance',
  'inductive',
  'coinductive',
  'abbrev',
  'opaque',
  'axiom',
  'constant',
  'namespace',
  'section',
  'end'
])

const DECLARATION_KEYWORDS = new Set([
  'theorem',
  'lemma',
  'def',
  'example',
  'noncomputable',
  'private',
  'protected',
  'partial',
  'unsafe',
  'structure',
  'class',
  'instance',
  'inductive',
  'coinductive',
  'abbrev',
  'opaque',
  'axiom',
  'constant',
  'variable',
  'universe',
  'namespace',
  'section',
  'end',
  'open',
  'import',
  'export',
  'where',
  'with',
  'extends',
  'deriving',
  'mutual',
  'attribute',
  'set_option',
  'macro',
  'macro_rules',
  'syntax',
  'declare_syntax_cat',
  'elab',
  'elab_rules',
  'notation',
  'infix',
  'infixl',
  'infixr',
  'prefix',
  'postfix',
  'scoped',
  'local',
  'initialize',
  'builtin_initialize',
  'register_option',
  'unif_hint',
  'gen_injective_theorems',
  'public',
  'module',
  'meta'
])

const CONTROL_PROOF_KEYWORDS = new Set([
  'by',
  'fun',
  'match',
  'if',
  'then',
  'else',
  'let',
  'let_fun',
  'have',
  'suffices',
  'show',
  'from',
  'in',
  'do',
  'return',
  'for',
  'while',
  'unless',
  'try',
  'catch',
  'finally',
  'calc',
  'match_expr',
  'nomatch',
  'funext',
  'repeat',
  'break',
  'continue',
  'mut'
])

const SORRY_KEYWORDS = new Set(['sorry', 'admit'])

const TACTIC_KEYWORDS = new Set([
  'intro',
  'intros',
  'exact',
  'apply',
  'refine',
  'rw',
  'rewrite',
  'simp',
  'simp_all',
  'dsimp',
  'ring',
  'ring_nf',
  'linarith',
  'nlinarith',
  'omega',
  'aesop',
  'cases',
  'rcases',
  'induction',
  'constructor',
  'left',
  'right',
  'exists',
  'use',
  'obtain',
  'ext',
  'congr',
  'rfl',
  'ac_rfl',
  'trivial',
  'contradiction',
  'assumption',
  'clear',
  'rename',
  'specialize',
  'generalize',
  'revert',
  'subst',
  'change',
  'decide',
  'bv_decide',
  'norm_num',
  'norm_cast',
  'exact_mod_cast',
  'push_cast',
  'positivity',
  'field_simp',
  'push_neg',
  'by_contra',
  'by_cases',
  'split',
  'exfalso',
  'grind',
  'tauto',
  'abel',
  'first',
  'all_goals',
  'any_goals',
  'focus',
  'done',
  'skip',
  'symm',
  'trans',
  'injection',
  'unfold',
  'trace',
  'guard_hyp',
  'guard_target'
])

const CORE_TYPES = new Set([
  'Type',
  'Prop',
  'Sort',
  'Nat',
  'Int',
  'Bool',
  'String',
  'Char',
  'List',
  'Array',
  'Option',
  'Unit',
  'Empty',
  'True',
  'False',
  'Float',
  'UInt8',
  'UInt16',
  'UInt32',
  'UInt64',
  'USize',
  'Fin',
  'BitVec',
  'ByteArray',
  'IO',
  'Except',
  'Sum',
  'Prod',
  'Sigma',
  'Subtype',
  'Eq',
  'HEq',
  'Iff',
  'And',
  'Or',
  'Not',
  'Exists',
  'PUnit',
  'PEmpty',
  'ULift',
  'PLift',
  'Decidable'
])

const BOOL_ATOMS = new Set(['true', 'false'])

const UNICODE_OPERATORS = new Set([
  '∀',
  '∃',
  '→',
  '↔',
  'λ',
  '¬',
  '∧',
  '∨',
  '≤',
  '≥',
  '≠',
  '≡',
  '⟨',
  '⟩',
  '∈',
  '∉',
  '⊆',
  '⊂',
  '⊃',
  '⊇',
  '∪',
  '∩',
  '×',
  '∘',
  '⊢',
  '≃',
  '≅',
  '↦',
  '⇒',
  '⇐',
  '⟹',
  '⟸',
  '⟺',
  '∅',
  '∞',
  '∑',
  '∏',
  '∫',
  '∂',
  '∇',
  '±',
  '·',
  '•',
  '⊗',
  '⊕',
  '∣',
  '∤',
  '≈',
  '∼',
  '≪',
  '≫',
  '⊥',
  '⊤',
  '⟦',
  '⟧',
  '⦃',
  '⦄',
  '⌊',
  '⌋',
  '⌈',
  '⌉',
  '‖',
  '▸'
])

const ASCII_OPERATORS_RE = /^(?::=|=>|->|<-|<->|::|<=|>=|!=|==|&&|\|\||<\|>|\|>|<\|[=]?|\+\+|:=|\.\.|\|>|[+\-*/%^=<>!|&~?@]+)/
const NUMBER_RE = /^(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d[\d_]*)?)/
const CHAR_LITERAL_RE = /^'(?:\\(?:[ntr\\'"0]|x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4})|[^'\\])'/
const COMMAND_RE = /^#[A-Za-z_][A-Za-z0-9_']*/
const INTERP_STRING_RE = /^[smf]!"/
const IDENT_START_RE = /[A-Za-z_\p{L}]/u
const IDENT_CONT_RE = /[A-Za-z0-9_'₀₁₂₃₄₅₆₇₈₉ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ\p{L}\p{Mn}]/u

function consumeBlockComment(stream: StringStream, state: LeanStreamState): string {
  const token = state.isDocComment ? 'docComment' : 'comment'
  while (!stream.eol()) {
    if (stream.match('/-')) {
      state.commentDepth++
    } else if (stream.match('-/')) {
      state.commentDepth--
      if (state.commentDepth <= 0) {
        state.commentDepth = 0
        state.isDocComment = false
        return token
      }
    } else {
      stream.next()
    }
  }
  return token
}

function consumeString(stream: StringStream, state: LeanStreamState): string {
  while (!stream.eol()) {
    const ch = stream.next()
    if (ch === '\\') {
      stream.next()
    } else if (ch === '"') {
      state.inString = false
      return 'string'
    }
  }
  return 'string'
}

function consumeGuillemet(stream: StringStream, state: LeanStreamState): string {
  while (!stream.eol()) {
    const ch = stream.next()
    if (ch === '»') {
      state.inGuillemet = false
      return state.afterDeclKeyword ? 'definition' : 'variableName'
    }
  }
  return 'variableName'
}

export const leanStreamLanguage = StreamLanguage.define<LeanStreamState>({
  name: 'lean4',

  startState(): LeanStreamState {
    return {
      commentDepth: 0,
      isDocComment: false,
      inString: false,
      inGuillemet: false,
      afterDeclKeyword: false
    }
  },

  copyState(state: LeanStreamState): LeanStreamState {
    return { ...state }
  },

  token(stream: StringStream, state: LeanStreamState): string | null {
    if (state.commentDepth > 0) {
      return consumeBlockComment(stream, state)
    }
    if (state.inString) {
      return consumeString(stream, state)
    }
    if (state.inGuillemet) {
      return consumeGuillemet(stream, state)
    }

    if (stream.eatSpace()) {
      return null
    }

    // Doc comments (/-- ... -/ and /-! ... -/) and nested block comments (/- ... -/)
    if (stream.match('/--') || stream.match('/-!')) {
      state.commentDepth = 1
      state.isDocComment = true
      return consumeBlockComment(stream, state)
    }
    if (stream.match('/-')) {
      state.commentDepth = 1
      state.isDocComment = false
      return consumeBlockComment(stream, state)
    }

    // Line comment (-- ...)
    if (stream.match('--')) {
      stream.skipToEnd()
      return 'comment'
    }

    // Attributes @[...]
    if (stream.match('@[')) {
      state.afterDeclKeyword = false
      return 'meta'
    }

    // Hash commands (#check, #eval, #print, #guard_msgs, ...)
    if (stream.match(COMMAND_RE)) {
      state.afterDeclKeyword = false
      return 'meta'
    }

    // Interpolated or standard strings
    if (stream.match(INTERP_STRING_RE)) {
      state.afterDeclKeyword = false
      state.inString = true
      return consumeString(stream, state)
    }
    if (stream.peek() === '"') {
      stream.next()
      state.afterDeclKeyword = false
      state.inString = true
      return consumeString(stream, state)
    }

    // Character literal
    if (stream.match(CHAR_LITERAL_RE)) {
      state.afterDeclKeyword = false
      return 'string'
    }

    // Escaped identifier «...»
    if (stream.peek() === '«') {
      stream.next()
      state.inGuillemet = true
      const tok = consumeGuillemet(stream, state)
      state.afterDeclKeyword = false
      return tok
    }

    // Numbers
    if (stream.match(NUMBER_RE)) {
      state.afterDeclKeyword = false
      return 'number'
    }

    // Multi-character Unicode inverse operator ⁻¹
    if (stream.match('⁻¹')) {
      state.afterDeclKeyword = false
      return 'unicodeOp'
    }

    // Single-character Unicode math operators & delimiters
    const peek = stream.peek()
    if (peek && UNICODE_OPERATORS.has(peek)) {
      stream.next()
      state.afterDeclKeyword = false
      return 'unicodeOp'
    }

    // Brackets & punctuation
    if (peek === '(' || peek === ')' || peek === '[' || peek === ']' || peek === '{' || peek === '}') {
      stream.next()
      if (peek === '(' || peek === '{' || peek === '[') {
        state.afterDeclKeyword = false
      }
      return 'bracket'
    }
    if (peek === ',' || peek === ';') {
      stream.next()
      state.afterDeclKeyword = false
      return 'punctuation'
    }

    // Identifiers and keywords
    if (peek && IDENT_START_RE.test(peek)) {
      stream.next()
      while (!stream.eol()) {
        const ch = stream.peek()
        if (!ch || UNICODE_OPERATORS.has(ch) || !IDENT_CONT_RE.test(ch)) {
          break
        }
        stream.next()
      }
      const word = stream.current()

      if (SORRY_KEYWORDS.has(word)) {
        state.afterDeclKeyword = false
        return 'sorry'
      }
      if (DECLARATION_KEYWORDS.has(word)) {
        state.afterDeclKeyword = DECL_NAME_INTRODUCERS.has(word)
        return 'declKeyword'
      }
      if (CONTROL_PROOF_KEYWORDS.has(word)) {
        state.afterDeclKeyword = false
        return 'proofKeyword'
      }
      if (TACTIC_KEYWORDS.has(word)) {
        state.afterDeclKeyword = false
        return 'tactic'
      }
      if (CORE_TYPES.has(word)) {
        state.afterDeclKeyword = false
        return 'typeName'
      }
      if (BOOL_ATOMS.has(word)) {
        state.afterDeclKeyword = false
        return 'atom'
      }

      if (state.afterDeclKeyword) {
        // Consume dotted declaration name (e.g. `Pair.swap`) as one definition token
        while (stream.peek() === '.') {
          stream.next()
          while (!stream.eol()) {
            const ch = stream.peek()
            if (!ch || UNICODE_OPERATORS.has(ch) || !IDENT_CONT_RE.test(ch)) {
              break
            }
            stream.next()
          }
        }
        state.afterDeclKeyword = false
        return 'definition'
      }

      return 'variableName'
    }

    // ASCII operators
    if (stream.match(ASCII_OPERATORS_RE)) {
      state.afterDeclKeyword = false
      return 'operator'
    }

    // Colon or dot
    if (peek === ':' || peek === '.') {
      stream.next()
      if (peek === ':') {
        state.afterDeclKeyword = false
      }
      return 'punctuation'
    }

    stream.next()
    state.afterDeclKeyword = false
    return null
  },

  blankLine(state: LeanStreamState): void {
    state.afterDeclKeyword = false
  },

  tokenTable: {
    comment: tags.comment,
    docComment: tags.docComment,
    string: tags.string,
    number: tags.number,
    declKeyword: tags.definitionKeyword,
    proofKeyword: tags.controlKeyword,
    tactic: tags.keyword,
    sorry: tags.invalid,
    typeName: tags.typeName,
    atom: tags.bool,
    definition: tags.definition(tags.variableName),
    variableName: tags.variableName,
    operator: tags.operator,
    unicodeOp: tags.special(tags.operator),
    meta: tags.meta,
    bracket: tags.bracket,
    punctuation: tags.punctuation
  },

  languageData: {
    commentTokens: {
      line: '--',
      block: { open: '/-', close: '-/' }
    },
    closeBrackets: {
      brackets: ['(', '[', '{', '"', '⟨', '⦃', '«']
    }
  }
})

/**
 * Theme-adaptive Lean 4 highlight style backed by CSS variables defined for both
 * `html.dark` and `html.light` (derived from Orca's `--orca-*` palette).
 */
export const leanHighlightStyle = HighlightStyle.define([
  { tag: tags.comment, color: 'var(--lean-tok-comment)', fontStyle: 'italic' },
  { tag: tags.docComment, color: 'var(--lean-tok-doc)', fontStyle: 'italic' },
  { tag: tags.string, color: 'var(--lean-tok-string)' },
  { tag: tags.number, color: 'var(--lean-tok-number)' },
  { tag: tags.bool, color: 'var(--lean-tok-number)' },
  { tag: tags.definitionKeyword, color: 'var(--lean-tok-decl)', fontWeight: '600' },
  { tag: tags.controlKeyword, color: 'var(--lean-tok-control)', fontWeight: '600' },
  { tag: tags.keyword, color: 'var(--lean-tok-tactic)' },
  {
    tag: tags.invalid,
    color: 'var(--lean-tok-sorry)',
    fontWeight: '700',
    textDecoration: 'underline wavy'
  },
  { tag: tags.typeName, color: 'var(--lean-tok-type)' },
  { tag: tags.definition(tags.variableName), color: 'var(--lean-tok-defname)', fontWeight: '600' },
  { tag: tags.variableName, color: 'var(--orca-foreground, inherit)' },
  { tag: tags.operator, color: 'var(--lean-tok-operator)' },
  { tag: tags.special(tags.operator), color: 'var(--lean-tok-unicode)', fontWeight: '500' },
  { tag: tags.meta, color: 'var(--lean-tok-meta)' },
  { tag: tags.bracket, color: 'var(--lean-tok-punctuation)' },
  { tag: tags.punctuation, color: 'var(--lean-tok-punctuation)' }
])

export function leanLanguage(): Extension {
  return [
    leanStreamLanguage,
    syntaxHighlighting(leanHighlightStyle),
    bracketMatching(),
    indentOnInput()
  ]
}
