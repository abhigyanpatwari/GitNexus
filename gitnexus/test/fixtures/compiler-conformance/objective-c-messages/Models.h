@protocol Runnable
- (void)run:(int)value;
@end

@interface Base
+ (void)ping;
- (void)ping;
- (void)record:(int)value forKey:(int)key;
@end

@interface Client : Base <Runnable>
- (void)ping;
- (void)exercise:(Base *)base runner:(id<Runnable>)runner;
@end

@interface Client (Logging)
- (void)trace:(int)value;
@end

@interface Decoy
- (void)ping;
- (void)record:(int)value forKey:(int)key;
@end
