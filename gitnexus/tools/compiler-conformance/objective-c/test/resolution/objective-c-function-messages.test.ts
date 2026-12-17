import { it } from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('replays messages in C functions without assigning dynamic receivers a class', async () => {
  await assertCachedCalls(
    {
      'Run.m': `@interface Base
+ (void)ping;
- (void)ping;
@end
@interface Decoy
- (void)ping;
@end
void send(Base *base, void (*callback)(Decoy *base)) { [base ping]; }
static void local(void) { Base *base; [base ping]; [Base ping]; }
void unknown(id base) { [base ping]; }
void shadowed(id Base) { [Base ping]; }
`,
    },
    [
      'Function:objc:function:send -> Method:objc:method:objc:class:Base:-:ping',
      'Function:objc:function:static:Run.m:local -> Method:objc:method:objc:class:Base:-:ping',
      'Function:objc:function:static:Run.m:local -> Method:objc:method:objc:class:Base:+:ping',
    ],
  );
}, 120_000);

it('resolves Objective-C pointer typedefs in C functions with lexical shadowing', async () => {
  await assertCachedCalls(
    {
      'Send.m': `@interface Foo
- (void)run;
@property(readonly) int count;
@end
@interface Bar
- (void)run;
@end
typedef Foo *FooRef;
typedef FooRef Other;
typedef struct Pair { int count; } *PairRef;
void direct(FooRef obj) { [obj run]; }
int local(FooRef input) { Other obj = input; [obj run]; return obj.count; }
void inner(FooRef outer, Bar *value) {
  { typedef Bar *FooRef; FooRef tmp = value; [tmp run]; }
  FooRef tmp = outer; [tmp run];
}
int record(PairRef pair) { return pair->count; }
void indirect(FooRef *value, Foo **ptr) { [value run]; [ptr run]; }
void callback(FooRef factory(void)) { [factory run]; }
void array(FooRef items[3]) { [items run]; }
void block(void) { Other items[3]; [items run]; }
`,
    },
    [
      'Function:objc:function:direct -> Method:objc:method:objc:class:Foo:-:run',
      'Function:objc:function:inner -> Method:objc:method:objc:class:Bar:-:run',
      'Function:objc:function:inner -> Method:objc:method:objc:class:Foo:-:run',
      'Function:objc:function:local -> Method:objc:method:objc:class:Foo:-:run',
    ],
  );
}, 120_000);
