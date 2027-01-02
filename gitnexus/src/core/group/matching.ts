import type {
  ContractRole,
  CrossLink,
  CrossLinkEndpoint,
  MatchingConfig,
  StoredContract,
} from './types.js';

export interface MatchResult {
  matched: CrossLink[];
  unmatched: StoredContract[];
}

export interface WildcardMatchResult {
  matched: CrossLink[];
  remaining: StoredContract[];
}

function isServiceWildcard(cid: string): boolean {
  return (cid.startsWith('grpc::') || cid.startsWith('thrift::')) && cid.endsWith('/*');
}

/**
 * Detect HTTP contracts that are too generic or infrastructure-level to
 * produce meaningful cross-repo links. These are still extracted (useful
 * for documentation / route maps) but excluded from cross-link matching.
 *
 * Two categories:
 * 1. Health-check / readiness endpoints — every service has one, matching
 *    them produces N×M false links.
 * 2. Param-only paths — routes like `/{param}` or `/{param}/{param}` that
 *    collapse to a single catch-all after normalization. These match any
 *    service with a similar shape, producing false positives.
 *
 * Both are configurable via matching.exclude_links_paths and
 * matching.exclude_links_param_only_paths in group.yaml.
 */
function buildNoisyContractFilter(
  matchingConfig?: MatchingConfig,
): (contractId: string) => boolean {
  const excludePaths = matchingConfig?.exclude_links_paths?.length
    ? new Set(matchingConfig.exclude_links_paths.map((p) => p.replace(/\/+$/, '')))
    : new Set<string>();
  const excludeParamOnly = matchingConfig?.exclude_links_param_only_paths === true;

  return function isNoisyContract(contractId: string): boolean {
    if (contractId.startsWith('graphql::')) {
      const parts = contractId.split('::');
      if (parts.length < 3) return false;
      const field = parts.slice(2).join('::');
      return excludePaths.has(field) || excludePaths.has(`/${field}`);
    }
    if (!contractId.startsWith('http::')) return false;
    const parts = contractId.split('::');
    if (parts.length < 3) return false;
    const pathPart = parts.slice(2).join('::').replace(/\/+$/, '');
    if (excludePaths.has(pathPart)) return true;
    if (excludeParamOnly) {
      const segments = pathPart.split('/').filter(Boolean);
      if (segments.length > 0 && segments.every((s) => s === '{param}')) return true;
    }
    return false;
  };
}

export function normalizeContractId(id: string): string {
  const colonIdx = id.indexOf('::');
  if (colonIdx === -1) return id;

  const type = id.substring(0, colonIdx);
  const rest = id.substring(colonIdx + 2);

  switch (type) {
    case 'http': {
      const parts = rest.split('::');
      if (parts.length >= 2) {
        const method = parts[0].toUpperCase();
        let pathPart = parts.slice(1).join('::');
        pathPart = pathPart.replace(/\/+$/, '');
        return `http::${method}::${pathPart}`;
      }
      return id;
    }
    case 'grpc':
    case 'thrift': {
      // Canonical form: `<type>::<lowercased-package-or-service>[/<method>]`.
      //
      // The package/service segment is lowercased because gRPC package
      // names are effectively case-insensitive across language bindings
      // (`auth.AuthService`, `auth.authservice`, `AUTH.AUTHSERVICE` all
      // describe the same wire protocol service). The RPC method segment
      // is preserved as-is because the HTTP/2 path used on the wire is
      // case-sensitive per the gRPC spec (`/Service/MethodName`), and
      // method names in generated clients match the proto source exactly.
      //
      // A package-only id (no slash) and a package/method id are treated
      // as DISTINCT canonical forms: `grpc::userservice` does not match
      // `grpc::userservice/Login`. That's by design — callers that want
      // service-level manifest matching against method-level providers
      // should use the service wildcard form `grpc::UserService/*` or
      // `thrift::UserService/*` which is
      // handled by runWildcardMatch below.
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 0) {
        const pkg = rest.substring(0, slashIdx).toLowerCase();
        const method = rest.substring(slashIdx);
        return `${type}::${pkg}${method}`;
      }
      if (slashIdx === 0) {
        // Malformed "/method" with leading slash — keep as-is so two
        // equally malformed ids can still match each other.
        return `${type}::${rest}`;
      }
      // No slash: package/service only. Lowercase to match the package
      // segment produced by the pkg/method branch above.
      return `${type}::${rest.toLowerCase()}`;
    }
    case 'topic':
      return `topic::${rest.trim().toLowerCase()}`;
    case 'lib':
      return `lib::${rest.toLowerCase()}`;
    case 'include':
      return `include::${rest.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/').toLowerCase()}`;
    default:
      return id;
  }
}

/** Cross-repo provider aliases use conventional, publicly exposed roots. */
function includeSearchPaths(file: string): string[] {
  const paths = [file];
  const folders = file.split('/');
  for (const [i, folder] of folders.entries()) {
    if (folder === 'include' || folder === 'inc') paths.push(folders.slice(i + 1).join('/'));
  }
  return paths;
}

function providerKeys(contractId: string): string[] {
  const id = normalizeContractId(contractId);
  if (!id.startsWith('include::')) return [id];
  return includeSearchPaths(id.slice('include::'.length)).map((file) => 'include::' + file);
}

function httpMatchingKeys(id: string, index: Map<string, StoredContract[]>): string[] {
  const [, method, ...segments] = id.split('::');
  const path = segments.join('::');
  if (method === '*') {
    return [...index.keys()].filter((key) => key.startsWith('http::') && key.endsWith(`::${path}`));
  }
  const keys = [id, `http::*::${path}`].filter((key) => index.has(key));
  // ServeMux GET accepts HEAD. Other routers may deliberately treat them separately.
  const get = `http::GET::${path}`;
  if (method === 'HEAD' && index.get(get)?.some((provider) => provider.meta.acceptsHead === true))
    keys.push(get);
  return keys;
}

function sameThriftMethod(key: string, service: string, method: string) {
  if (!key.startsWith('thrift::') || key.endsWith('/*')) return false;
  const rest = key.substring('thrift::'.length);
  const slash = rest.indexOf('/');
  if (slash < 0 || rest.substring(slash + 1) !== method) return false;
  const provider = rest.substring(0, slash);
  return provider === service || provider.endsWith('.' + service);
}

function findMatchingKeys(normalized: string, index: Map<string, StoredContract[]>): string[] {
  if (normalized.startsWith('http::')) return httpMatchingKeys(normalized, index);
  if (index.has(normalized)) return [normalized];
  if (!normalized.startsWith('thrift::')) return [];

  const rest = normalized.substring('thrift::'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return [];
  const service = rest.substring(0, slash);
  const method = rest.substring(slash + 1);
  if (service.includes('.') || !method || method === '*') return [];

  let match: string | undefined;
  for (const key of index.keys()) {
    if (!sameThriftMethod(key, service, method)) continue;
    if (match !== undefined) return [];
    match = key;
  }
  return match ? [match] : [];
}

/**
 * The provider repo a group.yaml link names for this consumer, or undefined
 * for a consumer the extractors found in source. An operator who declares
 * `gen-question → learning POST /import` has said where that call goes, so
 * the consumer contract the link creates must not also match a `POST /import`
 * that some other repo in the group happens to expose (#1188).
 */
function declaredProviderRepo(consumer: StoredContract): string | undefined {
  if (consumer.meta.source !== 'manifest') return undefined;
  const repo = consumer.meta.providerRepo;
  return typeof repo === 'string' ? repo : undefined;
}

function isAllowedProvider(consumer: StoredContract, provider: StoredContract): boolean {
  if (
    consumer.type === 'topic' &&
    consumer.meta.broker &&
    provider.meta.broker &&
    consumer.meta.broker !== provider.meta.broker
  )
    return false;
  const declared = declaredProviderRepo(consumer);
  if (declared === undefined) return true;
  const uid = consumer.meta.providerUid;
  return provider.repo === declared && (uid === undefined || provider.symbolUid === uid);
}

/**
 * Drop the matching-only provider name and UID (#1188). Keep the fact that the
 * provider was unreadable on that declaration. Another consumer can have
 * the same id and symbol but name a healthy provider.
 */
export function withoutDeclaredProvider(
  contract: StoredContract,
  unreadable?: ReadonlySet<string>,
): StoredContract {
  if (contract.meta.source !== 'manifest' || !('providerRepo' in contract.meta)) return contract;
  const { providerRepo, ...meta } = contract.meta;
  delete meta.providerUid;
  if (typeof providerRepo === 'string' && unreadable?.has(providerRepo)) {
    meta.providerUnreadable = true;
  }
  return { ...contract, meta };
}

export function buildProviderIndex(
  contracts: StoredContract[],
  matchingConfig?: MatchingConfig,
): Map<string, StoredContract[]> {
  const isNoisy = buildNoisyContractFilter(matchingConfig);
  const providers = contracts.filter((c) => c.role === 'provider' && !isNoisy(c.contractId));
  const index = new Map<string, StoredContract[]>();
  for (const p of providers) {
    for (const key of providerKeys(p.contractId)) {
      const list = index.get(key) || [];
      list.push(p);
      index.set(key, list);
    }
  }
  return index;
}

function crossesBoundary(consumer: StoredContract, provider: StoredContract): boolean {
  return (
    provider.repo !== consumer.repo ||
    Boolean(provider.service && consumer.service && provider.service !== consumer.service)
  );
}

function matchedLink(
  consumer: StoredContract,
  provider: StoredContract,
  matchType: 'exact' | 'wildcard',
): CrossLink {
  const endpoint = ({
    repo,
    service,
    symbolUid,
    symbolRef,
  }: StoredContract): CrossLinkEndpoint => ({ repo, service, symbolUid, symbolRef });
  return {
    from: endpoint(consumer),
    to: endpoint(provider),
    type: consumer.type,
    contractId: consumer.contractId,
    ...(consumer.type === 'http' &&
    normalizeContractId(consumer.contractId).startsWith('http::HEAD::')
      ? { providerContractId: provider.contractId }
      : {}),
    matchType,
    confidence: matchType === 'exact' ? 1 : Math.min(provider.confidence, consumer.confidence),
  };
}

function headRouteKey(provider: StoredContract, router?: string): string {
  const path = normalizeContractId(provider.contractId).replace(/^http::(?:HEAD|GET)::/, '');
  return JSON.stringify([provider.repo, provider.service, path, router]);
}

function headRoutes(provider: StoredContract): string[] {
  const routers = provider.meta.headRouters;
  return Array.isArray(routers) && routers.length
    ? routers.map((router) => headRouteKey(provider, router))
    : [headRouteKey(provider)];
}

// Express dispatches to the first matching HEAD or GET on each stack.
// Equal offsets belong to the same route builder, where explicit HEAD wins.
function registerHeadOffset(first: Map<string, number>, provider: StoredContract) {
  if (!Array.isArray(provider.meta.headOrders)) return;
  for (const order of provider.meta.headOrders) {
    const key = JSON.stringify([headRouteKey(provider, order.router), order.stack]);
    first.set(key, Math.min(first.get(key) ?? Infinity, order.offset));
  }
}

function eligibleHeadRoutes(provider: StoredContract, first: Map<string, number>) {
  const keys = headRoutes(provider);
  if (!Array.isArray(provider.meta.headOrders)) return keys;
  // Extraction merges repeat registrations of the same handler. A later HEAD
  // cannot cancel an earlier one that already won on this router.
  const eligible = new Map<string, boolean>();
  for (const order of provider.meta.headOrders) {
    const key = headRouteKey(provider, order.router);
    if (eligible.get(key)) continue;
    const offset = first.get(JSON.stringify([key, order.stack]));
    eligible.set(key, offset === undefined || order.offset <= offset);
  }
  return keys.filter((key) => eligible.get(key) !== false);
}

function explicitHeadRoutes(contracts: StoredContract[]) {
  const first = new Map<string, number>();
  const heads: StoredContract[] = [];
  for (const p of contracts) {
    if (p.role !== 'provider' || p.type !== 'http') continue;
    if (normalizeContractId(p.contractId).startsWith('http::HEAD::')) heads.push(p);
    else if (!p.meta.acceptsHead) continue;
    registerHeadOffset(first, p);
  }
  const routes = new Set<string>();
  const providers = new Set<StoredContract>();
  for (const p of heads) {
    for (const route of eligibleHeadRoutes(p, first)) {
      routes.add(route);
      providers.add(p);
    }
  }
  return { routes, providers, first };
}

function servesHead(
  provider: StoredContract,
  explicit: ReturnType<typeof explicitHeadRoutes>,
): boolean {
  const id = normalizeContractId(provider.contractId);
  if (id.startsWith('http::HEAD::')) return explicit.providers.has(provider);
  return (
    !id.startsWith('http::GET::') ||
    (provider.meta.acceptsHead === true &&
      eligibleHeadRoutes(provider, explicit.first).some((key) => !explicit.routes.has(key)))
  );
}

function preferExplicitHead(providers: StoredContract[]): StoredContract[] {
  const explicit = explicitHeadRoutes(providers);
  return providers.filter((p) => servesHead(p, explicit));
}

// An explicit declaration names a path verbatim. For inferred includes,
// try the literal path before a unique include-directory alias.
function exactProviders(
  consumer: StoredContract,
  index: Map<string, StoredContract[]>,
): StoredContract[] {
  const normalized = normalizeContractId(consumer.contractId);
  const providers = findMatchingKeys(normalized, index)
    .flatMap((key) => index.get(key) ?? [])
    .filter(
      (provider) => isAllowedProvider(consumer, provider) && crossesBoundary(consumer, provider),
    );
  if (consumer.type === 'http' && normalized.startsWith('http::HEAD::'))
    return preferExplicitHead(providers);
  if (consumer.type !== 'include') return providers;
  const exact = providers.filter(
    (provider) => normalizeContractId(provider.contractId) === normalized,
  );
  if (exact.length || consumer.meta.source === 'manifest') return exact;
  const inferred = providers.filter((provider) => provider.meta.source !== 'manifest');
  return inferred.length === 1 ? inferred : [];
}

export function runExactMatch(
  contracts: StoredContract[],
  providerIndex?: Map<string, StoredContract[]>,
  matchingConfig?: MatchingConfig,
): MatchResult {
  const isNoisy = buildNoisyContractFilter(matchingConfig);
  const index = providerIndex ?? buildProviderIndex(contracts, matchingConfig);

  // Skip service wildcard consumers — they go to wildcard pass only
  const consumers = contracts.filter(
    (c) => c.role === 'consumer' && !isServiceWildcard(c.contractId) && !isNoisy(c.contractId),
  );

  const matched: CrossLink[] = [];
  // Consumers are tracked as records, not by `repo::contractId`: two consumers
  // can share that key and still end differently, because a link consumer only
  // matches the repo its link names.
  const matchedConsumers = new Set<StoredContract>();
  const matchedProviders = new Set<StoredContract>();

  for (const consumer of consumers) {
    for (const provider of exactProviders(consumer, index)) {
      matched.push(matchedLink(consumer, provider, 'exact'));
      matchedConsumers.add(consumer);
      matchedProviders.add(provider);
    }
  }

  // normalUnmatched: contracts that weren't matched in exact pass
  const normalUnmatched = contracts.filter((c) => {
    if (isServiceWildcard(c.contractId)) return false; // excluded from exact, handled separately
    if (isNoisy(c.contractId)) return false; // excluded from matching — don't surface as unmatched
    if (c.role !== 'provider') return !matchedConsumers.has(c);
    return !matchedProviders.has(c);
  });

  // Re-add service wildcard contracts — they were never in exact matching
  const serviceWildcards = contracts.filter((c) => isServiceWildcard(c.contractId));
  const unmatched = [...normalUnmatched, ...serviceWildcards];

  return { matched, unmatched };
}

/** A manifest link can subsume an exact match with the same endpoints at sync. */
export interface RegistryLink extends CrossLink {
  alsoMatchedExactly?: true;
}

// Sync can coalesce several broker matches into a single link. Recover the
// candidates at each endpoint from the registry, then apply the same broker
// check used by the exact pass. Only the consumer id is stored verbatim.
function topicEndpointLookup(contracts: StoredContract[]) {
  const index = new Map<string, StoredContract[]>();
  const key = (role: ContractRole, end: CrossLinkEndpoint, id: string) =>
    JSON.stringify([symbolKey(role, end), role === 'provider' ? normalizeContractId(id) : id]);
  for (const contract of contracts) {
    if (contract.type !== 'topic') continue;
    const id = key(contract.role, contract, contract.contractId);
    const rows = index.get(id) ?? [];
    rows.push(contract);
    index.set(id, rows);
  }
  return (role: ContractRole, end: CrossLinkEndpoint, id: string) => {
    const rows = index.get(key(role, end, id)) ?? [];
    if (!end.symbolUid) return rows;
    // A name-only twin can have gained a UID during link deduplication.
    const twins = index.get(key(role, { ...end, symbolUid: '' }, id));
    return twins ? rows.concat(twins) : rows;
  };
}

function recordTopicLink(
  lookup: ReturnType<typeof topicEndpointLookup>,
  { from, to, contractId }: CrossLink,
  linked: Set<StoredContract>,
): void {
  const consumers = lookup('consumer', from, contractId);
  const providers = lookup('provider', to, contractId);
  // A partial registry can be missing the opposite endpoint altogether.
  for (const consumer of consumers) {
    if (!providers.length || providers.some((p) => isAllowedProvider(consumer, p)))
      linked.add(consumer);
  }
  for (const provider of providers) {
    if (!consumers.length || consumers.some((c) => isAllowedProvider(c, provider)))
      linked.add(provider);
  }
}

function recordLinkEnds(
  { from, to, contractId, matchType, alsoMatchedExactly, providerContractId }: RegistryLink,
  manifestEnds: Set<string>,
  idsBySymbol: Map<string, Set<string>>,
  selectedProviders: Set<string>,
): void {
  for (const [role, end] of [
    ['consumer', from],
    ['provider', to],
  ] as const) {
    if (matchType === 'manifest') {
      manifestEnds.add(JSON.stringify([role, end.repo, contractId]));
      if (role === 'consumer' || alsoMatchedExactly !== true) continue;
    }
    // Deduping links can give an end the uid of a twin that had only a name,
    // so the name has to find it as well.
    for (const uid of new Set([end.symbolUid, ''])) {
      const key = symbolKey(role, { ...end, symbolUid: uid });
      if (role === 'provider' && providerContractId) {
        selectedProviders.add(JSON.stringify([key, providerContractId]));
        continue;
      }
      const ids = idsBySymbol.get(key) ?? new Set();
      idsBySymbol.set(key, ids.add(contractId));
    }
  }
}

/**
 * The contracts at both ends of `links`.
 *
 * A matched link records the symbol at each end and usually only the id of its consumer,
 * and the provider's id can differ (`http::GET::/users` links to
 * `http::*::/users`). So a contract is linked when its symbol is at that end and
 * its id fits; the id matters because one symbol can carry several contracts. A
 * service wildcard fits no method-level provider: it says that the service is
 * used, not which method, and `SyncResult.unmatched` keeps those too.
 *
 * A manifest link covers the declared id verbatim. Two declarations with
 * the same normalized id can name different repos, one of them unreadable.
 * Only an automatic match can cover a different id at the provider symbol.
 */
export function findLinkedContracts(
  contracts: StoredContract[],
  links: RegistryLink[],
): Set<StoredContract> {
  const manifestEnds = new Set<string>();
  const selectedProviders = new Set<string>();
  const linkedTopics = new Set<StoredContract>();
  let topicLookup: ReturnType<typeof topicEndpointLookup> | undefined;
  const idsBySymbol = new Map<string, Set<string>>();
  for (const link of links) {
    if (link.type === 'topic' && link.matchType === 'exact') {
      topicLookup ??= topicEndpointLookup(contracts);
      recordTopicLink(topicLookup, link, linkedTopics);
    } else {
      recordLinkEnds(link, manifestEnds, idsBySymbol, selectedProviders);
    }
  }

  let explicit: ReturnType<typeof explicitHeadRoutes> | undefined;
  let thriftIndex: Map<string, StoredContract[]> | undefined;
  const providerLinkMatch = (contract: StoredContract, ids: ReadonlySet<string>) => {
    const keys = providerKeys(contract.contractId);
    // Thrift's bare-name fallback depends on exact keys and ambiguity
    // across all providers. Other protocols can test just this contract,
    // avoiding a full index scan for every HTTP wildcard.
    let index: Map<string, StoredContract[]>;
    if (keys[0].startsWith('thrift::')) {
      thriftIndex ??= buildProviderIndex(contracts);
      index = thriftIndex;
    } else {
      index = new Map(keys.map((key) => [key, [contract]]));
    }
    for (const linkId of ids) {
      const normalized = normalizeContractId(linkId);
      if (normalized.startsWith('http::HEAD::')) {
        explicit ??= explicitHeadRoutes(contracts);
        if (!servesHead(contract, explicit)) continue;
      }
      if (findMatchingKeys(normalized, index).some((key) => keys.includes(key))) return true;
    }
    return false;
  };

  return new Set(
    contracts.filter((contract) => {
      const { role, repo, contractId } = contract;
      if (contract.meta.source === 'manifest' && contract.meta.providerUnreadable === true) {
        return false;
      }
      if (linkedTopics.has(contract)) return true;
      if (manifestEnds.has(JSON.stringify([role, repo, contractId]))) return true;
      const key = symbolKey(role, contract);
      if (
        role === 'provider' &&
        selectedProviders.size &&
        selectedProviders.has(JSON.stringify([key, contractId]))
      )
        return true;
      const ids = idsBySymbol.get(key);
      if (!ids) return false;
      if (role === 'consumer') return ids.has(contractId);
      return providerLinkMatch(contract, ids);
    }),
  );
}

function symbolKey(role: ContractRole, end: CrossLinkEndpoint): string {
  const { repo, symbolUid, symbolRef } = end;
  // contracts.json is not checked for the symbol of a link, so it can be missing.
  return JSON.stringify([role, repo, symbolUid || [symbolRef?.filePath, symbolRef?.name]]);
}

export function runWildcardMatch(
  unmatched: StoredContract[],
  providerIndex: Map<string, StoredContract[]>,
): WildcardMatchResult {
  const wildcardConsumers = unmatched.filter(
    (c) => c.role === 'consumer' && isServiceWildcard(c.contractId),
  );
  const matched: CrossLink[] = [];
  const matchedConsumers = new Set<StoredContract>();

  for (const consumer of wildcardConsumers) {
    const normalized = normalizeContractId(consumer.contractId);
    const typeEnd = normalized.indexOf('::');
    const consumerType = normalized.slice(0, typeEnd);
    // "grpc::com.example.userservice/*" → "com.example.userservice"
    // "thrift::userservice/*" → "userservice"
    const fqService = normalized.slice(typeEnd + 2, -2); // strip "<type>::" and "/*"
    const candidateProviders: StoredContract[] = [];
    const matchedProviderServices = new Set<string>();

    for (const [key, providers] of providerIndex) {
      // Only match against non-wildcard same-type providers (method-level IDs).
      const keyTypeEnd = key.indexOf('::');
      if (keyTypeEnd < 0 || key.endsWith('/*')) continue;
      const providerType = key.slice(0, keyTypeEnd);
      if (providerType !== consumerType) continue;
      const afterPrefix = key.slice(keyTypeEnd + 2); // strip "<type>::"
      const slashIdx = afterPrefix.indexOf('/');
      if (slashIdx < 0) continue;
      const providerFqService = afterPrefix.slice(0, slashIdx);

      // Match: exact FQ service, or bare-name match when consumer has no package
      const isMatch =
        providerFqService === fqService ||
        (!fqService.includes('.') && providerFqService.endsWith('.' + fqService));

      if (!isMatch) continue;

      // Filtered before the thrift ambiguity check below: a same-named
      // service in a repo the link does not point to is not a rival.
      const allowed = providers.filter((p) => isAllowedProvider(consumer, p));
      if (allowed.length === 0) continue;

      matchedProviderServices.add(providerFqService);
      candidateProviders.push(...allowed);
    }

    if (consumerType === 'thrift' && !fqService.includes('.') && matchedProviderServices.size > 1) {
      continue;
    }

    for (const provider of candidateProviders) {
      if (!crossesBoundary(consumer, provider)) continue;
      matched.push(matchedLink(consumer, provider, 'wildcard'));
      matchedConsumers.add(consumer);
    }
  }

  const remaining = unmatched.filter((c) => {
    if (c.role !== 'consumer' || !isServiceWildcard(c.contractId)) return true;
    return !matchedConsumers.has(c);
  });

  return { matched, remaining };
}
