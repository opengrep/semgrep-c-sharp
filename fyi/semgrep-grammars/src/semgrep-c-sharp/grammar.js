/*
 * semgrep-csharp
 *
 * Extend the original tree-sitter C# grammar with semgrep-specific constructs
 * used to represent semgrep patterns.
 *
 * The language is renamed from c-sharp to csharp to match language name
 * conventions in ocaml-tree-sitter and semgrep.
 */

// The base grammar is an ES module: require returns its namespace object.
const standard_grammar = require('tree-sitter-c-sharp/grammar').default;

// The precedences of the base grammar that the rules below use.
const PREC = {
  DOT: 18,
  CAST: 17,
};

module.exports = grammar(standard_grammar, {
  /*
    We can't rename the grammar to 'csharp' because it relies on a custom
    lexer ('scanner.c') which comes with the inherited grammar and provides
    a function 'tree_sitter_c_sharp_external_scanner_create'.
    The code generator ('tree-sitter generate') however expects this function
    name to match the grammar name, so if we rename it here to 'csharp',
    it will generate glue code that calls
    'tree_sitter_csharp_external_scanner_create'
    while only 'tree_sitter_c_sharp_external_scanner_create' is available.
  */
  name: 'c_sharp',

  conflicts: ($, previous) => [
    // A conditional access is no longer a non-lvalue expression, see
    // non_lvalue_expression below.
    ...previous.filter(rules => !(
      rules.some(rule => rule.name === 'lvalue_expression') &&
      rules.some(rule => rule.name === 'non_lvalue_expression')
    )),
    [$.expression, $.parameter],
    [$.expression, $.pattern],
    [$.expression, $.parameter, $.pattern],
    [$.parameter, $.pattern],
    // A primary expression before `?` is a receiver, or the condition of a
    // conditional expression.
    [$.lvalue_expression, $._conditional_access_receiver],
    [$.non_lvalue_expression, $._conditional_access_receiver],
    [$._name, $.lvalue_expression, $._conditional_access_receiver],
    [$._name, $.constant_pattern, $.lvalue_expression, $._conditional_access_receiver],
    [$.constant_pattern, $.non_lvalue_expression, $._conditional_access_receiver],
    [$.constant_pattern, $.lvalue_expression, $._conditional_access_receiver],
    [$.non_lvalue_expression, $._pointer_cast_postfix_operand, $._conditional_access_receiver],
  ],

  // Every pre-processing directive is an extra, like a comment, that ends at
  // the end of its line or of the file. Conditional-compilation directives are
  // extras too, so the code of every branch is parsed.
  extras: ($, previous) => [
    ...previous.filter(rule => !(rule.type === 'SYMBOL' && rule.name.match(/^_?preproc_/))),
    $.pp_directive,
  ],

  rules: {

    // A directive line, including the #: lines of file-based programs. The #!
    // line is the base grammar's shebang_directive.
    pp_directive: _ => token(seq(/#[ \t]*[a-z:]/, /[^\r\n]*/)),

    // Entry point
    compilation_unit: ($, previous) => {
      return choice(
        previous,
        $.semgrep_expression
      );
    },

    // The identifier characters of the C# specification: unlike XID_Continue,
    // an identifier part includes every formatting character (Cf).
    _identifier_token: _ => token(seq(
      optional('@'),
      /([\p{L}\p{Nl}_]|\\u[0-9A-Fa-f]{4}|\\U[0-9A-Fa-f]{8})([\p{L}\p{Nl}\p{Nd}\p{Pc}\p{Mn}\p{Mc}\p{Cf}]|\\u[0-9A-Fa-f]{4}|\\U[0-9A-Fa-f]{8})*/,
    )),

    // A backslash followed by any character, as the compiler reports an
    // invalid escape sequence and reads the rest of the literal.
    escape_sequence: _ => token(choice(
      /\\x[0-9a-fA-F]{1,4}/,
      /\\u[0-9a-fA-F]{4}/,
      /\\U[0-9a-fA-F]{8}/,
      /\\(.|\n)/,
    )),

    // The receiver of `?[` is a primary expression, as in the C#
    // specification: `a + x?[k]` is `a + (x?[k])`. The scanner returns its
    // token for `?` only before `.`, so the plain `?` of `?[` would otherwise
    // have the precedence of the conditional operator.
    conditional_access_expression: ($, previous) => choice(
      previous.members[0],
      seq(
        field('condition', $._conditional_access_receiver),
        '?',
        prec(PREC.DOT, $._conditional_binding),
      ),
    ),

    // A conditional access is an lvalue only, so that it is not read both as an
    // lvalue and as a non-lvalue: the parser would keep too many versions for
    // `a ? [b?[x]] : [c]` and drop the one with collection expressions.
    non_lvalue_expression: ($, previous) => choice(
      ...previous.members.filter(rule =>
        !(rule.type === 'SYMBOL' && rule.name === 'conditional_access_expression')),
    ),

    _conditional_access_receiver: $ => choice(
      'this',
      'base',
      $.literal,
      $.interpolated_string_expression,
      $._simple_name,
      $.member_access_expression,
      $.conditional_access_expression,
      $.invocation_expression,
      $.element_access_expression,
      $.tuple_expression,
      $.parenthesized_expression,
      alias($._parenthesized_lvalue_expression, $.parenthesized_expression),
      $.postfix_unary_expression,
      $.object_creation_expression,
      $.implicit_object_creation_expression,
      $.anonymous_object_creation_expression,
      $.array_creation_expression,
      $.implicit_array_creation_expression,
      $.typeof_expression,
      $.sizeof_expression,
      $.checked_expression,
      $.unsafe_expression,
      $.default_expression,
    ),

    // Alternate "entry point". Allows parsing a standalone expression.
    semgrep_expression: $ => seq('__SEMGREP_EXPRESSION', $.expression),

    // Metavariables
    identifier: ($, previous) => {
      return choice(
        previous,
        $._semgrep_metavariable
      );
    },

    _semgrep_metavariable: $ => token(/\$[A-Z_][A-Z_0-9]*/),
    semgrep_variadic_metavariable: ($) => /\$\.\.\.[A-Z_][A-Z_0-9]*/,

    parameter: ($, previous) => {
      return choice(
        previous,
        $.ellipsis
      );
    },

    // alt: we could also extend 'identifier' above and allow 'semgrep_variadic_metavariable'
    // there to be more general
    argument: ($, previous) => {
      return choice(
        previous,
        $.semgrep_variadic_metavariable
      );
    },

    declaration: ($, previous) => {
      return choice(
        ...previous.members,
        $.ellipsis
      );
    },

    // We want ellipses to be interchangeable with namespace member declarations, so
    // we need to add them in to `type_declaration` here.
    type_declaration: ($, previous) => {
      return choice(
        ...previous.members,
        $.ellipsis
      )
    },

    // Ellipses among the members of an extension block.
    _extension_member_declaration: ($, previous) => choice(
      ...previous.members,
      $.ellipsis
    ),

    enum_member_declaration: ($, previous) => choice(
      previous,
      $.ellipsis,
    ),

    // Statement ellipsis: '...' not followed by ';'
    expression_statement: ($, previous) => {
      return choice(
        previous,
        prec.right(100, seq($.ellipsis, ';')),  // expression ellipsis
        prec.right(100, $.ellipsis),  // statement ellipsis
        seq($.deep_ellipsis, ';'),
        seq($.member_access_ellipsis_expression, ';'),
        seq($._semgrep_metavariable, ';'),
        seq($.typed_metavariable, ';')
      );
    },

    // Expression ellipsis
    expression: ($, previous) => {
      return choice(
        ...previous.members,
        $.ellipsis,
        $.deep_ellipsis,
        $.member_access_ellipsis_expression,
        $.typed_metavariable
      );
    },

    // Pattern ellipsis: `x is (A, ...)`, `x is [1, ...]`, `case ...:`.
    pattern: ($, previous) => choice(
      ...previous.members,
      prec.dynamic(1, $.ellipsis),
    ),

    // The operands of the base grammar's member_access_expression, where an
    // lvalue operand continues the access without becoming an expression.
    member_access_ellipsis_expression : $ => prec(PREC.DOT, seq(
      field('expression', choice($.expression, $.lvalue_expression, $.predefined_type, $._name)),
      choice('.', '->'),
      $.ellipsis
     )),

    // use syntax similar to a cast_expression, but with metavar
    typed_metavariable: $ => prec.right(PREC.CAST, prec.dynamic(1, seq(
      '(',
      field('type', $.type),
      field('metavar', $._semgrep_metavariable),
      ')',
    ))),

    deep_ellipsis: $ => seq(
      '<...', $.expression, '...>'
    ),

    ellipsis: $ => '...',
  }
});
