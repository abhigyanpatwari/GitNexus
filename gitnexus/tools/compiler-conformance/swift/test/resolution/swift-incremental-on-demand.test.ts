/**
 * A Swift `import X` persists an IMPORTS edge only to the files of X that
 * declare something the importer reaches (and to files whose declarations the
 * facts do not fully model). Adding, removing or moving such a
 * declaration changes the importer's edges without touching the importer, so
 * an incremental run must still end equal to a full rebuild. Whether an
 * importer reaches a file depends on the importer and that file, and on other
 * files only through what the importer keeps: the files of the aliases it
 * follows (a chain, or an alias in a type body) and of the top-level
 * functions whose declared types it reaches. A declaration in any other file
 * must not change it: a second type named like an extended type is itself
 * kept when the importer spells that name, but the extension file is kept or
 * dropped exactly as before. Retargeting an alias anywhere along a chain,
 * moving the type it names, or retyping an operator overload's operands must
 * still end equal to a full rebuild.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { expect, it, stubEnv, restoreEnv } from '../../../support/fixtures.js';
import { closeLbug, executeQuery, initLbug } from '../../../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../../../dist/core/run-analyze.js';
import { getStoragePaths } from '../../../../../dist/storage/repo-manager.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { commitAll, initGitRepo } from '../../../../../test/helpers/temp-git-repo.js';
import { createTempDir } from '../../../../../test/helpers/test-db.js';
import { compareCodeUnits } from '../../../../../dist/lib/utils.js';

const VIEW = 'Sources/App/View.swift';
const MODEL = 'Sources/DTO/Model.swift';
const OTHER = 'Sources/DTO/Other.swift';
const HELPER = 'Sources/DTO/Helper.swift';
const UTIL = 'Sources/DTO/Util.swift';
const EXTRAS = 'Sources/DTO/Extras.swift';
const CHAIN = 'Sources/App/Chain.swift';
const SECOND_UTIL = 'Sources/DTO/More/Util.swift';
const TARGET = 'Sources/DTO/Target.swift';
const SECOND = 'Sources/DTO/Second.swift';
const MOVED = 'Sources/DTO/Moved/Second.swift';
const ALIAS = 'Sources/DTO/Alias.swift';
const ALIAS_USER = 'Sources/App/AliasUser.swift';
const MID = 'Sources/DTO/Mid.swift';
const BOX = 'Sources/DTO/Box.swift';
const BOX_USER = 'Sources/App/BoxUser.swift';
const OPS = 'Sources/DTO/Ops.swift';
const OP_USER = 'Sources/App/OpUser.swift';
const OWN_ALIAS = 'Sources/App/OwnAlias.swift';
const OWN_ALIAS_USER = 'Sources/App/OwnAliasUser.swift';
const MAKER = 'Sources/DTO/Maker.swift';
const MADE = 'Sources/DTO/Made.swift';
const MADE_USE = 'Sources/DTO/Made+Use.swift';
const MAKER_USER = 'Sources/App/MakerUser.swift';

const MANIFEST = `// swift-tools-version:5.7
import PackageDescription

let package = Package(
    name: "Shop",
    targets: [
        .target(name: "DTO"),
        .target(name: "App", dependencies: ["DTO"]),
    ]
)
`;
const VIEW_SOURCE = `import DTO

func show(_ model: Model) {
    model.run()
    Helper().go()
}
`;
const OTHER_SOURCE = 'public final class Other {\n    public init() {}\n}\n';
const HELPER_DECL =
  'public final class Helper {\n    public init() {}\n    public func go() {}\n}\n';

it.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'keeps incremental Swift module imports equal to a full rebuild',
  async () => {
    const temp = await createTempDir();
    try {
      const root = await fs.realpath(temp.dbPath);
      stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      stubEnv('GITNEXUS_SHARED_STORE', 'off');
      stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
      const repo = path.join(root, 'incremental');
      const coldRepo = path.join(root, 'cold');
      const repos = [repo, coldRepo];
      const write = async (file: string, source: string): Promise<void> => {
        for (const target of repos) {
          await fs.mkdir(path.dirname(path.join(target, file)), { recursive: true });
          await fs.writeFile(path.join(target, file), source);
        }
      };
      const remove = async (file: string): Promise<void> => {
        for (const target of repos) await fs.rm(path.join(target, file));
      };
      const commit = (message: string): void =>
        repos.forEach((target) => commitAll(target, message));
      for (const [file, source] of [
        ['.gitignore', '.gitnexus/\n'],
        ['Package.swift', MANIFEST],
        [MODEL, 'public final class Model {\n    public init() {}\n    public func run() {}\n}\n'],
        [OTHER, OTHER_SOURCE],
        [VIEW, VIEW_SOURCE],
        [UTIL, 'public struct Util {\n    public init() {}\n}\n'],
        [EXTRAS, 'public extension Util {\n    func extra() {}\n}\n'],
        [CHAIN, 'import DTO\n\nfunc chain() {\n    let m = Util()\n    m.extra()\n}\n'],
      ] as const)
        await write(file, source);
      for (const target of repos) {
        initGitRepo(target);
        execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: target });
      }
      commit('baseline Swift modules');

      const options = { skipAgentsMd: true, skipSkills: true, skipFts: true };
      const callbacks = { onProgress: () => {} };
      const read = async (target: string) => {
        await initLbug(getStoragePaths(target).lbugPath, { skipFts: true });
        try {
          const rows = async (type: string) =>
            executeQuery(
              `MATCH (s)-[r:CodeRelation]->(t) WHERE r.type = '${type}' ` +
                'RETURN s.id AS source, t.id AS target, r.reason AS reason ' +
                'ORDER BY source, target, reason',
            );
          return {
            imports: await rows('IMPORTS'),
            calls: await rows('CALLS'),
            accesses: await rows('ACCESSES'),
          };
        } finally {
          await closeLbug();
        }
      };
      const importsOf = (state: Awaited<ReturnType<typeof read>>, file: string): string[] =>
        state.imports
          .filter(
            (row) => row.source === `File:${file}` && String(row.reason) === 'swift-scope: import',
          )
          .map((row) => String(row.target))
          .sort(compareCodeUnits);
      const viewImports = (state: Awaited<ReturnType<typeof read>>) => importsOf(state, VIEW);
      /** Analyze the incremental repository, rebuild the cold one from scratch,
       * and require the same persisted rows in both. */
      const analyzeBoth = async (
        expectedViewImports: readonly string[],
        expectedChainImports: readonly string[] = [EXTRAS, UTIL],
        expectedAliasUserImports: readonly string[] = [],
        expectedOthers: Readonly<Record<string, readonly string[]>> = {},
      ) => {
        const result = await runFullAnalysis(repo, options, callbacks);
        await runFullAnalysis(
          coldRepo,
          { ...options, force: true, useParseCache: false },
          callbacks,
        );
        const cold = await read(coldRepo);
        expect(viewImports(cold)).toEqual(expectedViewImports.map((file) => `File:${file}`));
        expect(importsOf(cold, CHAIN)).toEqual(expectedChainImports.map((file) => `File:${file}`));
        expect(importsOf(cold, ALIAS_USER)).toEqual(
          expectedAliasUserImports.map((file) => `File:${file}`),
        );
        for (const [importer, expected] of Object.entries(expectedOthers))
          expect(importsOf(cold, importer)).toEqual(expected.map((file) => `File:${file}`));
        expect(await read(repo)).toEqual(cold);
        return result.incrementalStats;
      };

      await analyzeBoth([MODEL]);

      // A module file gains a declaration the unchanged importer already spells.
      await write(OTHER, OTHER_SOURCE + HELPER_DECL);
      commit('declare Helper in Other.swift');
      expect(await analyzeBoth([MODEL, OTHER])).toMatchObject({ writeMode: 'incremental' });

      // ...and loses it again.
      await write(OTHER, OTHER_SOURCE);
      commit('remove Helper from Other.swift');
      expect(await analyzeBoth([MODEL])).toMatchObject({ writeMode: 'incremental' });

      // A new module file declares it.
      await write(HELPER, HELPER_DECL);
      commit('add Helper.swift');
      expect(await analyzeBoth([HELPER, MODEL])).toMatchObject({ writeMode: 'incremental' });

      // ...and is deleted.
      await remove(HELPER);
      commit('delete Helper.swift');
      expect(await analyzeBoth([MODEL])).toMatchObject({ writeMode: 'incremental' });

      // The importer starts spelling another name of the module.
      await write(VIEW, VIEW_SOURCE.replace('Helper().go()', '_ = Other()'));
      commit('use Other in View.swift');
      expect(await analyzeBoth([MODEL, OTHER])).toMatchObject({ writeMode: 'incremental' });

      // A second type named like the extended one appears in another file of
      // the module, and goes again. Chain.swift spells `Util`, so the new file
      // is kept by name; the extension file stays kept either way.
      await write(SECOND_UTIL, 'struct Util {}\n');
      commit('add a second Util');
      expect(await analyzeBoth([MODEL, OTHER], [EXTRAS, SECOND_UTIL, UTIL])).toMatchObject({
        writeMode: 'incremental',
      });
      await remove(SECOND_UTIL);
      commit('remove the second Util');
      expect(await analyzeBoth([MODEL, OTHER])).toMatchObject({ writeMode: 'incremental' });

      // An importer that spells only an alias reaches the alias's file and,
      // one hop on, the file declaring the aliased type.
      await write(TARGET, 'public struct Target {\n    public init() {}\n}\n');
      await write(SECOND, 'public struct Second {\n    public init() {}\n}\n');
      await write(ALIAS, 'public typealias Bar = Target\n');
      await write(ALIAS_USER, 'import DTO\n\nfunc useBar() {\n    _ = Bar()\n}\n');
      commit('add an alias and its user');
      expect(await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], [ALIAS, TARGET])).toMatchObject({
        writeMode: 'incremental',
      });

      // Only the alias file changes: the unchanged user follows the new target.
      await write(ALIAS, 'public typealias Bar = Second\n');
      commit('retarget the alias');
      expect(await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], [ALIAS, SECOND])).toMatchObject({
        writeMode: 'incremental',
      });

      // The aliased type moves to another file.
      await remove(SECOND);
      await write(MOVED, 'public struct Second {\n    public init() {}\n}\n');
      commit('move the aliased type');
      expect(await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], [ALIAS, MOVED])).toMatchObject({
        writeMode: 'incremental',
      });

      // The alias now goes through a second alias; then only the second
      // alias is retargeted, and the unchanged user follows it.
      await write(MID, 'public typealias Mid = Second\n');
      await write(ALIAS, 'public typealias Bar = Mid\n');
      commit('alias through a second alias');
      expect(await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], [ALIAS, MID, MOVED])).toMatchObject({
        writeMode: 'incremental',
      });
      await write(MID, 'public typealias Mid = Target\n');
      commit('retarget the second alias');
      expect(await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], [ALIAS, MID, TARGET])).toMatchObject(
        { writeMode: 'incremental' },
      );

      // An alias in a type body, reached through the type, is retargeted.
      await write(BOX, 'public struct Box {\n    public typealias Item = Second\n}\n');
      await write(BOX_USER, 'import DTO\n\nfunc useItem(_ i: Box.Item) {}\n');
      commit('add a type-body alias and its user');
      const aliasUser = [ALIAS, MID, TARGET];
      expect(
        await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], aliasUser, { [BOX_USER]: [BOX, MOVED] }),
      ).toMatchObject({ writeMode: 'incremental' });
      await write(BOX, 'public struct Box {\n    public typealias Item = Target\n}\n');
      commit('retarget the type-body alias');
      expect(
        await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], aliasUser, { [BOX_USER]: [BOX, TARGET] }),
      ).toMatchObject({ writeMode: 'incremental' });

      // A new file overloads `+` for a type the unchanged user adds; then the
      // overload's operands are retyped, and the user no longer reaches it.
      await write(
        OP_USER,
        'import DTO\n\nfunc add(_ a: Second, _ b: Second) -> Second {\n    a + b\n}\n',
      );
      commit('add an operator user');
      const others = { [BOX_USER]: [BOX, TARGET] };
      expect(
        await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], aliasUser, {
          ...others,
          [OP_USER]: [MOVED],
        }),
      ).toMatchObject({ writeMode: 'incremental' });
      await write(OPS, 'public func + (a: Second, b: Second) -> Second { a }\n');
      commit('overload + for Second');
      expect(
        await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], aliasUser, {
          ...others,
          [OP_USER]: [MOVED, OPS],
        }),
      ).toMatchObject({ writeMode: 'incremental' });
      await write(OPS, 'public func + (a: Target, b: Target) -> Target { a }\n');
      commit('retype the overload');
      // Its dependents are most of this small repository, so the writeback
      // may escalate to a full write; either way it equals the rebuild.
      await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], aliasUser, {
        ...others,
        [OP_USER]: [MOVED],
      });

      // Declarations the unchanged importers do not hold type what they
      // write: an alias beside them in their own module, and a method's
      // result whose member they call. Retargeting the alias, or moving the
      // member into an extension, moves their edges.
      await write(OWN_ALIAS, 'import DTO\n\ntypealias Picked = Target\n');
      await write(OWN_ALIAS_USER, 'import DTO\n\nfunc pick(_ p: Picked) {}\n');
      await write(
        MAKER,
        'public struct Maker {\n    public init() {}\n    public func make() -> Made { Made() }\n}\n',
      );
      await write(
        MADE,
        'public struct Made {\n    public init() {}\n    public func use() {}\n}\n',
      );
      await write(MAKER_USER, 'import DTO\n\nfunc makeAndUse() {\n    Maker().make().use()\n}\n');
      commit('add an own-module alias, a maker and their users');
      const later = { ...others, [OP_USER]: [MOVED] };
      expect(
        await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], aliasUser, {
          ...later,
          [OWN_ALIAS_USER]: [TARGET],
          [MAKER_USER]: [MADE, MAKER],
        }),
      ).toMatchObject({ writeMode: 'incremental' });
      await write(OWN_ALIAS, 'import DTO\n\ntypealias Picked = Second\n');
      await write(MADE, 'public struct Made {\n    public init() {}\n}\n');
      await write(MADE_USE, 'extension Made {\n    public func use() {}\n}\n');
      commit('retarget the own-module alias; move use() into an extension');
      await analyzeBoth([MODEL, OTHER], [EXTRAS, UTIL], aliasUser, {
        ...later,
        [OWN_ALIAS_USER]: [MOVED],
        [MAKER_USER]: [MADE_USE, MAKER],
      });
    } finally {
      await closeLbug();
      restoreEnv();
      await temp.cleanup();
    }
  },
  600_000,
);
