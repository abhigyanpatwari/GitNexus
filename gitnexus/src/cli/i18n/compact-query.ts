export const compactQueryEn = {
  'tool.query.empty': 'No file pointers found.',
  'tool.query.partial': 'Partial results',
  'tool.query.indexedBranch': 'Indexed branch: {{branch}}',
  'tool.query.contentConflict': 'Use --compact or --content separately.',
  'tool.query.limit': 'With --compact, --limit must be an integer from 1 to 20.',
  'help.option.query.compact':
    'Show one pointer per file (default 5, --limit 1–20). Omit for full JSON. Groups keep full JSON. Incompatible with --content.',
} as const;

export const compactQueryZhCN = {
  'tool.query.empty': '未找到文件位置。',
  'tool.query.partial': '结果不完整',
  'tool.query.indexedBranch': '索引分支：{{branch}}',
  'tool.query.contentConflict': '--compact 和 --content 不能同时使用。',
  'tool.query.limit': '使用 --compact 时，--limit 必须是 1 到 20 之间的整数。',
  'help.option.query.compact':
    '每个文件显示一个位置（默认 5 个文件，--limit 范围为 1–20）。省略此选项可查看完整 JSON。仓库组保留完整 JSON。不能与 --content 同时使用。',
} satisfies Record<keyof typeof compactQueryEn, string>;
