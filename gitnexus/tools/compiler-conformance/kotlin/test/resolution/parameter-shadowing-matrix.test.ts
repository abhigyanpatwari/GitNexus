import * as matrixApi from '../../../support/fixtures.js';
import {
  registerParameterShadowing,
  type LanguageCase,
} from '../../../../../test/helpers/parameter-shadowing.js';

const KT_FILE = 'App.kt';
const KT_SOURCE = `class Address {
    fun before() {}
    fun after() {}
    fun save() {}
}

class KUser {
    fun before() {}
    fun after() {}
    fun save() {}
}

fun control(l: Address) {
    l.save()
}

fun annotatedLocal(l: Address) {
    l.before()
    val l: KUser = KUser()
    l.save()
}

fun inferredLocal(l: Address) {
    l.before()
    val l = KUser()
    l.save()
}

fun partial(l: Address, flag: Boolean) {
    l.before()
    if (flag) {
        val l = KUser()
        l.save()
    }
    l.after()
}

class KAddressLoop {
    fun body() {}
    fun check(): Boolean = false
    fun after() {}
}

class KUserLoop {
    fun body() {}
    fun check(): Boolean = false
    fun after() {}
}

fun doWhileLocal() {
    do {
        val local = KUserLoop()
        local.body()
    } while (local.check())
}

fun doWhileShadow(l: KAddressLoop) {
    do {
        val l = KUserLoop()
        l.body()
    } while (l.check())
    l.after()
}

fun doWhileNested(l: KAddressLoop, flag: Boolean) {
    do {
        if (flag) {
            val l = KUserLoop()
            l.body()
        }
    } while (l.check())
}

fun aliasAfterBlock(l: Address, flag: Boolean) {
    if (flag) {
        val l = KUser()
        val inner = l
        inner.save()
    }
    val copy = l
    copy.after()
}

fun aliasControl(l: Address) {
    val copy = l
    copy.after()
}

fun aliasAfterLambda(l: Address) {
    run {
        val l = KUser()
        l.save()
    }
    val copy = l
    copy.after()
}

fun aliasLoopVariable(us: List<KUser>) {
    val l = Address()
    for (l in us) {
        val c = l
        c.after()
    }
}

fun aliasLambdaParameter(us: List<KUser>) {
    val l = Address()
    us.forEach { l ->
        val c = l
        c.after()
    }
}

fun aliasUntypedLocal(flag: Boolean) {
    val l = Address()
    if (flag) {
        val l = unknownThing()
        val c = l
        c.after()
    }
}

fun aliasCatchParameter() {
    val l = Address()
    try {
    } catch (l: Exception) {
        val c = l
        c.after()
    }
}

fun catchParameterHidesLocal() {
    val l = Address()
    try {
    } catch (l: Exception) {
        l.after()
    }
}

class KErr : Exception() {
    fun after() {}
}

fun catchParameterTyped(l: Address) {
    try {
    } catch (l: KErr) {
        val c = l
        c.after()
    }
    l.save()
}

fun aliasAfterLoopReadsLocal(us: List<KUser>) {
    val l = Address()
    for (l in us) {
        l.save()
    }
    val c = l
    c.after()
}
`;
const ktM = (name: string) => `Method:${KT_FILE}:${name}#0`;
const newUser = `Class:${KT_FILE}:KUser`;
const newLoopUser = `Class:${KT_FILE}:KUserLoop`;
const newAddress = `Class:${KT_FILE}:Address`;

const CASES: readonly LanguageCase[] = [
  {
    language: 'kotlin',
    file: KT_FILE,
    source: KT_SOURCE,
    rows: [
      {
        name: 'control',
        callerId: `Function:${KT_FILE}:control#1~Address`,
        targets: [ktM('Address.save')],
        status: 'resolves',
      },
      {
        name: 'annotated-local',
        callerId: `Function:${KT_FILE}:annotatedLocal#1~Address`,
        targets: [newUser, ktM('Address.before'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        name: 'inferred-local',
        callerId: `Function:${KT_FILE}:inferredLocal#1~Address`,
        targets: [newUser, ktM('Address.before'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // The inner block's local is confined to the block (@type-binding.extent).
        name: 'partial-inner-block',
        callerId: `Function:${KT_FILE}:partial#2~Address,Boolean`,
        targets: [newUser, ktM('Address.after'), ktM('Address.before'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // A `do` body's own local is in scope in the trailing `while` condition.
        name: 'do-while-condition-sees-body-local',
        callerId: `Function:${KT_FILE}:doWhileLocal#0`,
        targets: [newLoopUser, ktM('KUserLoop.body'), ktM('KUserLoop.check')],
        status: 'resolves',
      },
      {
        // ...but not after the loop, where the parameter owns the name again.
        name: 'do-while-condition-shadows-param',
        callerId: `Function:${KT_FILE}:doWhileShadow#1~KAddressLoop`,
        targets: [
          newLoopUser,
          ktM('KAddressLoop.after'),
          ktM('KUserLoop.body'),
          ktM('KUserLoop.check'),
        ],
        status: 'resolves',
      },
      {
        // A local of a block nested in the `do` body ends with that block.
        name: 'do-while-nested-block-local-stays-in-block',
        callerId: `Function:${KT_FILE}:doWhileNested#2~KAddressLoop,Boolean`,
        targets: [newLoopUser, ktM('KAddressLoop.check'), ktM('KUserLoop.body')],
        status: 'resolves',
      },
      {
        // An alias reads the declaration in effect where it is written: the
        // block's local inside the block, the parameter after it.
        name: 'alias-after-block-reads-param',
        callerId: `Function:${KT_FILE}:aliasAfterBlock#2~Address,Boolean`,
        targets: [newUser, ktM('Address.after'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // An alias of a parameter takes the parameter's type.
        name: 'alias-control',
        callerId: `Function:${KT_FILE}:aliasControl#1~Address`,
        targets: [ktM('Address.after')],
        status: 'resolves',
      },
      {
        // A lambda's local is not in effect after it.
        name: 'alias-after-lambda-reads-param',
        callerId: `Function:${KT_FILE}:aliasAfterLambda#1~Address`,
        targets: [newUser, ktM('Address.after'), ktM('KUser.save')],
        status: 'resolves',
      },
      {
        // An alias reads the loop variable, as a direct `l.after()` does.
        name: 'alias-of-loop-variable',
        callerId: `Function:${KT_FILE}:aliasLoopVariable#1~List`,
        targets: [newAddress, ktM('KUser.after')],
        status: 'resolves',
      },
      {
        name: 'alias-of-lambda-parameter',
        callerId: `Function:${KT_FILE}:aliasLambdaParameter#1~List`,
        targets: [newAddress, ktM('KUser.after')],
        status: 'resolves',
      },
      {
        // The inner local has no known type, but it still hides the outer one.
        name: 'alias-of-untyped-local',
        callerId: `Function:${KT_FILE}:aliasUntypedLocal#1~Boolean`,
        targets: [newAddress],
        status: 'resolves',
      },
      {
        // `Exception` has no `after`: the catch parameter hides the outer local.
        name: 'alias-of-catch-parameter',
        callerId: `Function:${KT_FILE}:aliasCatchParameter#0`,
        targets: [newAddress],
        status: 'resolves',
      },
      {
        name: 'catch-parameter-hides-local',
        callerId: `Function:${KT_FILE}:catchParameterHidesLocal#0`,
        targets: [newAddress],
        status: 'resolves',
      },
      {
        // The catch parameter types its block only; the parameter owns `l` after it.
        name: 'catch-parameter-shadows-param-in-block',
        callerId: `Function:${KT_FILE}:catchParameterTyped#1~Address`,
        targets: [ktM('Address.save'), ktM('KErr.after')],
        status: 'resolves',
      },
      {
        // After the loop the outer local is in effect again for an alias.
        name: 'alias-after-loop-reads-local',
        callerId: `Function:${KT_FILE}:aliasAfterLoopReadsLocal#1~List`,
        targets: [newAddress, ktM('Address.after'), ktM('KUser.save')],
        status: 'resolves',
      },
    ],
  },
];

const { it } = matrixApi;
registerParameterShadowing({ ...matrixApi, register: ({ title, run }) => it(title, run) }, CASES);
