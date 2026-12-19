@interface Reader
@end

@interface Writer
- (void)write;
@end

@interface Client
- (void)exercise:(Reader *)reader;
@end

@implementation Client
- (void)exercise:(Reader *)reader {
  [reader write];
}
@end
