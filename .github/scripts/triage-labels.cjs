// Only these names can be created, applied or removed. Keep release labels,
// severity, workflow triggers and other maintainer decisions out of this list.
const colors = { area: '1d76db', layer: '5319e7', topic: '006b75', lang: 'c2e0c6' };
const triageRules = {
  'area:gitnexus': {
    description: 'GitNexus CLI, engine and servers',
    file: /^gitnexus\//,
  },
  'area:web': {
    description: 'GitNexus web application',
    file: /^gitnexus-web\//,
    text: /\b(?:gitnexus-web|web (?:app|ui)|browser ui)\b/i,
  },
  'area:shared': {
    description: 'Shared types and logic for the CLI and web app',
    file: /^gitnexus-shared\//,
    text: /\bgitnexus-shared\b/i,
  },
  'area:ci': {
    description: 'GitHub Actions and repository automation',
    file: /^\.github\//,
    scopes: ['actions', 'publish', 'release', 'sonar'],
    text: /(?:^|\s|\()ci\b|\b(?:github actions|(?:issue|bug report|pull request) templates?|release (?:strategy|process))\b/i,
  },
  'area:docs': {
    description: 'Documentation and contributor guides',
    file: /^(?:docs\/|Documentation\/|[^/]+\.md$)|\/README\.md$/,
    text: /\b(?:docs|documentation|readme)\b/i,
  },
  'area:integrations': {
    description: 'Editor integrations, agent plugins, hooks and skills',
    file: /^(?:gitnexus-[^/]+-(?:plugin|integration)|gitnexus\/(?:hooks|skills)|\.(?:claude|agents|cursor))\//,
    scopes: ['skills', 'hooks'],
    text: /\b(?:plugins?|agent skills?|editor integrations?)\b/i,
  },
  'area:eval': {
    description: 'Evaluation harnesses and benchmarks',
    file: /^(?:eval|gitnexus\/bench)\//,
    scopes: ['bench'],
    text: /\b(?:eval|benchmarks?)\b/i,
  },
  'area:tooling': {
    description: 'Developer tooling, lint rules and local builds',
    file: /^(?:eslint[.-]|gitnexus\/tools\/|\.devcontainer\/|Dockerfile\.|docker-compose\.)/,
    scopes: ['lint'],
    text: /\b(?:eslint|devcontainer)\b/i,
  },
  'layer:cli': {
    description: 'Command-line interface',
    file: /^gitnexus\/src\/cli\//,
    scopes: ['analyze', 'setup'],
    text: /\b(?:cli|command[- ]line|doctor|gitnexus (?:analyze|setup|query|status|impact|detect-changes))\b/i,
  },
  'layer:core': {
    description: 'Core analysis engine',
    file: /^gitnexus\/src\/core\//,
    text: /\b(?:core engine|ingestion|scope[- ]resolution)\b/i,
  },
  'layer:mcp': {
    description: 'Model Context Protocol tools and resources',
    file: /^gitnexus\/src\/mcp\//,
    text: /\b(?:mcp|model context protocol|detect_changes)\b/i,
  },
  'layer:server': {
    description: 'HTTP server and API',
    file: /^gitnexus\/src\/server\//,
    scopes: ['serve', 'api'],
    text: /\b(?:http (?:api|server)|gitnexus serve)\b/i,
  },
  'layer:storage': {
    description: 'Index storage, shared stores and LadybugDB',
    file: /^(?:gitnexus\/src\/(?:storage|core\/lbug)|gitnexus-shared\/src\/lbug)\//,
    text: /\b(?:ladybugdb|lbug|shared[- ]stores?|index storage|gitnexus\.json)\b/i,
  },
  'layer:ui': {
    description: 'Browser interface and visualization',
    file: /^gitnexus-web\/src\//,
    scopes: ['web'],
    text: /\b(?:ui|graph explorer)\b/i,
  },
  'topic:indexing': {
    description: 'Ingestion pipeline, index builds and incremental updates',
    file: /^gitnexus\/src\/(?:core\/(?:run-analyze|analysis-|incremental\/|ingestion\/(?:pipeline|workers))|cli\/analyze)/,
    scopes: ['analyze', 'incremental'],
    text: /\b(?:indexing|reindex|ingestion|(?:gitnexus|incremental) analyze)\b/i,
  },
  'topic:languages': {
    description: 'Language support, parsers and grammars',
    file: /^(?:gitnexus\/(?:src\/core\/(?:ingestion\/languages|tree-sitter)|vendor\/tree-sitter-|tools\/compiler-conformance)|docs\/languages\/)/,
    text: /\b(?:tree[- ]sitter|grammars?|language (?:support|provider))\b/i,
  },
  'topic:scope-resolution': {
    description: 'Scope, name and call resolution',
    file: /\/(?:scope-resolution\/|scope-resolver\.ts$)/,
    scopes: ['resolution', 'scope'],
    text: /\b(?:(?:scope|name|call|symbol)[- ]resolution|(?:member|chained) calls?|overload[- ]ambigu(?:ity|ous))\b/i,
  },
  'topic:routes': {
    description: 'HTTP route extraction and request matching',
    file: /^gitnexus\/src\/core\/(?:ingestion\/route-|group\/extractors\/http-route-)/,
    scopes: ['route'],
    text: /\b(?:routes|route (?:paths?|handlers?|extraction)|http (?:route|paths?))\b/i,
  },
  'topic:impact': {
    description: 'Change detection and impact analysis',
    file: /\/(?:cross-impact|impact-(?:agent-output|risk)|detect-changes-(?:format|scope))\.ts$/,
    text: /\b(?:detect[-_]changes|gitnexus impact|impact analysis|blast radius)\b/i,
  },
  'topic:search': {
    description: 'Full-text, vector and hybrid search',
    file: /^gitnexus\/src\/core\/search\//,
    text: /\b(?:search|bm25|fts)\b/i,
  },
  'topic:embeddings': {
    description: 'Embedding models, generation and indexing',
    file: /^gitnexus\/src\/(?:cli|core)\/(?:analysis-)?embeddings?\b/,
    text: /\bembeddings?\b/i,
  },
  'topic:graph': {
    description: 'Knowledge graph and Cypher queries',
    file: /^(?:gitnexus\/src\/core|gitnexus-shared\/src)\/graph\//,
    text: /\b(?:knowledge graph|cypher|graph explorer)\b/i,
  },
  'topic:pdg': {
    description: 'Program dependence and taint analysis',
    file: /^gitnexus\/src\/core\/ingestion\/(?:cfg|taint)\//,
    text: /\b(?:pdg|taint|program dependence)\b/i,
  },
  'topic:groups': {
    description: 'Repository groups and cross-repository analysis',
    file: /^gitnexus\/src\/(?:core\/group\/|cli\/group\b)/,
    scopes: ['group'],
    text: /\b(?:gitnexus group|cross[- ]repo|repo groups?)\b/i,
  },
  'topic:wiki': {
    description: 'Wiki generation',
    file: /^gitnexus\/src\/(?:core\/wiki\/|cli\/wiki\.ts$)/,
    text: /\bwiki\b/i,
  },
};

// Match provider directories and explicit scopes, never arbitrary file extensions.
// Short names like "go" and "r" need a language-specific word in prose.
const languages = {
  c: 'C',
  cobol: 'COBOL',
  cpp: 'C++',
  csharp: 'C#',
  dart: 'Dart',
  go: 'Go',
  java: 'Java',
  javascript: 'JavaScript',
  kotlin: 'Kotlin',
  lua: 'Lua',
  'objective-c': 'Objective-C',
  php: 'PHP',
  python: 'Python',
  r: 'R',
  ruby: 'Ruby',
  rust: 'Rust',
  swift: 'Swift',
  typescript: 'TypeScript',
  vue: 'Vue',
  zig: 'Zig',
};
const languageScopes = { cpp: ['c++'], csharp: ['c#'], javascript: ['js'], typescript: ['ts'] };

function issueLanguagePattern(id) {
  if (id === 'cpp') return /\b(?:cpp\b|c\+\+)/i;
  if (id === 'csharp') return /\b(?:csharp\b|c#)/i;
  return id.length > 2
    ? new RegExp(String.raw`\b${id}\b`, 'i')
    : new RegExp(String.raw`(?:^|\s)${id} (?:grammar|language|parser|provider|support)\b`, 'i');
}

for (const [id, name] of Object.entries(languages)) {
  // The Objective-C provider vendors its grammar as tree-sitter-objc.
  const pathName = id === 'objective-c' ? '(?:objective-c|objc)' : id;
  triageRules['lang:' + id] = {
    description: 'Language support for ' + name,
    file: new RegExp(
      '^(?:gitnexus/(?:src/core/ingestion/languages/|test/unit/scope-resolution/|' +
        'tools/compiler-conformance/|vendor/tree-sitter-)|docs/languages/)' +
        String.raw`${pathName}(?:/|\.ts$|-(?:provider|ingestion-gaps)\.md$)`,
    ),
    scopes: languageScopes[id],
    issueText: issueLanguagePattern(id),
  };
}

// The parenthetical text in the Area dropdown describes alternatives. It
// isn't evidence that a report involves every layer in the package.
const issueAreas = [
  ['gitnexus (CLI / core / indexing / MCP server)', 'area:gitnexus'],
  ['gitnexus-web (browser UI / WASM / workers)', 'area:web'],
  ['CI / GitHub Actions', 'area:ci'],
  ['CI / release / packaging', 'area:ci'],
  ['Documentation / developer experience', 'area:docs'],
];

function readIssueFields(body) {
  const [intro, ...sections] = (body ?? '').replaceAll('\r', '').split(/^#{2,3}[ \t]+/m);
  const text = [intro.trim().split(/\n\n/)[0]];
  const areas = [];
  for (const section of sections) {
    const [heading, ...lines] = section.split('\n');
    const answer = lines.join('\n').trim();
    if (heading.trim() === 'Area') {
      // Reporters can edit the answer to annotate or combine options.
      for (const [option, label] of issueAreas) {
        if (answer.includes(option)) areas.push(label);
      }
    }
    if (/^(summary|description|problem or opportunity|proposed solution)$/i.test(heading.trim())) {
      text.push(answer);
    }
  }
  return { areas, text: text.join('\n') };
}

function titleScopes(title) {
  const scope = title.match(/^(?:\w+\(([^)]+)\)!?:|\[([^\]]+)\]|([\w+#/-]+):\s)/);
  const value = scope?.[1] ?? scope?.[2] ?? scope?.[3] ?? '';
  return new Set(
    value
      .toLowerCase()
      .split(/[,/]/)
      .map((id) => id.trim()),
  );
}

// Every label accepts its own suffix as a scope, plus any configured aliases.
function matchesScope(name, scopes) {
  return scopes.has(name.split(':')[1]) || triageRules[name].scopes?.some((id) => scopes.has(id));
}

function collectTriageLabels({ title, body, files }, scopes) {
  // PRs have file evidence. Their template lists every package, including
  // unchecked options and example commands, so never scan the entire PR body.
  const issue = files ? undefined : readIssueFields(body);
  const text = issue ? title + '\n' + issue.text : title;
  const labels = new Set(issue?.areas);
  for (const [name, rule] of Object.entries(triageRules)) {
    if (issue?.areas.length && name.startsWith('area:')) continue;
    if (
      rule.text?.test(text) ||
      matchesScope(name, scopes) ||
      (issue && rule.issueText?.test(text)) ||
      files?.some((file) => rule.file.test(file))
    ) {
      labels.add(name);
    }
  }
  return labels;
}

function classifyTriageLabels(input) {
  const scopes = titleScopes(input.title);
  const labels = collectTriageLabels(input, scopes);
  const hasFamily = (prefix) => [...labels].some((name) => name.startsWith(prefix));
  const providers = [...labels].filter((name) => name.startsWith('lang:'));
  if (providers.length) labels.add('topic:languages');
  // Broad migrations can touch every provider. Keep only explicitly scoped
  // languages in that case so a search for one language stays useful.
  if (providers.length > 4) {
    for (const name of providers) {
      if (!matchesScope(name, scopes)) labels.delete(name);
    }
  }

  if (labels.size && !hasFamily('area:')) {
    labels.add(labels.has('layer:ui') ? 'area:web' : 'area:gitnexus');
  }
  if (!input.files && labels.has('area:gitnexus') && hasFamily('topic:') && !hasFamily('layer:')) {
    labels.add('layer:core');
  }
  return [...labels];
}

async function ensureTriageLabels(github, repo, names) {
  const { issues } = github.rest;
  const labels = await github.paginate(issues.listLabelsForRepo, { ...repo, per_page: 100 });
  const existing = new Set(labels.map(({ name }) => name.toLowerCase()));
  for (const name of names) {
    if (existing.has(name)) continue;
    try {
      await issues.createLabel({
        ...repo,
        name,
        color: colors[name.split(':')[0]],
        description: triageRules[name].description,
      });
    } catch (error) {
      // Two unrelated items can be the first to use a label at the same time.
      const duplicate = error.response?.data?.errors?.some((e) => e.code === 'already_exists');
      if (error.status !== 422 || !duplicate) throw error;
    }
  }
}

async function syncTriageLabels({ github, context, core }) {
  const { issues, pulls } = github.rest;
  const target = { ...context.repo, issue_number: context.issue.number };
  const pr = { ...context.repo, pull_number: context.issue.number };
  const isPR = context.eventName === 'pull_request_target';
  // Read the live item so reruns and queued events use current labels and text.
  const { data: item } = isPR ? await pulls.get(pr) : await issues.get(target);
  const files = isPR
    ? await github.paginate(pulls.listFiles, { ...pr, per_page: 100 }, ({ data }) =>
        data.map(({ filename }) => filename),
      )
    : undefined;
  const wanted = new Set(classifyTriageLabels({ title: item.title, body: item.body, files }));
  const current = new Set(item.labels.map(({ name }) => name.toLowerCase()));
  const missing = [...wanted].filter((name) => !current.has(name));
  const stale = [...current].filter(
    (name) => Object.hasOwn(triageRules, name) && !wanted.has(name),
  );
  if (!missing.length && !stale.length) return;

  // Respect manual additions and removals, even for a name in our catalog.
  const events = await github.paginate(issues.listEvents, { ...target, per_page: 100 });
  const lastChange = new Map();
  for (const event of events) {
    if (event.label?.name && (event.event === 'labeled' || event.event === 'unlabeled')) {
      lastChange.set(event.label.name.toLowerCase(), event);
    }
  }
  const additions = missing.filter((name) => {
    const last = lastChange.get(name);
    return last?.event !== 'unlabeled' || last.actor?.login === 'github-actions[bot]';
  });
  if (additions.length) {
    await ensureTriageLabels(github, context.repo, additions);
    await issues.addLabels({ ...target, labels: additions });
  }

  // GitHub returns at most 3,000 files. Missing evidence cannot justify a removal.
  if (isPR && files.length < item.changed_files) {
    core.warning('Incomplete PR file list. Keeping existing triage labels.');
    return;
  }
  for (const name of stale) {
    const last = lastChange.get(name);
    if (last?.event === 'labeled' && last.actor?.login === 'github-actions[bot]') {
      await issues.removeLabel({ ...target, name });
    }
  }
}

module.exports = { classifyTriageLabels, syncTriageLabels };
