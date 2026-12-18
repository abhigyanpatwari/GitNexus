/** Fixed confidence scores for graph edges and resolution fallbacks. */
export const EdgeConfidence = {
  /** A parsed file directly defines a symbol. */
  fileDefinition: 1,
  /** A method or property belongs to its enclosing owner. */
  memberOwnership: 1,
  /** A file or directory belongs to its parent directory. */
  directoryContainment: 1,
  /** A Markdown heading belongs to its parent section or file. */
  markdownHeading: 1,
  /** A Markdown link points to an indexed file. */
  markdownLink: 0.8,
  /** An import resolves to a file in the graph. */
  resolvedImport: 1,
  /** An import names its target module but keeps an unresolved link status. */
  unresolvedImport: 0.5,
  /** A scope contains a nested scope. */
  scopeContainment: 1,
  /** A scope owns a definition. */
  scopeDefinition: 1,
  /** A definition, declaration or member relation read directly from source. */
  declaredStructure: 1,
  /** A property created by an accessor-declaring call belongs to its class. */
  macroDeclaredProperty: 0.9,
  /** A file belongs to a module whose files see each other without imports. */
  moduleMembership: 1,
  /** A file depends on a package through that package's manifest. */
  packageManifestDependency: 1,
  /** A name resolves through a framework auto-import rather than a written import. */
  frameworkAutoImport: 0.75,

  /** Default for a reference emitted with a resolved target. */
  resolvedReference: 0.85,
  /** A receiver-bound read or write resolves to its member. */
  resolvedReceiverMemberAccess: 1,
  /** A receiver-bound call resolves through concrete subtype fallback. */
  subtypeDispatch: 0.85,
  /** A free call resolves to a local or imported definition. */
  resolvedFreeCall: 0.85,
  /** A free call falls back to a global name match. */
  globalNameFallback: 0.5,
  /** A call resolves through a callable registered on a property. */
  propertyDispatch: 0.7,
  /** A property access falls back to a unique matching property name. */
  uniquePropertyName: 0.5,
  /** A member resolves from the known shape of a returned value. */
  returnShapeMember: 0.9,
  /** A value reference resolves to a definition through a finalized import. */
  importedValueReference: 0.9,
  /** A call through a callable value resolves to one target. */
  singleCallableValueTarget: 0.8,
  /** A call through a callable value resolves to multiple possible targets. */
  multipleCallableValueTargets: 0.7,
  /** A framework route resolves to a controller method by global class name. */
  routeControllerCall: 0.5,
  /** Multiplier for a route call when the controller method ID has to be guessed. */
  guessedRouteMethodMultiplier: 0.8,
  /** A fetch endpoint resolves to a known route. */
  fetchRoute: 0.9,
  /** A call on an untyped receiver falls back to the only method with that name and arity. */
  uniqueMethodNameFallback: 0.6,
  /** A message send resolves through the known type of its receiver. */
  messageReceiverTarget: 0.9,
  /** A message send to a protocol-typed receiver resolves to a conforming method. */
  protocolMessageTarget: 0.8,
  /** A message send points at the evidence node that lists its possible targets. */
  dispatchCandidateSet: 0.7,
  /** A list of dispatch candidates points at one possible target. */
  dispatchCandidate: 0.5,
  /** A method points at evidence for a message send that did not resolve. */
  unresolvedMessageEvidence: 0.5,
  /** A view or template uses a component by name. */
  namedComponentUse: 0.9,
  /** A template event attribute calls a handler defined in the same file. */
  templateEventHandler: 0.9,
  /** A handler is bound to an event of a child component. */
  componentEventBinding: 0.9,
  /** A component emits a named event. */
  emittedEvent: 0.9,
  /** A bound template attribute reads a value defined in the same file. */
  templateAttributeBinding: 0.8,

  /** A heritage reference resolves to a base type. */
  resolvedInheritance: 0.85,
  /** A declared superclass, interface, mixin, protocol or extension host is linked by name. */
  declaredHeritage: 0.9,
  /** A type satisfies an interface through its method set. */
  interfaceImplementation: 0.85,
  /** An override has one defining ancestor. */
  singleAncestorOverride: 0.9,
  /** The method resolution order identifies the first matching definition. */
  mroOrderedMethod: 0.9,
  /** Method selection falls back to the first definition. */
  mroFirstDefinition: 0.7,
  /** A class method takes precedence over interface defaults. */
  mroClassMethod: 0.95,
  /** Multiple interfaces define the method and leave the dispatch ambiguous. */
  mroAmbiguousInterface: 0.5,
  /** Exactly one interface supplies the default method. */
  mroSingleInterfaceDefault: 0.85,
  /** Method resolution finds no matching definition. */
  mroUnresolved: 0.5,
  /** Method dispatch requires a qualified call. */
  mroRequiresQualification: 0.5,
  /** A method implementation matches by parameter types or known arity. */
  methodImplementationMatch: 1,
  /** A lenient method implementation match with incomplete type and arity information. */
  methodImplementationLenientMatch: 0.7,

  /** An injection site names its provider, and one candidate matches that name. */
  namedInjection: 0.95,
  /** An injection site matches exactly one provider by type. */
  typedInjection: 0.9,
  /** A named injection finds no provider by name and falls back to the only one of its type. */
  typeFallbackInjection: 0.85,
  /** Several providers match by type and exactly one is marked as preferred. */
  preferredProviderInjection: 0.95,
  /** A collection injection receives each provider that matches by name. */
  namedCollectionInjection: 0.9,
  /** A collection injection receives each provider that matches by type. */
  typedCollectionInjection: 0.8,
  /** Several providers remain and none is singled out, so each one is linked. */
  ambiguousInjection: 0.5,
} as const;
