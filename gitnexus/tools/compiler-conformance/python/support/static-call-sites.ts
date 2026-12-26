/** Graph identities retained at expression sites whose driver cannot reach them.
 * The premise for each exception is recorded at its source range in fixtures.json. */
export const staticCallSites: Record<string, Record<string, readonly (readonly string[])[]>> = {
  'inline/callable-arguments': {
    'File:depends.py': [
      ['10:15..10:30'],
      ['13:29..13:44'],
      ['16:42..16:67'],
      ['19:23..19:49'],
      ['22:28..22:71'],
      ['25:29..25:54'],
      ['28:21..28:38'],
      ['28:46..28:64'],
    ],
  },
  'inline/implicit-self-return': {
    'Function:app.py:extra_argument': [['47:11..47:33']],
    'Function:app.py:missing_argument': [['50:11..50:35']],
    'Function:app.py:wrong_keyword': [['53:11..53:42']],
    'Function:app.py:assigned_extra_argument': [['57:11..57:23']],
    'Function:app.py:use_negatives': [
      ['76:4..76:25'],
      ['76:4..76:16', 'Method:negatives.py:Klass.step#0'],
      ['77:4..77:37'],
      ['77:4..77:28', 'Method:negatives.py:Rebound.alias#1'],
      ['77:4..77:13', 'Class:negatives.py:Rebound'],
      ['77:20..77:27', 'Class:negatives.py:Maybe'],
      ['78:4..78:29'],
      ['78:4..78:20', 'Method:negatives.py:Rebound.gone#0'],
      ['78:4..78:13', 'Class:negatives.py:Rebound'],
    ],
  },
  'inline/known-decorators': {
    'Method:case.py:WrappedGetter.field#1': [['49:8..49:30']],
    'Class:case.py:WrappedGetter': [['42:4..42:11'], ['43:4..43:13'], ['47:4..47:17']],
  },
  'inline/module-accessors': {
    'Function:pkg/conditional.py:suppressed_assignment': [
      ['24:12..24:20', 'Function:pkg/conditional.py:second'],
    ],
    'Function:pkg/rejected.py:rejected_callers': [
      ['18:4..18:30'],
      ['18:4..18:21', 'Function:pkg/rejected.py:ordinary_export'],
      ['19:4..19:28'],
      ['19:4..19:19'],
      ['20:8..20:17', 'Function:pkg/rejected.py:rebound'],
      ['21:4..21:14'],
    ],
    'Function:pkg/shadows.py:before_assignment': [['6:8..6:13', 'Function:pkg/user.py:_pc']],
    'Function:pkg/shadows.py:later_local': [['23:4..23:18'], ['24:10..24:18']],
    'Function:pkg/shadows.py:only_sibling_accessor': [['35:4..35:22']],
  },
  'inline/namespace-semantics': {
    'Function:app.py:unresolved_shadow': [['47:11..47:22']],
  },
  'inline/reexport-visibility': {
    'Function:consumer.py:not_exported_class': [['28:11..28:35']],
  },
  'inline/self-provenance': {
    'Function:nested.py:rebinds.use_nested_rebound@20:4': [
      ['22:8..22:32'],
      ['22:8..22:23', 'Method:nested.py:RBase.copy#0'],
      ['22:8..22:16', 'Class:nested.py:RChild'],
    ],
  },
  'inline/union-rebound': {
    'Function:before_1.py:probe': [['11:34..11:40']],
    'Function:before_2.py:probe': [['11:34..11:40']],
    'Function:before_4.py:probe': [['11:34..11:40']],
    'Function:before_5.py:probe': [['11:34..11:40']],
    'Function:before_9.py:probe': [['14:34..14:40']],
    'Function:nested_1.py:outer.probe@9:4': [['10:38..10:44']],
    'Function:nested_2.py:outer.probe@9:4': [['10:38..10:44']],
    'Function:nested_4.py:outer.probe@9:4': [['10:38..10:44']],
    'Function:nested_5.py:outer.probe@9:4': [['10:38..10:44']],
    'Function:nested_9.py:outer.probe@9:4': [['10:38..10:44']],
    'Function:quoted_5.py:probe': [['9:36..9:42']],
  },
  'inline/vendored-django': {
    'Function:app/main.py:boot': [['4:4..4:13']],
  },
  'lang-resolution/python-conditional-return-type': {
    'Function:app.py:or_other': [['50:26..50:38', 'Function:models.py:make_other']],
    'Function:app.py:none_and': [['55:20..55:31', 'Function:models.py:make_user']],
  },
  'lang-resolution/python-enumerate-loop': {
    'Function:app.py:process_users': [['8:8..8:16']],
  },
  'lang-resolution/python-method-chain-binding': {
    'Function:app.py:process_chain': [['9:4..9:15']],
  },
  'lang-resolution/python-module-factory-return': {
    'Function:callers.py:shadowed_namespace': [['28:11..28:16']],
  },
  'lang-resolution/python-parameter-flow': {
    'Function:app.py:skipped_and': [['10:20..10:23', 'Class:app.py:B']],
    'Function:app.py:skipped_or': [['20:18..20:21', 'Class:app.py:B']],
    'Function:app.py:zero_imaginary': [['30:17..30:20', 'Class:app.py:B']],
    'Function:app.py:empty_string': [['35:17..35:20', 'Class:app.py:B']],
    'Function:app.py:skipped_ternary': [['54:10..54:13', 'Class:app.py:B']],
  },
  'lang-resolution/python-parameter-shadowing': {
    'Function:app.py:except_group_middle_of_three': [
      ['238:8..238:18', 'Method:app.py:Address.before#0'],
      ['240:12..240:19', 'Class:app.py:PUser'],
      ['242:8..242:16'],
    ],
    'Function:app.py:try_finally_returns_in_suppress': [['669:4..669:12']],
    'Function:app.py:suppress_body_returns': [['677:4..677:12']],
  },
  'lang-resolution/python-union-receiver': {
    'Method:guards.py:Decorated.run#0': [['68:25..68:51']],
    'Function:keywords.py:refused_chain': [['92:46..92:70']],
  },
};
