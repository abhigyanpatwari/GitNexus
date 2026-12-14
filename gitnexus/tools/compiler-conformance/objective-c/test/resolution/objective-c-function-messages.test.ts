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
