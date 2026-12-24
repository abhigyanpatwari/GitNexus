#import "Models.h"

@implementation Base
+ (void)ping {}
- (void)ping {}
- (void)record:(int)value forKey:(int)key {}
@end

@implementation Client (Logging)
- (void)trace:(int)value {}
@end

@implementation Client
- (void)ping { [super ping]; }
- (void)run:(int)value {}
- (void)exercise:(Base *)base runner:(id<Runnable>)runner {
  /* 🧭 */ [Base ping]; [base ping]; [self ping];
  [self record:1 forKey:2];
  [self record:3
        forKey:4];
  [self trace:42];
  [runner run:5];
}
@end

void sendPing(Base *base) { [base ping]; }
static void pingFromFunction(void) { [Base ping]; }
